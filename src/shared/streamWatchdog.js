/**
 * Reject streams that never emit audio bytes (common when YouTube blocks a host IP).
 */
function waitForStreamData(stream, ms = 10_000, label = 'stream') {
  return new Promise((resolve, reject) => {
    if (!stream) return reject(new Error(`${label}: no stream object`));

    let settled = false;
    const finish = (ok, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('error', onError);
      if (ok) resolve(stream);
      else reject(err || new Error(`${label}: no audio data within ${ms / 1000}s`));
    };

    const onData = () => finish(true);
    const onError = (err) => finish(false, err);

    stream.once('data', onData);
    stream.once('error', onError);

    const timer = setTimeout(
      () => finish(false, new Error(`${label}: no audio data within ${ms / 1000}s`)),
      ms,
    );
    timer.unref?.();
  });
}

module.exports = { waitForStreamData };
