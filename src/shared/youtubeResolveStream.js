/**
 * Resolve a playable YouTube audio stream with an explicit fallback chain.
 *
 * The library's default order tries "adaptive" first, which often returns an empty
 * stream on datacenter IPs without ever reaching SABR. We control the order here.
 */
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  getYoutubeBufferedStream,
} = require('./youtubeCreateStreamUrl');
const { createYoutubeSabrStream } = require('./youtubeSabrStream');
const { isNativeYoutubeStream } = require('./audioNodeOptions');

/**
 * @param {object} opts
 * @param {import('youtubei.js').Innertube} opts.innertube
 * @param {{ url: string, title?: string }} opts.track
 * @param {string} opts.botName
 * @returns {Promise<import('node:stream').Readable>}
 */
async function resolveYoutubeStream({ innertube, track, botName }) {
  const videoId = extractYoutubeVideoId(track.url);
  if (!videoId || videoId.length < 11) {
    throw new Error('Could not extract video ID from: ' + track.url);
  }

  const onHost = isNativeYoutubeStream();
  /** @type {Array<[string, () => Promise<import('node:stream').Readable|null>]>} */
  const steps = onHost
    ? [
        ['innertube.download', () => tryDownloadStream(innertube, videoId)],
        ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
        ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
      ]
    : [
        ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
        ['innertube.download', () => tryDownloadStream(innertube, videoId)],
        ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
      ];

  const errors = [];
  for (const [label, fn] of steps) {
    try {
      const stream = await fn();
      if (!stream) {
        errors.push(`${label}: returned empty`);
        continue;
      }
      console.log(`[${botName}] YouTube stream via ${label}: ${track.url}`);
      return stream;
    } catch (err) {
      const msg = err?.message || String(err);
      errors.push(`${label}: ${msg}`);
      console.warn(`[${botName}] YouTube ${label} failed: ${msg}`);
    }
  }

  throw new Error(
    `All YouTube stream paths failed for ${track.url} — ${errors.join(' | ')}`,
  );
}

module.exports = { resolveYoutubeStream };
