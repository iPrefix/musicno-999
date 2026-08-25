/**
 * Resolve a playable YouTube audio stream with an explicit fallback chain.
 *
 * On Cybrancee without a residential proxy, YouTube hard-caps ~60s per session.
 * With YOUTUBE_PROXY, Adaptive/direct paths often work for the full track.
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
const { tryHostFilePlayStream } = require('./youtubeHostFileStream');
const { waitForStreamData } = require('./streamWatchdog');
const { isNativeYoutubeStream } = require('./audioNodeOptions');
const { hasYoutubeProxy } = require('./youtubeProxy');

async function mintVisitorPoToken(innertube) {
  const accountInfo = await innertube.account.getInfo().catch(() => null);
  const dataSyncId =
    accountInfo?.contents?.contents?.[0]?.endpoint?.payload?.supportedTokens?.[2]?.datasyncIdToken
      ?.datasyncIdToken ?? innertube.session.context.client.visitorData;
  return (await getWebPoMinter(innertube)).mint(dataSyncId);
}

function watchdogOptsFor(label) {
  if (/resilient|host file/i.test(label)) {
    return { minBytes: 8 * 1024, stableMs: 300 };
  }
  if (/^SABR/i.test(label)) {
    return { minBytes: 32 * 1024, stableMs: 800 };
  }
  if (/^Adaptive/i.test(label)) {
    return { minBytes: 16 * 1024, stableMs: 300 };
  }
  return { minBytes: 8 * 1024, stableMs: 0 };
}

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
  const proxy = hasYoutubeProxy();

  /** @type {Array<[string, () => Promise<import('node:stream').Readable|null>]>} */
  let steps;
  if (onHost && proxy) {
    // Proxy unlocks googlevideo — prefer full download / Adaptive over SABR chunks.
    steps = [
      ['host file download', () => tryHostFilePlayStream(innertube, track.url, botName)],
      ['Adaptive PoToken', () => tryAdaptivePoStream(innertube, track.url, botName)],
      [
        'innertube.download',
        () => tryDownloadStream(innertube, videoId, { poToken, botName }),
      ],
      ['SABR resilient', () => createResilientSabrStream(innertube, track.url, botName)],
    ];
  } else if (onHost) {
    steps = [
      ['SABR resilient', () => createResilientSabrStream(innertube, track.url, botName)],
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
      const readyStream = await waitForStreamData(stream, 12_000, label, watchdogOptsFor(label));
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
