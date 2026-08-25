/**
 * Resolve a playable YouTube audio stream with an explicit fallback chain.
 *
 * On datacenter hosts (USE_NATIVE_STREAM=1), prefer FULL download → play from disk.
 * Live SABR/Adaptive streaming dies mid-song on Cybrancee (No media parts / 403).
 * A complete temp file cannot be cut by YouTube after playback starts.
 */
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  getYoutubeBufferedStream,
  tryYtdlpStream,
} = require('./youtubeCreateStreamUrl');
const { createYoutubeSabrStream, ensureYoutubePlayer, getWebPoMinter } = require('./youtubeSabrStream');
const { tryAdaptivePoStream } = require('./youtubeAdaptiveStream');
const { tryHostFilePlayStream } = require('./youtubeHostFileStream');
const { waitForStreamData } = require('./streamWatchdog');
const { isNativeYoutubeStream } = require('./audioNodeOptions');
const { loadYoutubeCookie } = require('./youtubeCookie');

async function mintVisitorPoToken(innertube) {
  const accountInfo = await innertube.account.getInfo().catch(() => null);
  const dataSyncId =
    accountInfo?.contents?.contents?.[0]?.endpoint?.payload?.supportedTokens?.[2]?.datasyncIdToken
      ?.datasyncIdToken ?? innertube.session.context.client.visitorData;
  return (await getWebPoMinter(innertube)).mint(dataSyncId);
}

function watchdogOptsFor(label) {
  if (/^host file/i.test(label)) {
    // Local file is already complete — only need FFmpeg to start emitting WAV.
    return { minBytes: 8 * 1024, stableMs: 0 };
  }
  if (/^SABR/i.test(label)) {
    return { minBytes: 64 * 1024, stableMs: 2500 };
  }
  if (/^Adaptive/i.test(label)) {
    return { minBytes: 32 * 1024, stableMs: 500 };
  }
  return { minBytes: 8 * 1024, stableMs: 0 };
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
  let steps;
  if (onHost) {
    // FORCE: download complete audio to temp file, then play from disk.
    // Live Adaptive/SABR streaming is kept only as emergency fallback.
    steps = [
      [
        'host file download',
        () => tryHostFilePlayStream(innertube, track.url, botName),
      ],
      ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
      [
        'innertube.download',
        () => tryDownloadStream(innertube, videoId, { poToken, botName }),
      ],
      ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
      ['yt-dlp + cookie', () => tryYtdlpStream(videoId, botName)],
      ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
    ];
  } else {
    steps = [
      ['resilient FFmpeg', () => getYoutubeBufferedStream(innertube, videoId, track.title)],
      ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
      [
        'innertube.download',
        () => tryDownloadStream(innertube, videoId, { poToken, botName }),
      ],
      ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
      ['yt-dlp + cookie', () => tryYtdlpStream(videoId, botName)],
    ];
  }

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
      const readyStream = await waitForStreamData(
        stream,
        onHost && /^host file/i.test(label) ? 20_000 : 12_000,
        label,
        watchdogOptsFor(label),
      );
      console.log(`[${botName}] YouTube stream via ${label}: ${track.url}`);
      return readyStream;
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
