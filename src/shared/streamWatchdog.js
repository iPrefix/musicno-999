/**
 * Reject streams that never emit audio bytes (common when YouTube blocks a host IP).
 * Re-wraps the stream so the first chunk is not lost — discord-player's FFmpeg
 * needs those bytes to detect the container format (WebM/MP4 from SABR).
 *
 * For fragile SABR streams, require a short "healthy" window of sustained bytes
 * so we don't hand discord-player a stream that dies 200ms later (buzz / cutout).
 */
const { PassThrough } = require('node:stream');

/**
 * @param {import('node:stream').Readable} stream
 * @param {number} [ms]
 * @param {string} [label]
 * @param {{ minBytes?: number, stableMs?: number }} [opts]
 */
function waitForStreamData(stream, ms = 10_000, label = 'stream', opts = {}) {
  const minBytes = Math.max(1, opts.minBytes || 1);
  const stableMs = Math.max(0, opts.stableMs || 0);

  return new Promise((resolve, reject) => {
    if (!stream) return reject(new Error(`${label}: no stream object`));

    const held = [];
    let heldBytes = 0;
    let settled = false;
    let stableTimer = null;

    const wrap = () => {
      const out = new PassThrough();
      for (const c of held) out.push(c);
      stream.pipe(out);
      stream.on('error', (err) => out.destroy(err));
      return out;
    };

    const cleanup = () => {
      clearTimeout(timer);
      if (stableTimer) clearTimeout(stableTimer);
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
      stream.removeListener('end', onEnd);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wrap());
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        stream.destroy?.();
      } catch {
        /* ignore */
      }
      reject(err || new Error(`${label}: no audio data within ${ms / 1000}s`));
    };

    const maybeReady = () => {
      if (heldBytes < minBytes) return;
      if (stableMs <= 0) {
        finishOk();
        return;
      }
      if (stableTimer) return;
      stableTimer = setTimeout(() => finishOk(), stableMs);
      stableTimer.unref?.();
    };

    const onData = (chunk) => {
      if (!chunk?.length) return;
      held.push(chunk);
      heldBytes += chunk.length;
      maybeReady();
    };

    const onError = (err) => finishErr(err);
    const onEnd = () => {
      if (heldBytes >= minBytes) finishOk();
      else finishErr(new Error(`${label}: stream ended before enough audio arrived`));
    };

    // Bytes already buffered before we attached a listener.
    while (stream.readableLength > 0) {
      const chunk = stream.read();
      if (!chunk?.length) break;
      held.push(chunk);
      heldBytes += chunk.length;
    }
    if (heldBytes >= minBytes && stableMs <= 0) {
      return finishOk();
    }
    if (heldBytes >= minBytes) maybeReady();

    stream.on('data', onData);
    stream.once('error', onError);
    stream.once('end', onEnd);

    const timer = setTimeout(
      () =>
        finishErr(
          new Error(
            `${label}: no stable audio within ${ms / 1000}s ` +
              `(got ${heldBytes} bytes, need ${minBytes})`,
          ),
        ),
      ms,
    );
    timer.unref?.();
  });
}

module.exports = { waitForStreamData };
