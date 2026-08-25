/**
 * Resilient SABR playback for datacenter IPs that kill each session mid-song.
 *
 * Cybrancee evidence:
 *   - Session from 0 often yields ~60s of PCM then dies
 *   - Seek resume can add more (~10s) then may stall
 *   - getState() resume is unreliable — use PCM-based seek only
 *
 * When a seek returns 0ms: backstep the seek, refresh BotGuard, rotate client,
 * wait for rate-limit cooldown, then retry.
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

/**
 * @returns {Promise<import('node:stream').Readable>}
 */
async function createResilientSabrStream(innertube, trackUrl, botName) {
  const pcmPass = new PassThrough();
  const wavOut = streamPcmThroughWavFfmpeg(pcmPass, { prebufferSeconds: 1 });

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
          `[${botName}] SABR resilient session ${session} start failed:`,
          err?.message || err,
        );
        stalledSessions += 1;
        if (stalledSessions >= 8) break;
        seekToMs = Math.max(0, seekToMs - 5000 * stalledSessions);
        await sleep(2000 * stalledSessions);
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

      // Discount a little trailing PCM — truncated SABR webm can decode junk at the end.
      const rawSessionMs = Math.floor(sessionPcmBytes / PCM_BYTES_PER_MS);
      const sessionMs = Math.max(0, rawSessionMs >= 3000 ? rawSessionMs - 500 : rawSessionMs);
      const totalMs = seekToMs + sessionMs;
      console.log(
        `[${botName}] SABR resilient session ${session}: +${sessionMs}ms pcm ` +
          `(now ${totalMs}ms` +
          (durationMs ? ` / ${durationMs}ms` : '') +
          `, seek ${seekToMs}ms, client ${preferClient})`,
      );

      if (durationMs > 0 && totalMs >= durationMs - 1500) {
        console.log(`[${botName}] SABR resilient: reached end of track`);
        break;
      }

      if (sessionMs < 1500) {
        stalledSessions += 1;
        // Walk backwards — this seek position is blocked; earlier ones may still work.
        const back = Math.min(20_000, 4000 + stalledSessions * 4000);
        const prevSeek = seekToMs;
        seekToMs = Math.max(0, seekToMs - back);
        console.warn(
          `[${botName}] SABR resilient: 0ms at seek ${prevSeek} — ` +
            `backstep to ${seekToMs}ms, BotGuard refresh, wait (${stalledSessions}/10)`,
        );
        if (stalledSessions >= 10) break;
        await sleep(2500 + stalledSessions * 1500);
        continue;
      }

      stalledSessions = 0;
      // Small overlap so the next chunk joins cleanly.
      seekToMs = Math.max(0, totalMs - 750);
      // Short sessions near the rate-limit need a cooldown before the next seek.
      const cool = sessionMs < 15_000 ? 2500 : 600;
      await sleep(cool);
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
