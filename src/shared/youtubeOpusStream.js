/**
 * YouTube → Discord audio stream.
 *
 * History of this file: we tried "TRUE Opus passthrough" (skipFFmpeg + let
 * discord-player demux YouTube's webm/opus in-process and forward it untouched).
 * That is cleanest on paper, but in this bot — which runs ~7 bots in ONE Node
 * process — the in-process demux does not reliably transmit: first it stalled
 * ("passthrough stream started" with no audio), then it reached Discord but
 * played silent. The FFmpeg path, by contrast, always played (FFmpeg runs as a
 * SEPARATE process, off the shared event loop). The old FFmpeg audio only buzzed
 * because (a) discord-player's default fetch has no HTTP reconnection, so a
 * googlevideo throttle mid-song dropped samples (glitch/buzz), and (b) loud
 * masters clipped inside the Opus encoder.
 *
 * So we do what reliably plays AND sounds clean — exactly what Lavalink/Lara do:
 * run OUR OWN FFmpeg (separate process) with aggressive HTTP reconnection and a
 * peak limiter, producing a glitch-free, clip-safe lossless WAV. We return that
 * as a bare Readable, so discord-player performs ONE clean Opus encode (forced
 * to 128 kbps by opusQuality) before sending. No in-process demux, no passthrough
 * fragility, no low-bitrate re-encode buzz.
 */
const { getYoutubeBufferedStream, extractYoutubeVideoId } = require('./youtubeCreateStreamUrl');

/**
 * createStream return value for YoutubeExtractor: a bare Node Readable (WAV)
 * produced by our resilient FFmpeg. Returning a bare Readable (not an
 * `{ $fmt, stream }` object) makes discord-player route it through its own
 * FFmpeg/encoder — the path proven to actually transmit in this multi-bot
 * process.
 *
 * @returns {Promise<import('node:stream').Readable>}
 */
async function getYoutubeOpusStream(innertube, trackUrl, titleForError, botName) {
  const videoId = extractYoutubeVideoId(trackUrl);
  if (!videoId || videoId.length < 11) {
    throw new Error('Could not extract video ID from: ' + trackUrl);
  }

  const stream = await getYoutubeBufferedStream(innertube, videoId, titleForError || trackUrl);
  console.log(`[${botName}] Streaming via resilient FFmpeg (clean WAV → Opus 128k)`);
  return stream;
}

module.exports = { getYoutubeOpusStream };
