/**
 * Resolve a playable YouTube audio stream with an explicit fallback chain.
 *
 * On Cybrancee, googlevideo hard-caps each fetch at ~900KB (~20s). Adaptive
 * URL refresh cannot continue past that byte offset. SABR dies at the same
 * point but supports resume via saved state — use resilient multi-session SABR.
 */
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  getYoutubeBufferedStream,
  tryYtdlpStream,
} = require('./youtubeCreateStreamUrl');
const { createYoutubeSabrStream, ensureYoutubePlayer, getWebPoMinter } = require('./youtubeSabrStream');
const { createResilientSabrStream } = require('./youtubeSabrResilient');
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

function watchdogOptsFor(label) {
  if (/resilient/i.test(label)) {
    return { minBytes: 16 * 1024, stableMs: 400 };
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
    // Resilient SABR first — only path that can finish a track past the ~900KB cap.
    steps = [
      [
        'SABR resilient',
        () => createResilientSabrStream(innertube, track.url, botName),
      ],
      ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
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
      const readyStream = await waitForStreamData(stream, 15_000, label, watchdogOptsFor(label));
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
