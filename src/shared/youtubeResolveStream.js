/**
 * Resolve a playable YouTube audio stream with an explicit fallback chain.
 *
 * On datacenter hosts with a working cookie, prefer direct/Adaptive/FFmpeg paths
 * over SABR — concurrent SABR + BotGuard (multi-bot) causes mid-song APF:Failed,
 * buzz, cutouts, and stops. SABR stays as a last resort.
 */
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  getYoutubeBufferedStream,
  tryYtdlpStream,
} = require('./youtubeCreateStreamUrl');
const { createYoutubeSabrStream, ensureYoutubePlayer, getWebPoMinter } = require('./youtubeSabrStream');
const { tryAdaptivePoStream } = require('./youtubeAdaptiveStream');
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
  // SABR often emits a tiny first chunk then dies under multi-bot load —
  // require a short healthy window before we commit to it.
  if (/^SABR/i.test(label)) {
    return { minBytes: 48 * 1024, stableMs: 1500 };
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
  const hasCookie = Boolean(loadYoutubeCookie());

  /** @type {Array<[string, () => Promise<import('node:stream').Readable|null>]>} */
  let steps;
  if (onHost && hasCookie) {
    // Cookie works on this IP → prefer stable HTTP/FFmpeg paths. SABR last.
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
  } else if (onHost) {
    // No cookie / blocked IP — SABR is often the only path that works.
    steps = [
      ['SABR (PoToken)', () => createYoutubeSabrStream(innertube, track.url, botName)],
      ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
      [
        'innertube.download',
        () => tryDownloadStream(innertube, videoId, { poToken, botName }),
      ],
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
      const readyStream = await waitForStreamData(stream, 12_000, label, watchdogOptsFor(label));
      console.log(`[${botName}] YouTube stream via ${label}: ${track.url}`);
      return readyStream;
    } catch (err) {
      const msg = err?.message || String(err);
      errors.push(`${label}: ${msg}`);
      console.warn(`[${botName}] YouTube ${label} failed: ${msg}`);
    }
  }

  const loginRequired = errors.some((e) => /login required/i.test(e));
  const hint = loginRequired
    ? ' YouTube returned login-required — export a fresh YOUTUBE_COOKIE (wrap in double quotes in .env) and restart.'
    : '';
  throw new Error(
    `All YouTube stream paths failed for ${track.url} — ${errors.join(' | ')}.${hint}`,
  );
}

module.exports = { resolveYoutubeStream };
