/**
 * Adaptive range-stream fallback (from discord-player-youtubei's createAdaptiveStream).
 * Uses PoToken + InnerTube clients that still work on many datacenter IPs.
 */
const { Readable } = require('node:stream');
const { Constants, Utils } = require('youtubei.js');
const { getWebPoMinter } = require('./youtubeSabrStream');
const { extractYoutubeVideoId } = require('./youtubeCreateStreamUrl');
const { loadYoutubeCookie } = require('./youtubeCookie');

const TEN_MB = 1048576 * 10;

const RELIABLE_CLIENTS = [
  { client: 'ANDROID_VR', requirePoToken: true, requireDecipher: true },
  { client: 'MWEB', requirePoToken: true, requireDecipher: true },
  { client: 'WEB_EMBEDDED', requirePoToken: true, requireDecipher: true },
  { client: 'ANDROID', requirePoToken: true, requireDecipher: false },
  { client: 'IOS', requirePoToken: false, requireDecipher: false },
];

function adaptiveClients() {
  // MWEB has been the most reliable Adaptive client on Cybrancee with a cookie.
  if (!loadYoutubeCookie()) {
    return [
      { client: 'MWEB', requirePoToken: true, requireDecipher: true },
      ...RELIABLE_CLIENTS.filter((c) => c.client !== 'MWEB'),
    ];
  }
  return [
    { client: 'MWEB', requirePoToken: true, requireDecipher: true },
    { client: 'WEB', requirePoToken: false, requireDecipher: true },
    ...RELIABLE_CLIENTS.filter((c) => c.client !== 'MWEB' && c.client !== 'WEB'),
  ];
}

function streamHeaders() {
  const headers = { ...Constants.STREAM_HEADERS };
  const cookie = loadYoutubeCookie();
  if (cookie) headers.Cookie = cookie;
  headers.Referer = 'https://www.youtube.com';
  headers.Origin = 'https://www.youtube.com';
  return headers;
}

/** @param {import('youtubei.js').Innertube} innertube @param {string} url @param {string} cpn @param {number} size */
class AdaptiveStream extends Readable {
  constructor(innertube, url, cpn, size) {
    let isEnded = false;
    let start = 0;
    let end = Math.min(size, TEN_MB);
    let abortController;
    super({
      async read() {
        if (isEnded) return;
        if (end >= size) {
          isEnded = true;
          end = size;
        }
        abortController = new AbortController();
        const fUrl = `${url}&cpn=${cpn}&range=${start}-${end || ''}`;
        try {
          const getReq = await innertube.session.http.fetch_function(fUrl, {
            headers: streamHeaders(),
            signal: abortController.signal,
          });
          if (!getReq.body) throw new Error(`Adaptive download failed at ${Math.round((start / size) * 100)}%`);
          for await (const chunk of Utils.streamToIterable(getReq.body)) {
            this.push(Buffer.from(chunk));
          }
          if (isEnded) this.push(null);
          start = end + 1;
          end += TEN_MB;
        } catch (err) {
          this.destroy(err);
        }
      },
      destroy(error) {
        abortController?.abort(error);
      },
    });
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * @returns {Promise<import('node:stream').Readable|null>}
 */
async function tryAdaptivePoStream(innertube, trackUrl, botName) {
  const videoId = extractYoutubeVideoId(trackUrl);
  if (!videoId) return null;

  let poToken;
  let firstRun = true;

  for (const cfg of adaptiveClients()) {
    if (!firstRun) await sleep(400);
    else firstRun = false;

    try {
      if (cfg.requirePoToken && !poToken) {
        const dataSyncId =
          (await innertube.account.getInfo().catch(() => null))?.contents?.contents?.[0]?.endpoint
            ?.payload?.supportedTokens?.[2]?.datasyncIdToken?.datasyncIdToken ??
          innertube.session.context.client.visitorData;
        poToken = await (await getWebPoMinter(innertube)).mint(dataSyncId);
      }

      const info = await innertube.getBasicInfo(videoId, {
        client: cfg.client,
        po_token: poToken,
      });

      const format = info.chooseFormat({
        format: 'any',
        quality: 'best',
        type: 'audio',
        po_token: poToken,
      });

      if (!format?.url || !format.content_length) continue;

      const url = cfg.requireDecipher
        ? await format.decipher(innertube.session.player)
        : format.url;

      const head = await innertube.session.http.fetch_function(url, {
        headers: streamHeaders(),
        method: 'HEAD',
      });
      if (!head.ok) continue;

      console.log(`[${botName}] Adaptive PoToken stream (${cfg.client}) for ${videoId}`);
      return new AdaptiveStream(innertube, url, info.cpn, format.content_length);
    } catch (err) {
      console.warn(
        `[${botName}] Adaptive ${cfg.client} failed:`,
        err?.message || err,
      );
    }
  }

  return null;
}

module.exports = { tryAdaptivePoStream };
