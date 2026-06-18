/**
 * Reject streams that never emit audio bytes (common when YouTube blocks a host IP).
 * Re-wraps the stream so the first chunk is not lost — discord-player's FFmpeg
 * needs those bytes to detect the container format (WebM/MP4 from SABR).
 */
const { PassThrough } = require('node:stream');

function waitForStreamData(stream, ms = 10_000, label = 'stream') {
  return new Promise((resolve, reject) => {
    if (!stream) return reject(new Error(`${label}: no stream object`));

    const wrap = (firstChunk) => {
      const out = new PassThrough();
      out.push(firstChunk);
      stream.pipe(out);
      stream.on('error', (err) => out.destroy(err));
      return out;
    };

    // Bytes already buffered before we attached a listener.
    if (stream.readableLength > 0) {
      const chunk = stream.read();
      if (chunk?.length) return resolve(wrap(chunk));
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
    };

    const finishOk = (firstChunk) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wrap(firstChunk));
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err || new Error(`${label}: no audio data within ${ms / 1000}s`));
    };

    const onData = (chunk) => finishOk(chunk);
    const onError = (err) => finishErr(err);

    stream.once('data', onData);
    stream.once('error', onError);

    const timer = setTimeout(
      () => finishErr(new Error(`${label}: no audio data within ${ms / 1000}s`)),
      ms,
    );
    timer.unref?.();
  });
}

module.exports = { waitForStreamData };
