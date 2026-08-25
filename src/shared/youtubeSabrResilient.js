/**
 * Resilient SABR: chain short sessions with PCM-based seek.
 * Fail over FAST when YouTube kills the session (no long retry storms).
 */
const { PassThrough } = require('node:stream');
const { createYoutubeSabrSession } = require('./youtubeSabrStream');
const {
  streamNodeToPcmProcess,
  streamPcmThroughWavFfmpeg,
} = require('./youtubeCreateStreamUrl');

const MAX_SESSIONS = 60;
const PCM_BYTES_PER_MS = (48000 * 2 * 2) / 1000;
const CLIENT_ROTATION = ['WEB', 'MWEB', 'ANDROID_VR', 'ANDROID', 'TV'];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pipePcmToPass(proc, pcmPass, onBytes) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    proc.stdout.on('data', (chunk) => {
      if (!chunk?.length || pcmPass.destroyed) return;
      onBytes?.(chunk.length);
      if (!pcmPass.write(chunk)) {
        proc.stdout.pause();
        pcmPass.once('drain', () => proc.stdout.resume());
      }
    });
    proc.stdout.on('end', done);
    proc.stdout.on('close', done);
    proc.on('close', done);
    proc.on('error', done);
  });
}

async function createResilientSabrStream(innertube, trackUrl, botName) {
  const pcmPass = new PassThrough();
  const wavOut = streamPcmThroughWavFfmpeg(pcmPass, { prebufferSeconds: 0.5 });

  const runner = (async () => {
    let seekToMs = 0;
    let durationMs = 0;
    let stalledSessions = 0;
    let clientIdx = 0;

    for (let session = 1; session <= MAX_SESSIONS; session++) {
      if (pcmPass.destroyed || wavOut.destroyed) return;

      const preferClient = CLIENT_ROTATION[clientIdx % CLIENT_ROTATION.length];
      clientIdx += 1;

      let handle;
      try {
        handle = await createYoutubeSabrSession(innertube, trackUrl, botName, {
          seekToMs,
          preferClient,
          forceBotGuardRefresh: seekToMs > 0 || stalledSessions > 0,
        });
      } catch (err) {
        console.warn(
          `[${botName}] SABR session ${session} start failed:`,
          err?.message || err,
        );
        stalledSessions += 1;
        if (stalledSessions >= 6) break;
        seekToMs = Math.max(0, seekToMs - 8000);
        await sleep(400);
        continue;
      }

      if (handle.durationMs > 0) durationMs = handle.durationMs;

      let sessionPcmBytes = 0;
      const pcmProc = streamNodeToPcmProcess(handle.nodeStream);
      await pipePcmToPass(pcmProc, pcmPass, (n) => {
        sessionPcmBytes += n;
      });
      try {
        handle.abort();
      } catch {
        /* ignore */
      }

      const rawSessionMs = Math.floor(sessionPcmBytes / PCM_BYTES_PER_MS);
      const sessionMs = Math.max(0, rawSessionMs >= 3000 ? rawSessionMs - 400 : rawSessionMs);
      const totalMs = seekToMs + sessionMs;
      console.log(
        `[${botName}] SABR session ${session}: +${sessionMs}ms (now ${totalMs}` +
          (durationMs ? `/${durationMs}` : '') +
          `ms)`,
      );

      if (durationMs > 0 && totalMs >= durationMs - 1500) break;

      if (sessionMs < 1200) {
        stalledSessions += 1;
        seekToMs = Math.max(0, seekToMs - 8000);
        if (stalledSessions >= 6) break;
        await sleep(300);
        continue;
      }

      stalledSessions = 0;
      seekToMs = Math.max(0, totalMs - 500);
      await sleep(150);
    }

    if (!pcmPass.destroyed) pcmPass.end();
  })();

  runner.catch((err) => {
    console.warn(`[${botName}] SABR resilient error:`, err?.message || err);
    if (!pcmPass.destroyed) pcmPass.destroy(err);
  });

  return wavOut;
}

module.exports = { createResilientSabrStream };
