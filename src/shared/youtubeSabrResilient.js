/**
 * Resilient SABR playback for datacenter IPs that kill each session at ~1MB/~20s.
 *
 * Evidence (Cybrancee): Adaptive Range and SABR both die near 917–952KB. Refreshing
 * Adaptive URLs cannot continue past that byte offset. SABR's getState()/resume
 * can continue from playerTimeMs with a fresh ABR URL.
 *
 * Strategy: chain SABR sessions → decode each to raw PCM → one continuous WAV
 * for discord-player (PCM concat is gapless; WebM concat is not).
 */
const { PassThrough } = require('node:stream');
const { createYoutubeSabrSession } = require('./youtubeSabrStream');
const {
  streamNodeToPcmProcess,
  streamPcmThroughWavFfmpeg,
} = require('./youtubeCreateStreamUrl');

const MAX_SESSIONS = 40;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pipePcmToPass(proc, pcmPass) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    proc.stdout.on('data', (chunk) => {
      if (!chunk?.length || pcmPass.destroyed) return;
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

/**
 * @returns {Promise<import('node:stream').Readable>}
 */
async function createResilientSabrStream(innertube, trackUrl, botName) {
  const pcmPass = new PassThrough();
  const wavOut = streamPcmThroughWavFfmpeg(pcmPass, { prebufferSeconds: 1 });

  const runner = (async () => {
    let resumeState = null;
    let lastTimeMs = 0;
    let durationMs = 0;

    for (let session = 1; session <= MAX_SESSIONS; session++) {
      if (pcmPass.destroyed || wavOut.destroyed) return;

      let handle;
      try {
        handle = await createYoutubeSabrSession(innertube, trackUrl, botName, {
          resumeState,
        });
      } catch (err) {
        console.warn(
          `[${botName}] SABR resilient session ${session} start failed:`,
          err?.message || err,
        );
        break;
      }

      if (handle.durationMs > 0) durationMs = handle.durationMs;

      const poll = setInterval(() => {
        try {
          const st = handle.getState();
          if (st && st.playerTimeMs != null) resumeState = st;
        } catch {
          /* ignore */
        }
      }, 700);

      const pcmProc = streamNodeToPcmProcess(handle.nodeStream);
      await pipePcmToPass(pcmProc, pcmPass);
      clearInterval(poll);

      try {
        const st = handle.getState();
        if (st) resumeState = st;
      } catch {
        /* ignore */
      }
      try {
        handle.abort();
      } catch {
        /* ignore */
      }

      const timeMs = Number(resumeState?.playerTimeMs) || lastTimeMs;
      const dur = durationMs || Number(resumeState?.durationMs) || 0;
      console.log(
        `[${botName}] SABR resilient session ${session} ended at ${timeMs}ms` +
          (dur ? ` / ${dur}ms` : ''),
      );

      if (dur > 0 && timeMs >= dur - 1500) {
        console.log(`[${botName}] SABR resilient: reached end of track`);
        break;
      }

      // Resume failed and restarted from 0 after we already had progress.
      if (session > 1 && timeMs + 2000 < lastTimeMs) {
        console.warn(
          `[${botName}] SABR resilient: resume reset backwards (${timeMs} < ${lastTimeMs}) — stopping`,
        );
        break;
      }

      // No progress this session.
      if (session > 1 && timeMs <= lastTimeMs + 500) {
        console.warn(
          `[${botName}] SABR resilient: no progress beyond ${lastTimeMs}ms — stopping`,
        );
        break;
      }

      lastTimeMs = timeMs;
      await sleep(250);
    }

    if (!pcmPass.destroyed) pcmPass.end();
  })();

  runner.catch((err) => {
    console.warn(`[${botName}] SABR resilient runner error:`, err?.message || err);
    if (!pcmPass.destroyed) pcmPass.destroy(err);
  });

  return wavOut;
}

module.exports = { createResilientSabrStream };
