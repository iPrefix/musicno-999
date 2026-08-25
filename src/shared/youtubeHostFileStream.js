/**
 * Host-safe YouTube playback: download the FULL audio to a temp file first,
 * then play from disk.
 *
 * Evidence from Cybrancee logs (not theory):
 *   - Live SABR starts then dies mid-song ("No media parts" / APF:Failed)
 *   - Direct googlevideo via FFmpeg often returns HTTP 403 on datacenter IPs
 *   - Multi-bot concurrent live streams make BotGuard kill active tracks
 *
 * Once the file is complete on disk, Discord playback cannot be cut by YouTube.
 * Downloads are serialized across the fleet so only one YouTube fetch runs at a time.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Constants, Utils } = require('youtubei.js');
const { AsyncMutex } = require('./asyncMutex');
const { loadYoutubeCookie } = require('./youtubeCookie');
const { getWebPoMinter, ensureYoutubePlayer, createYoutubeSabrRawStream } = require('./youtubeSabrStream');
const {
  extractYoutubeVideoId,
  tryDownloadStream,
  streamLocalFileThroughFfmpeg,
} = require('./youtubeCreateStreamUrl');

const youtubeHostDownloadMutex = new AsyncMutex();

const RANGE_CHUNK = 10 * 1024 * 1024;
const MIN_FILE_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 180_000;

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
    const st = await fsp.stat(filePath);
    return st.size;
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

/**
 * Download googlevideo URL fully via Range GETs (HEAD often 403; live FFmpeg often 403).
 */
async function downloadUrlToFile(innertube, url, contentLength, destPath, cpn) {
  const size = Number(contentLength) || 0;
  const fh = await fsp.open(destPath, 'w');
  try {
    if (size > 0) {
      let start = 0;
      while (start < size) {
        const end = Math.min(start + RANGE_CHUNK - 1, size - 1);
        const fUrl = cpn
          ? `${url}&cpn=${cpn}&range=${start}-${end}`
          : `${url}&range=${start}-${end}`;
        const res = await innertube.session.http.fetch_function(fUrl, {
          headers: streamHeaders(),
        });
        if (!res.ok || !res.body) {
          throw new Error(`range download HTTP ${res.status} at ${start}-${end}`);
        }
        for await (const chunk of Utils.streamToIterable(res.body)) {
          await fh.write(Buffer.from(chunk));
        }
        start = end + 1;
      }
      return;
    }

    // Unknown length — single GET.
    const res = await innertube.session.http.fetch_function(url, {
      headers: streamHeaders(),
    });
    if (!res.ok || !res.body) {
      throw new Error(`full download HTTP ${res.status}`);
    }
    for await (const chunk of Utils.streamToIterable(res.body)) {
      await fh.write(Buffer.from(chunk));
    }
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

      // Tiny probe — same as Adaptive path (Range GET, not HEAD).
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

      return {
        client: cfg.client,
        url,
        contentLength: Number(format.content_length) || 0,
        cpn: info.cpn,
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

async function pipeReadableToFile(readable, destPath, label, botName) {
  await pipeline(readable, fs.createWriteStream(destPath));
  const size = await fileSizeOrZero(destPath);
  if (size < MIN_FILE_BYTES) {
    throw new Error(`${label}: file too small (${size} bytes)`);
  }
  console.log(`[${botName}] host-file ${label} complete (${size} bytes)`);
  return size;
}

/**
 * Buffer a live Readable fully to disk, with idle + absolute timeouts.
 * Used for SABR / innertube.download so mid-song death happens before play starts.
 */
async function bufferStreamToFile(readable, destPath, label, botName) {
  const out = fs.createWriteStream(destPath);
  let written = 0;
  let lastProgress = Date.now();
  let settled = false;

  const fail = (err) => {
    if (settled) return;
    settled = true;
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
  };

  return new Promise((resolve, reject) => {
    const absoluteTimer = setTimeout(() => {
      fail(new Error(`${label}: download timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s`));
    }, DOWNLOAD_TIMEOUT_MS);

    const idleTimer = setInterval(() => {
      if (Date.now() - lastProgress > 20_000) {
        fail(new Error(`${label}: no download progress for 20s`));
      }
    }, 2000);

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
      clearTimeout(absoluteTimer);
      clearInterval(idleTimer);
      if (settled) return;
      settled = true;
      out.destroy();
      reject(err);
    });
    readable.on('end', () => {
      out.end(() => {
        clearTimeout(absoluteTimer);
        clearInterval(idleTimer);
        if (settled) return;
        settled = true;
        if (written < MIN_FILE_BYTES) {
          reject(new Error(`${label}: ended with only ${written} bytes`));
          return;
        }
        console.log(`[${botName}] host-file ${label} complete (${written} bytes)`);
        resolve(written);
      });
    });
    out.on('error', (err) => {
      clearTimeout(absoluteTimer);
      clearInterval(idleTimer);
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function downloadOneTrack(innertube, videoId, botName) {
  await ensureYoutubePlayer(innertube, videoId);
  const destPath = tempAudioPath(videoId);
  const errors = [];

  // 1) Adaptive URL → full Range download (bypasses FFmpeg→googlevideo 403).
  try {
    const media = await resolveAdaptiveMedia(innertube, videoId, botName);
    if (media) {
      console.log(
        `[${botName}] host-file downloading via Adaptive ${media.client} (${media.contentLength || '?'} bytes)…`,
      );
      await downloadUrlToFile(
        innertube,
        media.url,
        media.contentLength,
        destPath,
        media.cpn,
      );
      const size = await fileSizeOrZero(destPath);
      if (size >= MIN_FILE_BYTES) {
        console.log(`[${botName}] host-file Adaptive download complete (${size} bytes)`);
        return destPath;
      }
      errors.push(`Adaptive: file too small (${size})`);
      await unlinkQuiet(destPath);
    } else {
      errors.push('Adaptive: no media URL');
    }
  } catch (err) {
    errors.push(`Adaptive: ${err?.message || err}`);
    await unlinkQuiet(destPath);
  }

  // 2) innertube.download → file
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
      await pipeReadableToFile(stream, destPath, 'innertube.download', botName);
      return destPath;
    }
    errors.push('innertube.download: empty');
  } catch (err) {
    errors.push(`innertube.download: ${err?.message || err}`);
    await unlinkQuiet(destPath);
  }

  // 3) SABR fully buffered to disk (live SABR mid-song death becomes a pre-play failure).
  try {
    console.log(`[${botName}] host-file downloading via SABR (full buffer)…`);
    const sabr = await createYoutubeSabrRawStream(innertube, `https://www.youtube.com/watch?v=${videoId}`, botName);
    await bufferStreamToFile(sabr, destPath, 'SABR', botName);
    return destPath;
  } catch (err) {
    errors.push(`SABR: ${err?.message || err}`);
    await unlinkQuiet(destPath);
  }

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
