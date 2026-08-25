/**
 * Adaptive range-stream / direct-URL fallback.
 * Uses PoToken + InnerTube clients that still work on many datacenter IPs.
 *
 * Important: googlevideo often rejects HTTP HEAD even when Range GET works.
 * We probe with a tiny byte-range request, then prefer resilient FFmpeg on the URL.
 */
const { Readable, PassThrough } = require('node:stream');
const { Constants, Utils } = require('youtubei.js');
const { getWebPoMinter } = require('./youtubeSabrStream');
const {
  extractYoutubeVideoId,
  streamUrlThroughFfmpeg,
} = require('./youtubeCreateStreamUrl');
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

function streamHeaders(extra = {}) {
  const headers = { ...Constants.STREAM_HEADERS, ...extra };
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
          if (!getReq.ok || !getReq.body) {
            throw new Error(
              `Adaptive download failed at ${Math.round((start / size) * 100)}% (HTTP ${getReq.status})`,
            );
          }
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

/** Tiny Range GET — HEAD is often 403 on googlevideo even when streaming works. */
async function probeUrlOk(innertube, url) {
  const res = await innertube.session.http.fetch_function(url, {
    headers: streamHeaders({ Range: 'bytes=0-2047' }),
    method: 'GET',
  });
  if (!(res.status === 200 || res.status === 206) || !res.body) {
    try {
      res.body.cancel?.();
    } catch {
      /* ignore */
    }
    return { ok: false, status: res.status };
  }
  // Drain a bit then cancel so we don't leave the socket hanging.
  try {
    const reader = res.body.getReader?.();
    if (reader) {
      await reader.read();
      await reader.cancel();
    } else {
      res.body.cancel?.();
    }
  } catch {
    /* ignore */
  }
  return { ok: true, status: res.status };
}

async function fullUrlStream(innertube, url) {
  const res = await innertube.session.http.fetch_function(url, {
    headers: streamHeaders(),
  });
  if (!res.ok || !res.body) return null;
  if (typeof Readable.fromWeb === 'function') {
    try {
      return Readable.fromWeb(res.body);
    } catch {
      /* fall through */
    }
  }
  const out = new PassThrough();
  (async () => {
    try {
      for await (const chunk of Utils.streamToIterable(res.body)) {
        if (!out.write(Buffer.from(chunk))) {
          await new Promise((r) => out.once('drain', r));
        }
      }
      out.end();
    } catch (err) {
      out.destroy(err);
    }
  })();
  return out;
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
        ...(poToken ? { po_token: poToken } : {}),
      });

      const format = info.chooseFormat({
        format: 'any',
        quality: 'best',
        type: 'audio',
        ...(poToken ? { po_token: poToken } : {}),
      });

      if (!format) {
        console.warn(`[${botName}] Adaptive ${cfg.client}: no audio format`);
        continue;
      }

      let url = format.url;
      if (cfg.requireDecipher || !url) {
        try {
          url = await format.decipher(innertube.session.player);
        } catch (err) {
          console.warn(
            `[${botName}] Adaptive ${cfg.client}: decipher failed:`,
            err?.message || err,
          );
          continue;
        }
      }
      if (!url || !String(url).startsWith('http')) {
        console.warn(`[${botName}] Adaptive ${cfg.client}: no playable URL`);
        continue;
      }

      const probe = await probeUrlOk(innertube, url);
      if (!probe.ok) {
        console.warn(
          `[${botName}] Adaptive ${cfg.client}: media probe HTTP ${probe.status}`,
        );
        continue;
      }

      // Prefer resilient FFmpeg + prebuffer on the resolved URL (less buzz).
      try {
        const ff = streamUrlThroughFfmpeg(url);
        console.log(
          `[${botName}] Adaptive PoToken stream (${cfg.client}→FFmpeg) for ${videoId}`,
        );
        return ff;
      } catch (err) {
        console.warn(
          `[${botName}] Adaptive ${cfg.client} FFmpeg wrap failed:`,
          err?.message || err,
        );
      }

      const size = Number(format.content_length) || 0;
      if (size > 0) {
        console.log(`[${botName}] Adaptive PoToken stream (${cfg.client}→range) for ${videoId}`);
        return new AdaptiveStream(innertube, url, info.cpn, size);
      }

      const full = await fullUrlStream(innertube, url);
      if (full) {
        console.log(`[${botName}] Adaptive PoToken stream (${cfg.client}→full) for ${videoId}`);
        return full;
      }
      console.warn(`[${botName}] Adaptive ${cfg.client}: could not open media URL`);
    } catch (err) {
      console.warn(`[${botName}] Adaptive ${cfg.client} failed:`, err?.message || err);
    }
  }

  return null;
}

module.exports = { tryAdaptivePoStream };
