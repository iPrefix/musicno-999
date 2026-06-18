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
const { createYoutubeSabrStream, ensureYoutubePlayer, getWebPoMinter } = require('./youtubeSabrStream');
const { tryAdaptivePoStream } = require('./youtubeAdaptiveStream');
const { waitForStreamData } = require('./streamWatchdog');
const { isNativeYoutubeStream } = require('./audioNodeOptions');

async function mintVisitorPoToken(innertube) {
  const accountInfo = await innertube.account.getInfo().catch(() => null);
  const dataSyncId =
    accountInfo?.contents?.contents?.[0]?.endpoint?.payload?.supportedTokens?.[2]?.datasyncIdToken
      ?.datasyncIdToken ?? innertube.session.context.client.visitorData;
  return (await getWebPoMinter(innertube)).mint(dataSyncId);
}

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

  await ensureYoutubePlayer(innertube, videoId);
  let poToken;
  try {
    poToken = await mintVisitorPoToken(innertube);
  } catch (err) {
    console.warn(`[${botName}] PoToken mint failed (continuing without):`, err.message);
  }

  const onHost = isNativeYoutubeStream();
  /** @type {Array<[string, () => Promise<import('node:stream').Readable|null>]>} */
  const steps = onHost
    ? [
        ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
        ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
        [
          'innertube.download',
          () => tryDownloadStream(innertube, videoId, { poToken, botName }),
        ],
        ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
      ]
    : [
        ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
        ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
        ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
        [
          'innertube.download',
          () => tryDownloadStream(innertube, videoId, { poToken, botName }),
        ],
      ];

  const errors = [];
  for (const [label, fn] of steps) {
    try {
      const stream = await fn();
      if (!stream) {
        const msg = `${label}: returned empty`;
        errors.push(msg);
        console.warn(`[${botName}] YouTube ${msg}`);
        continue;
      }
      await waitForStreamData(stream, 12_000, label);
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
