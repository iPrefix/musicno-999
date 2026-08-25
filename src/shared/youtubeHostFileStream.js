/**
 * Host-safe YouTube playback: download the FULL audio to a temp file first,
 * then play from disk.
 *
 * Evidence from Cybrancee:
 *   - Live FFmpeg → googlevideo often HTTP 403
 *   - Live SABR starts then dies mid-song (No media parts / APF:Failed)
 *   - SABR is a live progressive stream — "full buffer until end" hangs for
 *     the whole song length (bot joins voice, silence). Do NOT buffer SABR.
 *
 * Strategy: Adaptive URL download via HTTP Range headers (same method as the
 * probe that already works), then innertube.download → file. Live SABR stays
 * as a resolveYoutubeStream fallback only.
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

const RANGE_CHUNK = 2 * 1024 * 1024; // 2MB — smaller chunks survive flaky CDNs better
const MIN_FILE_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 90_000;

const ADAPTIVE_CLIENTS = [
  { client: 'MWEB', requirePoToken: true, requireDecipher: true },
  { client: 'WEB', requirePoToken: false, requireDecipher: true },
  { client: 'ANDROID_VR', requirePoToken: true, requireDecipher: true },
  { client: 'WEB_EMBEDDED', requirePoToken: true, requireDecipher: true },
  { client: 'ANDROID', requirePoToken: true, requireDecipher: false },
  { client: 'IOS', requirePoToken: false, requireDecipher: false },
];

function streamHeaders(extra = {}) {
  const headers = { ...Constants.STREAM_HEADERS, ...extra };
  const cookie = loadYoutubeCookie();
  if (cookie) headers.Cookie = cookie;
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

async function fileSizeOrZero(filePath) {
  try {
    return (await fsp.stat(filePath)).size;
  } catch {
    return 0;
  }
}

async function unlinkQuiet(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch {
    /* ignore */
  }
}

async function writeBodyToFile(fh, body) {
  let written = 0;
  for await (const chunk of Utils.streamToIterable(body)) {
    const buf = Buffer.from(chunk);
    await fh.write(buf);
    written += buf.length;
  }
  return written;
}

/**
 * Download googlevideo audio with the same Range-header method that already
 * passes the Adaptive probe on Cybrancee (query-param &range= often 403s).
 */
async function downloadUrlToFile(innertube, url, contentLength, destPath, botName) {
  const size = Number(contentLength) || 0;

  // 1) Single full GET — fine for typical audio (a few MB).
  try {
    const res = await innertube.session.http.fetch_function(url, {
      headers: streamHeaders(),
      method: 'GET',
    });
    if ((res.status === 200 || res.status === 206) && res.body) {
      const fh = await fsp.open(destPath, 'w');
      let total = 0;
      try {
        total = await writeBodyToFile(fh, res.body);
      } finally {
        await fh.close();
      }
      const goodEnough =
        total >= MIN_FILE_BYTES && (size <= 0 || total >= size * 0.95 || total >= size - 2048);
      if (goodEnough) {
        console.log(`[${botName}] host-file Adaptive GET wrote ${total} bytes`);
        return total;
      }
      console.warn(
        `[${botName}] host-file Adaptive GET incomplete (${total}/${size || '?'}) — trying Range headers`,
      );
    } else {
      console.warn(`[${botName}] host-file Adaptive GET HTTP ${res.status} — trying Range headers`);
      try {
        res.body?.cancel?.();
      } catch {
        /* ignore */
      }
    }
  } catch (err) {
    console.warn(`[${botName}] host-file Adaptive GET error: ${err?.message || err}`);
  }

  if (size <= 0) {
    throw new Error('Adaptive download failed (no content length for Range fallback)');
  }

  // 2) HTTP Range headers (matches working probe: Range: bytes=0-2047).
  // Re-open with 'w' so the write offset is always at 0 (truncate alone is not enough).
  await unlinkQuiet(destPath);
  const fh = await fsp.open(destPath, 'w');
  let total = 0;
  try {
    let start = 0;
    while (start < size) {
      const end = Math.min(start + RANGE_CHUNK - 1, size - 1);
      const res = await innertube.session.http.fetch_function(url, {
        headers: streamHeaders({ Range: `bytes=${start}-${end}` }),
        method: 'GET',
      });
      if (!(res.status === 200 || res.status === 206) || !res.body) {
        throw new Error(`Range download HTTP ${res.status} at bytes=${start}-${end}`);
      }
      const n = await writeBodyToFile(fh, res.body);
      if (n <= 0) throw new Error(`Range download empty at bytes=${start}-${end}`);
      total += n;
      start = end + 1;
      console.log(`[${botName}] host-file Adaptive Range progress ${total}/${size}`);
    }
    console.log(`[${botName}] host-file Adaptive Range wrote ${total} bytes`);
    return total;
  } finally {
    await fh.close();
  }
}

async function resolveAdaptiveMedia(innertube, videoId, botName) {
  let poToken;
  let first = true;
  for (const cfg of ADAPTIVE_CLIENTS) {
    if (!first) await sleep(300);
    first = false;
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
      if (!format) continue;

      let url = format.url;
      if (cfg.requireDecipher || !url) {
        try {
          url = await format.decipher(innertube.session.player);
        } catch {
          continue;
        }
      }
      if (!url || !String(url).startsWith('http')) continue;

      // Probe with Range header — proven to work on Cybrancee when HEAD/FFmpeg 403.
      const probe = await innertube.session.http.fetch_function(url, {
        headers: streamHeaders({ Range: 'bytes=0-2047' }),
        method: 'GET',
      });
      if (!(probe.status === 200 || probe.status === 206) || !probe.body) {
        console.warn(
          `[${botName}] host-file Adaptive ${cfg.client}: probe HTTP ${probe.status}`,
        );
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

      const contentLength =
        Number(format.content_length) ||
        Number(format.contentLength) ||
        0;

      return {
        client: cfg.client,
        url,
        contentLength,
      };
    } catch (err) {
      console.warn(
        `[${botName}] host-file Adaptive ${cfg.client} failed:`,
        err?.message || err,
      );
    }
  }
  return null;
}

/**
 * Pipe a Node readable to disk with idle + absolute timeouts.
 */
async function bufferStreamToFile(readable, destPath, label, botName) {
  const out = fs.createWriteStream(destPath);
  let written = 0;
  let lastProgress = Date.now();
  let settled = false;
  let lastLog = 0;

  const cleanupTimers = () => {
    clearTimeout(absoluteTimer);
    clearInterval(idleTimer);
  };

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

  let rejectFn = () => {};
  let resolveFn = () => {};

  const absoluteTimer = setTimeout(() => {
    fail(new Error(`${label}: download timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s (${written} bytes)`));
  }, DOWNLOAD_TIMEOUT_MS);

  const idleTimer = setInterval(() => {
    if (Date.now() - lastProgress > 15_000) {
      fail(new Error(`${label}: no download progress for 15s (${written} bytes)`));
    }
  }, 2000);

  return new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;

    readable.on('data', (chunk) => {
      if (!chunk?.length) return;
      written += chunk.length;
      lastProgress = Date.now();
      if (written - lastLog >= 512 * 1024) {
        lastLog = written;
        console.log(`[${botName}] host-file ${label} progress ${written} bytes`);
      }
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
          reject(new Error(`${label}: ended with only ${written} bytes`));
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

  // 1) Adaptive URL → file (Range headers / GET — not live FFmpeg, not SABR).
  try {
    const media = await resolveAdaptiveMedia(innertube, videoId, botName);
    if (media) {
      console.log(
        `[${botName}] host-file downloading via Adaptive ${media.client} (${media.contentLength || '?'} bytes)…`,
      );
      const written = await downloadUrlToFile(
        innertube,
        media.url,
        media.contentLength,
        destPath,
        botName,
      );
      if (written >= MIN_FILE_BYTES) {
        console.log(`[${botName}] host-file Adaptive download complete (${written} bytes)`);
        return destPath;
      }
      const msg = `Adaptive: file too small (${written})`;
      errors.push(msg);
      console.warn(`[${botName}] host-file ${msg}`);
      await unlinkQuiet(destPath);
    } else {
      errors.push('Adaptive: no media URL');
      console.warn(`[${botName}] host-file Adaptive: no media URL`);
    }
  } catch (err) {
    const msg = `Adaptive: ${err?.message || err}`;
    errors.push(msg);
    console.warn(`[${botName}] host-file ${msg}`);
    await unlinkQuiet(destPath);
  }

  // 2) innertube.download → file (finite VOD stream — has an end).
  try {
    let poToken;
    try {
      const dataSyncId =
        (await innertube.account.getInfo().catch(() => null))?.contents?.contents?.[0]?.endpoint
          ?.payload?.supportedTokens?.[2]?.datasyncIdToken?.datasyncIdToken ??
        innertube.session.context.client.visitorData;
      poToken = await (await getWebPoMinter(innertube)).mint(dataSyncId);
    } catch {
      /* optional */
    }
    const stream = await tryDownloadStream(innertube, videoId, { poToken, botName });
    if (stream) {
      console.log(`[${botName}] host-file downloading via innertube.download…`);
      await bufferStreamToFile(stream, destPath, 'innertube.download', botName);
      return destPath;
    }
    errors.push('innertube.download: empty');
    console.warn(`[${botName}] host-file innertube.download: empty`);
  } catch (err) {
    const msg = `innertube.download: ${err?.message || err}`;
    errors.push(msg);
    console.warn(`[${botName}] host-file ${msg}`);
    await unlinkQuiet(destPath);
  }

  // SABR is intentionally NOT fully buffered here — it is a live progressive
  // stream and "wait until end" leaves the bot in voice with silence for minutes.
  throw new Error(`host-file download failed — ${errors.join(' | ')}`);
}

/**
 * Download complete audio (serialized), then return a local-file FFmpeg WAV stream.
 * @returns {Promise<import('node:stream').Readable>}
 */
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
