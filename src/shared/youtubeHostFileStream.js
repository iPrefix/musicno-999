/**
 * Host-safe YouTube playback: download FULL audio to a temp file, then play from disk.
 *
 * Cybrancee evidence (2026-08-25):
 *   - Probe Range bytes=0-2047 → OK
 *   - Full GET / large Range (2MB) → HTTP 403
 *   - Live SABR plays ~10–20s then dies (~952KB, "No media parts")
 *
 * So we download the media URL in TINY Range slices (same size class as the
 * working probe), stitch to a temp file, then FFmpeg the local file.
 * Live SABR is a last resort only — it cannot finish a full track on this IP.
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
const DOWNLOAD_TIMEOUT_MS = 240_000;
/** Chunk sizes to try — large first (faster), then down to the proven-working probe size. */
const RANGE_SIZES = [
  64 * 1024, // 64KB
  16 * 1024, // 16KB
  8 * 1024, // 8KB
  2 * 1024, // 2KB — same as Adaptive probe that returns 206 on Cybrancee
];

const ADAPTIVE_CLIENTS = [
  { client: 'MWEB', requirePoToken: true, requireDecipher: true },
  { client: 'WEB', requirePoToken: false, requireDecipher: true },
  { client: 'ANDROID_VR', requirePoToken: true, requireDecipher: true },
  { client: 'TVHTML5_SIMPLY', requirePoToken: false, requireDecipher: true },
  { client: 'WEB_EMBEDDED', requirePoToken: true, requireDecipher: true },
  { client: 'ANDROID', requirePoToken: true, requireDecipher: false },
  { client: 'IOS', requirePoToken: false, requireDecipher: false },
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

async function writeBodyToFile(fh, body) {
  let written = 0;
  for await (const chunk of Utils.streamToIterable(body)) {
    const buf = Buffer.from(chunk);
    await fh.write(buf);
    written += buf.length;
  }
  return written;
}

async function fetchRange(innertube, url, start, end, { withCookie, useQueryRange, cpn }) {
  let fetchUrl = url;
  /** @type {Record<string, string>} */
  let headers;
  if (useQueryRange) {
    // youtubei AdaptiveStream style: range in query string
    const rangePart = `range=${start}-${end}`;
    fetchUrl = cpn ? `${url}&cpn=${cpn}&${rangePart}` : `${url}&${rangePart}`;
    headers = streamHeaders({}, { withCookie });
  } else {
    headers = streamHeaders({ Range: `bytes=${start}-${end}` }, { withCookie });
  }
  const res = await innertube.session.http.fetch_function(fetchUrl, {
    headers,
    method: 'GET',
  });
  return res;
}

/**
 * Find a Range slice size that the CDN accepts (probe proved ~2KB works; 2MB 403s).
 */
async function findWorkingRangeSize(innertube, url, size, botName, opts) {
  for (const chunk of RANGE_SIZES) {
    const end = Math.min(chunk - 1, size - 1);
    const res = await fetchRange(innertube, url, 0, end, opts);
    if ((res.status === 200 || res.status === 206) && res.body) {
      // Drain/cancel so we don't keep the socket.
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
      console.log(
        `[${botName}] host-file Range OK at ${chunk}B ` +
          `(cookie=${opts.withCookie}, queryRange=${opts.useQueryRange})`,
      );
      return chunk;
    }
    try {
      res.body?.cancel?.();
    } catch {
      /* ignore */
    }
    console.warn(
      `[${botName}] host-file Range ${chunk}B → HTTP ${res.status} ` +
        `(cookie=${opts.withCookie}, queryRange=${opts.useQueryRange})`,
    );
  }
  return null;
}

/**
 * Download entire audio via tiny HTTP ranges (bypasses large-GET 403 on datacenter IPs).
 */
async function downloadUrlToFile(innertube, url, contentLength, destPath, botName, cpn) {
  const size = Number(contentLength) || 0;
  if (size < MIN_FILE_BYTES) {
    throw new Error(`Adaptive content_length too small (${size})`);
  }

  const strategies = [
    { withCookie: true, useQueryRange: false },
    { withCookie: false, useQueryRange: false },
    { withCookie: true, useQueryRange: true },
    { withCookie: false, useQueryRange: true },
  ];

  let lastErr = null;
  for (const strat of strategies) {
    const chunkSize = await findWorkingRangeSize(innertube, url, size, botName, {
      ...strat,
      cpn,
    });
    if (!chunkSize) {
      lastErr = new Error(
        `no working Range size (cookie=${strat.withCookie}, query=${strat.useQueryRange})`,
      );
      continue;
    }

    await unlinkQuiet(destPath);
    const fh = await fsp.open(destPath, 'w');
    let total = 0;
    let lastLog = 0;
    const started = Date.now();
    try {
      let start = 0;
      let consecutiveFail = 0;
      while (start < size) {
        if (Date.now() - started > DOWNLOAD_TIMEOUT_MS) {
          throw new Error(`tiny-Range download timed out at ${total}/${size}`);
        }
        const end = Math.min(start + chunkSize - 1, size - 1);
        const res = await fetchRange(innertube, url, start, end, { ...strat, cpn });
        if (!(res.status === 200 || res.status === 206) || !res.body) {
          consecutiveFail += 1;
          try {
            res.body?.cancel?.();
          } catch {
            /* ignore */
          }
          if (consecutiveFail >= 3) {
            throw new Error(`Range HTTP ${res.status} at ${start}-${end} (x${consecutiveFail})`);
          }
          await sleep(400 * consecutiveFail);
          continue;
        }
        const n = await writeBodyToFile(fh, res.body);
        if (n <= 0) {
          consecutiveFail += 1;
          if (consecutiveFail >= 3) throw new Error(`empty Range body at ${start}-${end}`);
          await sleep(300);
          continue;
        }
        consecutiveFail = 0;
        total += n;
        start += n;
        if (total - lastLog >= 256 * 1024 || start >= size) {
          lastLog = total;
          console.log(
            `[${botName}] host-file tiny-Range ${total}/${size} (${Math.round((total / size) * 100)}%)`,
          );
        }
        // Light pacing — bursty Range spam also triggers 403 on some CDNs.
        if (chunkSize <= 8 * 1024) await sleep(15);
      }
      if (total < size * 0.95 && total < size - 4096) {
        throw new Error(`tiny-Range incomplete ${total}/${size}`);
      }
      console.log(`[${botName}] host-file tiny-Range complete (${total} bytes)`);
      return total;
    } catch (err) {
      lastErr = err;
      console.warn(`[${botName}] host-file tiny-Range strategy failed: ${err?.message || err}`);
    } finally {
      await fh.close();
    }
  }

  throw lastErr || new Error('Adaptive tiny-Range download failed');
}

async function resolveAdaptiveMedia(innertube, videoId, botName) {
  let poToken;
  let first = true;
  for (const cfg of ADAPTIVE_CLIENTS) {
    if (!first) await sleep(250);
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

      const contentLength =
        Number(format.content_length) || Number(format.contentLength) || 0;
      if (contentLength < MIN_FILE_BYTES) {
        console.warn(
          `[${botName}] host-file Adaptive ${cfg.client}: bad content_length ${contentLength}`,
        );
        continue;
      }

      // Tiny probe — must match what Cybrancee accepts.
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
        // Try again without Cookie on media CDN.
        const probe2 = await innertube.session.http.fetch_function(url, {
          headers: streamHeaders({ Range: 'bytes=0-2047' }, { withCookie: false }),
          method: 'GET',
        });
        if (!(probe2.status === 200 || probe2.status === 206) || !probe2.body) {
          console.warn(
            `[${botName}] host-file Adaptive ${cfg.client}: probe(no-cookie) HTTP ${probe2.status}`,
          );
          try {
            probe2.body?.cancel?.();
          } catch {
            /* ignore */
          }
          continue;
        }
        try {
          probe2.body.cancel?.();
        } catch {
          /* ignore */
        }
      } else {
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
      }

      return {
        client: cfg.client,
        url,
        contentLength,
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
    fail(new Error(`${label}: timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s (${written} bytes)`));
  }, DOWNLOAD_TIMEOUT_MS);

  const idleTimer = setInterval(() => {
    if (Date.now() - lastProgress > 15_000) {
      fail(new Error(`${label}: no progress for 15s (${written} bytes)`));
    }
  }, 2000);

  return new Promise((resolve, reject) => {
    rejectFn = reject;

    readable.on('data', (chunk) => {
      if (!chunk?.length) return;
      written += chunk.length;
      lastProgress = Date.now();
      if (written - lastLog >= 256 * 1024) {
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

  // Fresh Adaptive URL → tiny-Range stitch to disk.
  try {
    const media = await resolveAdaptiveMedia(innertube, videoId, botName);
    if (media) {
      console.log(
        `[${botName}] host-file downloading via Adaptive ${media.client} ` +
          `(${media.contentLength} bytes, tiny-Range)…`,
      );
      const written = await downloadUrlToFile(
        innertube,
        media.url,
        media.contentLength,
        destPath,
        botName,
        media.cpn,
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

  // innertube.download → file (rarely works on this host, but try).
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
  } catch (err) {
    const msg = `innertube.download: ${err?.message || err}`;
    errors.push(msg);
    console.warn(`[${botName}] host-file ${msg}`);
    await unlinkQuiet(destPath);
  }

  throw new Error(`host-file download failed — ${errors.join(' | ')}`);
}

/**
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
