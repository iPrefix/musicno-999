/**
 * Host-safe YouTube playback: stitch FULL audio to a temp file, then play from disk.
 *
 * Cybrancee evidence:
 *   - Range downloads work until ~917KB, then HTTP 403 on that URL
 *   - SABR also dies at ~952KB ("No media parts") — same IP/URL budget
 *   - Starting a fresh media URL allows another ~900KB from the top
 *
 * Fix: on mid-download 403, mint a NEW Adaptive URL and continue Range from the
 * current byte offset (do not restart from 0 / do not retry 4 full strategies).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Constants, Utils } = require('youtubei.js');
const { AsyncMutex } = require('./asyncMutex');
const { loadYoutubeCookie } = require('./youtubeCookie');
const { getWebPoMinter, ensureYoutubePlayer } = require('./youtubeSabrStream');
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  streamLocalFileThroughFfmpeg,
} = require('./youtubeCreateStreamUrl');

const youtubeHostDownloadMutex = new AsyncMutex();

const MIN_FILE_BYTES = 64 * 1024;
const CHUNK = 64 * 1024; // 64KB — proven OK until the per-URL cap
const DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_URL_REFRESHES = 24; // 24 × ~900KB ≫ any normal song

const ADAPTIVE_CLIENTS = [
  'MWEB',
  'WEB',
  'ANDROID_VR',
  'TVHTML5_SIMPLY',
  'WEB_EMBEDDED',
  'ANDROID',
  'IOS',
];

function streamHeaders(extra = {}, { withCookie = true } = {}) {
  const headers = { ...Constants.STREAM_HEADERS, ...extra };
  const cookie = loadYoutubeCookie();
  if (withCookie && cookie) headers.Cookie = cookie;
  headers.Referer = 'https://www.youtube.com';
  headers.Origin = 'https://www.youtube.com';
  return headers;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function tempAudioPath(videoId) {
  return path.join(os.tmpdir(), `musicno-yt-${videoId}-${Date.now()}-${process.pid}.audio`);
}

async function unlinkQuiet(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch {
    /* ignore */
  }
}

async function writeBodyToHandle(fh, body) {
  let written = 0;
  for await (const chunk of Utils.streamToIterable(body)) {
    const buf = Buffer.from(chunk);
    await fh.write(buf);
    written += buf.length;
  }
  return written;
}

let cachedPoToken = null;
let cachedPoTokenAt = 0;

async function getPoToken(innertube) {
  if (cachedPoToken && Date.now() - cachedPoTokenAt < 25 * 60 * 1000) return cachedPoToken;
  const dataSyncId =
    (await innertube.account.getInfo().catch(() => null))?.contents?.contents?.[0]?.endpoint
      ?.payload?.supportedTokens?.[2]?.datasyncIdToken?.datasyncIdToken ??
    innertube.session.context.client.visitorData;
  cachedPoToken = await (await getWebPoMinter(innertube)).mint(dataSyncId);
  cachedPoTokenAt = Date.now();
  return cachedPoToken;
}

/**
 * Resolve a playable Adaptive audio URL (+ content length).
 * @param {string} [preferClient]
 */
async function resolveAdaptiveMedia(innertube, videoId, botName, preferClient) {
  const poToken = await getPoToken(innertube).catch(() => null);
  const clients = preferClient
    ? [preferClient, ...ADAPTIVE_CLIENTS.filter((c) => c !== preferClient)]
    : ADAPTIVE_CLIENTS;

  for (const client of clients) {
    try {
      const info = await innertube.getBasicInfo(videoId, {
        client,
        ...(poToken ? { po_token: poToken } : {}),
      });
      const format = info.chooseFormat({
        format: 'any',
        quality: 'best',
        type: 'audio',
        ...(poToken ? { po_token: poToken } : {}),
      });
      if (!format) continue;

      let url = format.url;
      if (!url) {
        try {
          url = await format.decipher(innertube.session.player);
        } catch {
          continue;
        }
      } else {
        try {
          url = await format.decipher(innertube.session.player);
        } catch {
          /* keep format.url */
        }
      }
      if (!url || !String(url).startsWith('http')) continue;

      const contentLength =
        Number(format.content_length) || Number(format.contentLength) || 0;
      if (contentLength < MIN_FILE_BYTES) continue;

      // Tiny probe
      const probe = await innertube.session.http.fetch_function(url, {
        headers: streamHeaders({ Range: 'bytes=0-2047' }),
        method: 'GET',
      });
      if (!(probe.status === 200 || probe.status === 206) || !probe.body) {
        try {
          probe.body?.cancel?.();
        } catch {
          /* ignore */
        }
        continue;
      }
      try {
        const reader = probe.body.getReader?.();
        if (reader) {
          await reader.read();
          await reader.cancel();
        } else {
          probe.body.cancel?.();
        }
      } catch {
        /* ignore */
      }

      return { client, url, contentLength, cpn: info.cpn };
    } catch (err) {
      console.warn(`[${botName}] host-file Adaptive ${client}: ${err?.message || err}`);
    }
  }
  return null;
}

/** Fast URL refresh — same client when possible. */
async function refreshMediaUrl(innertube, videoId, botName, preferClient) {
  const media = await resolveAdaptiveMedia(innertube, videoId, botName, preferClient);
  if (!media) throw new Error('could not refresh Adaptive media URL');
  return media;
}

async function fetchByteRange(innertube, url, start, end, withCookie) {
  return innertube.session.http.fetch_function(url, {
    headers: streamHeaders({ Range: `bytes=${start}-${end}` }, { withCookie }),
    method: 'GET',
  });
}

/**
 * Download full audio, refreshing the googlevideo URL whenever the ~900KB cap hits.
 */
async function downloadAdaptiveStitched(innertube, videoId, destPath, botName) {
  let media = await resolveAdaptiveMedia(innertube, videoId, botName);
  if (!media) throw new Error('Adaptive: no media URL');

  console.log(
    `[${botName}] host-file Adaptive ${media.client} stitch download (${media.contentLength} bytes)…`,
  );

  await unlinkQuiet(destPath);
  const fh = await fsp.open(destPath, 'w');
  const size = media.contentLength;
  let offset = 0;
  let lastLog = 0;
  let urlRefreshes = 0;
  let withCookie = true;
  let stuckAt = -1;
  let stuckCount = 0;
  const started = Date.now();

  try {
    while (offset < size) {
      if (Date.now() - started > DOWNLOAD_TIMEOUT_MS) {
        throw new Error(`stitch timed out at ${offset}/${size}`);
      }

      const end = Math.min(offset + CHUNK - 1, size - 1);
      let res;
      try {
        res = await fetchByteRange(innertube, media.url, offset, end, withCookie);
      } catch (err) {
        res = { status: 0, body: null, _err: err };
      }

      if (!(res.status === 200 || res.status === 206) || !res.body) {
        try {
          res.body?.cancel?.();
        } catch {
          /* ignore */
        }

        urlRefreshes += 1;
        if (urlRefreshes > MAX_URL_REFRESHES) {
          throw new Error(
            `Range HTTP ${res.status || 'err'} at ${offset} after ${urlRefreshes} URL refreshes`,
          );
        }
        if (offset === stuckAt) stuckCount += 1;
        else {
          stuckAt = offset;
          stuckCount = 1;
        }
        const coolMs = stuckCount >= 3 ? 3000 : 150;
        console.warn(
          `[${botName}] host-file Range ${res.status || 'err'} at ${offset} — ` +
            `refreshing URL (#${urlRefreshes}, wait ${coolMs}ms)`,
        );
        withCookie = !withCookie;
        await sleep(coolMs);
        if (stuckCount >= 3) stuckCount = 0;
        media = await refreshMediaUrl(innertube, videoId, botName, media.client);
        continue;
      }

      const n = await writeBodyToHandle(fh, res.body);
      if (n <= 0) {
        urlRefreshes += 1;
        if (urlRefreshes > MAX_URL_REFRESHES) throw new Error(`empty Range at ${offset}`);
        console.warn(`[${botName}] host-file empty Range at ${offset} — refreshing URL`);
        media = await refreshMediaUrl(innertube, videoId, botName, media.client);
        await sleep(150);
        continue;
      }

      offset += n;
      if (offset - lastLog >= 512 * 1024 || offset >= size) {
        lastLog = offset;
        console.log(
          `[${botName}] host-file stitch ${offset}/${size} (${Math.round((offset / size) * 100)}%)` +
            (urlRefreshes ? ` refreshes=${urlRefreshes}` : ''),
        );
      }
    }
  } finally {
    await fh.close();
  }

  if (offset < size * 0.95 && offset < size - 4096) {
    throw new Error(`stitch incomplete ${offset}/${size}`);
  }
  console.log(
    `[${botName}] host-file Adaptive stitch complete (${offset} bytes, ${urlRefreshes} URL refreshes)`,
  );
  return offset;
}

async function bufferStreamToFile(readable, destPath, label, botName) {
  const out = fs.createWriteStream(destPath);
  let written = 0;
  let lastProgress = Date.now();
  let settled = false;

  const cleanupTimers = () => {
    clearTimeout(absoluteTimer);
    clearInterval(idleTimer);
  };

  let rejectFn = () => {};
  const fail = (err) => {
    if (settled) return;
    settled = true;
    cleanupTimers();
    try {
      readable.destroy?.(err);
    } catch {
      /* ignore */
    }
    try {
      out.destroy(err);
    } catch {
      /* ignore */
    }
    rejectFn(err);
  };

  const absoluteTimer = setTimeout(() => {
    fail(new Error(`${label}: timed out (${written} bytes)`));
  }, 90_000);
  const idleTimer = setInterval(() => {
    if (Date.now() - lastProgress > 12_000) {
      fail(new Error(`${label}: no progress (${written} bytes)`));
    }
  }, 2000);

  return new Promise((resolve, reject) => {
    rejectFn = reject;
    readable.on('data', (chunk) => {
      if (!chunk?.length) return;
      written += chunk.length;
      lastProgress = Date.now();
      if (!out.write(chunk)) {
        readable.pause();
        out.once('drain', () => readable.resume());
      }
    });
    readable.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      out.destroy();
      reject(err);
    });
    readable.on('end', () => {
      out.end(() => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (written < MIN_FILE_BYTES) {
          reject(new Error(`${label}: only ${written} bytes`));
          return;
        }
        console.log(`[${botName}] host-file ${label} complete (${written} bytes)`);
        resolve(written);
      });
    });
    out.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });
  });
}

async function downloadOneTrack(innertube, videoId, botName) {
  await ensureYoutubePlayer(innertube, videoId);
  const destPath = tempAudioPath(videoId);
  const errors = [];

  try {
    await downloadAdaptiveStitched(innertube, videoId, destPath, botName);
    return destPath;
  } catch (err) {
    const msg = `Adaptive stitch: ${err?.message || err}`;
    errors.push(msg);
    console.warn(`[${botName}] host-file ${msg}`);
    await unlinkQuiet(destPath);
  }

  try {
    const poToken = await getPoToken(innertube).catch(() => null);
    const stream = await tryDownloadStream(innertube, videoId, { poToken, botName });
    if (stream) {
      console.log(`[${botName}] host-file downloading via innertube.download…`);
      await bufferStreamToFile(stream, destPath, 'innertube.download', botName);
      return destPath;
    }
    errors.push('innertube.download: empty');
  } catch (err) {
    errors.push(`innertube.download: ${err?.message || err}`);
    await unlinkQuiet(destPath);
  }

  throw new Error(`host-file download failed — ${errors.join(' | ')}`);
}

async function tryHostFilePlayStream(innertube, trackUrl, botName) {
  const videoId = extractYoutubeVideoId(trackUrl);
  if (!videoId) return null;

  return youtubeHostDownloadMutex.runExclusive(async () => {
    const filePath = await downloadOneTrack(innertube, videoId, botName);
    console.log(`[${botName}] host-file ready — playing from disk: ${path.basename(filePath)}`);
    return streamLocalFileThroughFfmpeg(filePath, { unlinkOnClose: true, prebufferSeconds: 1 });
  });
}

module.exports = {
  tryHostFilePlayStream,
  youtubeHostDownloadMutex,
};
