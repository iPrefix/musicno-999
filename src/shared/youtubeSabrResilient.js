/**
 * Resilient SABR playback for datacenter IPs that kill each session at ~20s.
 *
 * Cybrancee evidence:
 *   - Session dies with "No media parts" after ~20s of audible audio
 *   - getState().playerTimeMs lied (reported 60001ms) while only ~20s decoded
 *   - Full state restore then stuck at 60001 with zero progress
 *
 * Fix: measure REAL progress from PCM bytes written, then start a FRESH SABR
 * session that seeks via playerTimeMs (no getState restore).
 */
const { PassThrough } = require('node:stream');
const { createYoutubeSabrSession } = require('./youtubeSabrStream');
const {
  streamNodeToPcmProcess,
  streamPcmThroughWavFfmpeg,
} = require('./youtubeCreateStreamUrl');

const MAX_SESSIONS = 50;
const PCM_BYTES_PER_MS = (48000 * 2 * 2) / 1000; // 48kHz · stereo · s16le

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

    for (let session = 1; session <= MAX_SESSIONS; session++) {
      if (pcmPass.destroyed || wavOut.destroyed) return;

      let handle;
      try {
        handle = await createYoutubeSabrSession(innertube, trackUrl, botName, {
          seekToMs,
        });
      } catch (err) {
        console.warn(
          `[${botName}] SABR resilient session ${session} start failed:`,
          err?.message || err,
        );
        stalledSessions += 1;
        if (stalledSessions >= 3) break;
        await sleep(1000 * stalledSessions);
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

      const sessionMs = Math.floor(sessionPcmBytes / PCM_BYTES_PER_MS);
      const totalMs = seekToMs + sessionMs;
      console.log(
        `[${botName}] SABR resilient session ${session}: +${sessionMs}ms pcm ` +
          `(now ${totalMs}ms` +
          (durationMs ? ` / ${durationMs}ms` : '') +
          `, seek was ${seekToMs}ms)`,
      );

      if (durationMs > 0 && totalMs >= durationMs - 1500) {
        console.log(`[${botName}] SABR resilient: reached end of track`);
        break;
      }

      // Almost no audio this session — cooldown and retry same seek a few times.
      if (sessionMs < 1500) {
        stalledSessions += 1;
        console.warn(
          `[${botName}] SABR resilient: session produced only ${sessionMs}ms — ` +
            `retry seek ${seekToMs}ms (${stalledSessions}/5)`,
        );
        if (stalledSessions >= 5) break;
        await sleep(1500 * stalledSessions);
        continue;
      }

      stalledSessions = 0;
      // Next session starts slightly before the end of what we actually heard,
      // so a tiny overlap is OK (better than a gap / skip).
      seekToMs = Math.max(0, totalMs - 400);
      await sleep(400);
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
