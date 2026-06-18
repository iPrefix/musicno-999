// Forces the discord-player voice pipeline to encode Opus at a high, music-grade
// bitrate. discord-player otherwise leaves the encoder near the channel's
// bitrate (often 64 kbps), which starves the Opus encoder on loud/dense
// passages and produces a swirly "electric"/buzzy artifact independent of
// volume.
//
// NOTE: prism-media's OpusStream.setBitrate/setFEC/setPLP call
//   (this.encoder.applyEncoderCTL || this.encoder.encoderCTL).apply(...)
// which throws ("reading 'apply'") with some native bindings. We therefore
// reach the underlying native @discordjs/opus encoder and call its own
// setBitrate()/applyEncoderCTL() directly, guarding every call.
const TARGET_BITRATE = 128000; // libopus max for the prism path; transparent for music

// libopus CTL request codes (see prism-media Opus.js).
const OPUS_SET_INBAND_FEC = 4012;
const OPUS_SET_PACKET_LOSS_PERC = 4014;

function applyOnce(queue, botName) {
  const opusStream = queue?.dispatcher?.audioResource?.encoder;
  if (!opusStream) return false;

  // prism OpusStream wraps the native binding on `.encoder`; fall back to the
  // object itself in case a future version exposes the native API directly.
  const native =
    opusStream.encoder && typeof opusStream.encoder.setBitrate === 'function'
      ? opusStream.encoder
      : opusStream;

  const channelBitrate = queue?.channel?.bitrate ?? 0;
  const bitrate = Math.min(TARGET_BITRATE, Math.max(channelBitrate, TARGET_BITRATE));

  let how = 'none';
  if (typeof native.setBitrate === 'function') {
    try {
      native.setBitrate(bitrate);
    } catch {
      // prism's OpusStream.setBitrate throws while the native encoder binding is
      // still null (created a tick later). Not fatal — return false so the retry
      // loop tries again once the encoder is ready, without a scary log.
      return false;
    }
    how = native === opusStream ? 'stream.setBitrate' : 'native.setBitrate';
  } else {
    return false;
  }

  // Packet-loss resilience. The brief "phone-call cut" stutters are dropped
  // voice packets. Enabling in-band FEC + hinting an expected loss rate makes the
  // encoder add a little redundancy and avoid leaning on neighboring packets, so
  // an occasional lost packet is concealed instead of leaving an audible gap.
  // ~10% is a good balance — resilient without spending much bitrate on FEC.
  if (typeof native.applyEncoderCTL === 'function') {
    try {
      native.applyEncoderCTL(OPUS_SET_INBAND_FEC, 1);
      native.applyEncoderCTL(OPUS_SET_PACKET_LOSS_PERC, 10);
    } catch {
      /* non-fatal */
    }
  }

  console.log(
    `[${botName}] 🎚️ Opus encoder set to ${bitrate / 1000}kbps via ${how} ` +
      `(channel=${channelBitrate ? channelBitrate / 1000 + 'kbps' : 'n/a'})`,
  );
  return true;
}

function forceHighQualityOpus(queue, botName) {
  try {
    if (applyOnce(queue, botName)) return;
  } catch (err) {
    console.error(`[${botName}] forceHighQualityOpus (immediate):`, err.message);
  }

  // The encoder may be created a tick after playerStart; retry briefly, but
  // only log the final outcome to avoid spamming the console.
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    let done = false;
    try {
      done = applyOnce(queue, botName);
    } catch (err) {
      console.error(`[${botName}] forceHighQualityOpus (retry):`, err.message);
      done = true; // stop retrying on a hard error
    }
    if (done || attempts >= 12) {
      clearInterval(timer);
      if (!done) {
        // Encoder never became reachable to set the bitrate. Playback still
        // works (discord-player encodes at its default), just possibly not at
        // the full 128 kbps. Rare; worth a heads-up but not an error.
        console.warn(
          `[${botName}] Could not raise Opus bitrate to 128k (encoder not reachable) — using default`,
        );
      }
    }
  }, 250);
  timer.unref?.();
}

module.exports = { forceHighQualityOpus, TARGET_BITRATE };
