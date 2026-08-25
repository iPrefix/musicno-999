/**
 * Resolve a playable audio stream for FFmpeg when using discord-player's
 * custom YoutubeExtractor createStream.
 *
 * Strategy:
 *   1. Resolve a direct HTTPS URL from streaming_data (several InnerTube
 *      clients), then stream it through OUR OWN FFmpeg with aggressive
 *      reconnection + a small pre-buffer, handing discord-player a clean WAV
 *      Readable. This is the key to glitch-free audio: discord-player's
 *      built-in URL path does NOT pass `-reconnect_on_http_error` /
 *      `-reconnect_on_network_error`, so when googlevideo throttles or returns
 *      a transient 403/5xx mid-song, its FFmpeg drops samples → the "electric"
 *      buzz. Our FFmpeg rides over those blips instead.
 *   2. Fallback — call innertube.download(), youtubei.js's high-level streamer,
 *      for videos where direct-URL resolution fails (age-gated, strict cipher).
 */

const { spawn } = require('node:child_process');
const { Readable, Transform, PassThrough } = require('node:stream');
const { resolveFfmpegPath, ffmpegReconnectArgs } = require('./ffmpegPath');
const { loadYoutubeCookie, resolveCookieFilePath, cookieFileExists } = require('./youtubeCookie');
const ffmpegPath = resolveFfmpegPath();

// 48kHz · stereo · s16 → bytes/sec, used to size the pre-buffer in seconds.
const WAV_BYTES_PER_SECOND = 48000 * 2 * 2;
// Seconds of AUDIO held back, then released to sit in the downstream buffer and
// drain at playback rate — a sustained jitter buffer that absorbs a mid-song
// googlevideo reconnect (the `Error in the pull function` blips) up to ~3s long,
// so the brief dropout never reaches the listener. Startup latency stays small
// (~0.3s): FFmpeg decodes a VOD far faster than real-time, so 3s of audio buffers
// in a fraction of a second of wall-clock — unlike a live radio feed, which can
// only fill at real-time.
const PREBUFFER_SECONDS = 3;

/**
 * Holds back the first N bytes before emitting anything, so discord-player's
 * reader starts with a cushion. Absorbs the brief gap while our FFmpeg
 * reconnects to googlevideo after a throttle/▒5xx blip.
 */
class Prebuffer extends Transform {
  constructor(prebufferBytes) {
    super();
    this._target = prebufferBytes | 0;
    this._held = [];
    this._heldBytes = 0;
    this._open = this._target <= 0;
  }

  _transform(chunk, _enc, cb) {
    if (this._open) {
      this.push(chunk);
      return cb();
    }
    this._held.push(chunk);
    this._heldBytes += chunk.length;
    if (this._heldBytes >= this._target) {
      this._open = true;
      for (const c of this._held) this.push(c);
      this._held = [];
    }
    cb();
  }

  _flush(cb) {
    for (const c of this._held) this.push(c);
    this._held = [];
    cb();
  }
}

/**
 * FFmpeg argv that reads a remote googlevideo URL resiliently and emits a
 * streamed WAV (lossless s16le 48k stereo) on stdout. WAV keeps it lossless —
 * discord-player's own FFmpeg then just demuxes the PCM, so there's no extra
 * encode step coloring the audio.
 */
function buildYoutubeFfmpegArgs(url) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    // Resilient HTTP input — the part discord-player's default path lacks.
    ...ffmpegReconnectArgs({ delayMax: 2 }),
    '-rw_timeout', '15000000', // 15s — abandon a truly dead connection
    '-user_agent',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  ];

  // Datacenter hosts often 403 googlevideo without a browser Cookie + Referer.
  const cookie = loadYoutubeCookie();
  const headerLines = ['Referer: https://www.youtube.com\r\n', 'Origin: https://www.youtube.com\r\n'];
  if (cookie) headerLines.push(`Cookie: ${cookie}\r\n`);
  args.push('-headers', headerLines.join(''));

  args.push(
    '-i', url,
    '-vn',
    // Clip protection for the Opus encoder. Modern music (esp. loudness-maximized
    // Arabic/pop) is brick-walled right at 0 dBFS. Fed at unity, the decoded
    // inter-sample peaks overshoot full scale and CLIP inside Opus on loud parts
    // — the "electric"/buzz. A peak LIMITER caps only those peaks just under full
    // scale (limit=0.9 ≈ -0.9 dB) instead of attenuating the whole track, so the
    // bot stays as LOUD as Lara/Lavalink while never clipping. level=0 disables
    // alimiter's auto make-up gain (we don't want it pumping quiet passages up).
    '-af', 'alimiter=limit=0.9:level=0',
    '-ar', '48000',
    '-ac', '2',
    '-f', 'wav',
    'pipe:1',
  );
  return args;
}

/**
 * Transient FFmpeg stderr lines that our `-reconnect*` flags recover from on
 * their own (googlevideo drops a TLS connection mid-song; FFmpeg reopens it and
 * the prebuffer covers the gap, so the listener hears nothing). These are noise,
 * not problems — don't surface them as warnings.
 */
function isBenignFfmpegLine(line) {
  // Includes Windows Winsock transients: -10054 (connection reset by peer),
  // -10053 (aborted), -10060 (timed out), -10061 (refused) — all reconnectable.
  return /pull function|reconnect|connection reset|broken pipe|end of file|i\/?o error|timed out|deprecated|-?100(5[34]|6[01])\b/i.test(
    line,
  );
}

/**
 * Spawn our FFmpeg against a resolved direct URL and return a pre-buffered
 * Readable (WAV). Cleans up the child process when the stream ends/errors.
 */
function streamUrlThroughFfmpeg(url) {
  const proc = spawn(ffmpegPath, buildYoutubeFfmpegArgs(url), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let firstErrLogged = false;
  const recentErr = [];
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      recentErr.push(line);
      if (recentErr.length > 6) recentErr.shift();
      if (!firstErrLogged && !isBenignFfmpegLine(line)) {
        console.warn('[ytStream]', line);
        firstErrLogged = true;
      }
    }
  });
  proc.on('error', (err) => console.warn('[ytStream] ffmpeg spawn error:', err.message));

  // No-audio watchdog. If FFmpeg produces ZERO output within 8s, googlevideo is
  // not serving media bytes to this server — the classic datacenter-IP block
  // (URL resolves, but the media CDN 403s the host). Say so plainly, and dump the
  // otherwise-suppressed FFmpeg output so a host operator can see the real cause.
  let gotData = false;
  const noDataTimer = setTimeout(() => {
    if (gotData) return;
    console.warn(
      '[ytStream] ⚠️ No audio from YouTube within 8s — the media server is not ' +
        "sending bytes to this host. On a datacenter host (Bot-Hosting.net etc.) " +
        'this is almost always YouTube blocking the server IP. The bot connects ' +
        'and "plays" but you hear nothing.',
    );
    if (recentErr.length) console.warn('[ytStream] last FFmpeg output:', recentErr.join(' | '));
  }, 8000);
  noDataTimer.unref?.();
  proc.stdout.once('data', () => {
    gotData = true;
    clearTimeout(noDataTimer);
  });

  const out = proc.stdout.pipe(new Prebuffer(Math.floor(WAV_BYTES_PER_SECOND * PREBUFFER_SECONDS)));
  const kill = () => {
    clearTimeout(noDataTimer);
    try { proc.kill('SIGKILL'); } catch { /* already gone */ }
  };
  out.once('close', kill);
  out.once('error', kill);
  proc.once('close', () => { clearTimeout(noDataTimer); out.destroy(); });
  return out;
}

/**
 * Play a local audio file through FFmpeg → prebuffered WAV.
 * Used after a full YouTube download to disk (host-safe: no mid-song CDN cuts).
 */
function streamLocalFileThroughFfmpeg(filePath, { unlinkOnClose = false, prebufferSeconds = 1 } = {}) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    '-i', filePath,
    '-vn',
    '-af', 'alimiter=limit=0.9:level=0',
    '-ar', '48000',
    '-ac', '2',
    '-f', 'wav',
    'pipe:1',
  ];
  const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let firstErrLogged = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || isBenignFfmpegLine(line)) continue;
      if (!firstErrLogged) {
        console.warn('[ytStream]', line);
        firstErrLogged = true;
      }
    }
  });

  const out = proc.stdout.pipe(
    new Prebuffer(Math.floor(WAV_BYTES_PER_SECOND * Math.max(0, prebufferSeconds))),
  );
  const cleanup = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    if (unlinkOnClose) {
      try {
        require('node:fs').unlinkSync(filePath);
      } catch {
        /* ignore */
      }
    }
  };
  out.once('close', cleanup);
  out.once('error', cleanup);
  proc.once('close', () => out.destroy());
  return out;
}

/**
 * Pipe a Node readable (e.g. SABR WebM) through FFmpeg → prebuffered WAV.
 * Absorbs brief SABR blips; when SABR dies completely the track still ends,
 * but without as much Opus buzz from a truncated container.
 */
function streamNodeThroughFfmpeg(inputStream, { prebufferSeconds = 4 } = {}) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    '-i', 'pipe:0',
    '-vn',
    '-af', 'alimiter=limit=0.9:level=0',
    '-ar', '48000',
    '-ac', '2',
    '-f', 'wav',
    'pipe:1',
  ];
  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });

  let firstErrLogged = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || isBenignFfmpegLine(line)) continue;
      if (!firstErrLogged) {
        console.warn('[ytStream]', line);
        firstErrLogged = true;
      }
    }
  });

  inputStream.pipe(proc.stdin);
  inputStream.on('error', () => {
    try {
      proc.stdin.destroy();
    } catch {
      /* ignore */
    }
  });

  const out = proc.stdout.pipe(
    new Prebuffer(Math.floor(WAV_BYTES_PER_SECOND * prebufferSeconds)),
  );
  const kill = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  };
  out.once('close', kill);
  out.once('error', kill);
  proc.once('close', () => out.destroy());
  return out;
}

/** Decode a container stream (WebM/SABR) to raw s16le PCM 48k stereo. */
function streamNodeToPcmProcess(inputStream) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    '-i', 'pipe:0',
    '-vn',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1',
  ];
  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', () => {});
  inputStream.pipe(proc.stdin);
  inputStream.on('error', () => {
    try {
      proc.stdin.destroy();
    } catch {
      /* ignore */
    }
  });
  const kill = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  };
  proc.stdout.on('close', kill);
  proc.stdout.on('error', kill);
  return proc;
}

/** Wrap raw s16le PCM as WAV for discord-player (one header for the whole chain). */
function streamPcmThroughWavFfmpeg(pcmStream, { prebufferSeconds = 1 } = {}) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    '-i', 'pipe:0',
    '-af', 'alimiter=limit=0.9:level=0',
    '-f', 'wav',
    'pipe:1',
  ];
  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let firstErrLogged = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    for (const raw of String(chunk).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || isBenignFfmpegLine(line)) continue;
      if (!firstErrLogged) {
        console.warn('[ytStream]', line);
        firstErrLogged = true;
      }
    }
  });
  pcmStream.pipe(proc.stdin);
  pcmStream.on('error', () => {
    try {
      proc.stdin.destroy();
    } catch {
      /* ignore */
    }
  });
  const out = proc.stdout.pipe(
    new Prebuffer(Math.floor(WAV_BYTES_PER_SECOND * Math.max(0, prebufferSeconds))),
  );
  const kill = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  };
  out.once('close', kill);
  out.once('error', kill);
  proc.once('close', () => out.destroy());
  return out;
}

// Order matters: cheaper / more permissive clients first. Added MWEB and
// WEB_EMBEDDED for the videos that ANDROID_VR / WEB can't see directly.
const INNERTUBE_CLIENTS_BASE = [
  'ANDROID_VR',
  'ANDROID',
  'ANDROID_MUSIC',
  'WEB',
  'WEB_EMBEDDED',
  'MWEB',
  'TVHTML5_SIMPLY',
  'TV_EMBEDDED',
  'IOS',
];

function innertubeClients() {
  if (!loadYoutubeCookie()) return INNERTUBE_CLIENTS_BASE;
  return ['WEB', ...INNERTUBE_CLIENTS_BASE.filter((c) => c !== 'WEB')];
}

// Clients that have proven reliable for the .download() fallback (audio-only,
// no cipher headaches). WEB first when a browser cookie is present.
function downloadClients() {
  const base = ['ANDROID_VR', 'MWEB', 'WEB_EMBEDDED', 'ANDROID', 'IOS', 'WEB'];
  if (loadYoutubeCookie()) return ['WEB', ...base.filter((c) => c !== 'WEB')];
  return base;
}

function hasDirectUrl(f) {
  return f && typeof f.url === 'string' && f.url.length > 10;
}

function pickDirectFromStreamingData(streaming_data) {
  if (!streaming_data) return null;
  const adaptive = streaming_data.adaptive_formats ?? [];

  const aud = adaptive
    .filter((f) => f.mime_type?.startsWith('audio/') && hasDirectUrl(f))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (aud.length) return aud[0].url;

  const formats = streaming_data.formats ?? [];
  const prog = formats
    .filter((f) => hasDirectUrl(f) && f.has_audio !== false)
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (prog.length) return prog[0].url;

  const mux = adaptive
    .filter(
      (f) =>
        hasDirectUrl(f) &&
        f.has_audio &&
        f.has_video &&
        (f.mime_type?.includes('mp4') || f.mime_type?.includes('webm'))
    )
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (mux.length) return mux[0].url;

  return null;
}

async function pickDecipheredAudioUrl(innertube, streaming_data) {
  const decPlayer = innertube?.session?.player;
  if (!decPlayer || !streaming_data?.adaptive_formats?.length) return null;
  const audioFormats = streaming_data.adaptive_formats
    .filter((f) => f.mime_type?.startsWith('audio/'))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  for (const f of audioFormats) {
    try {
      const url = await f.decipher(decPlayer);
      if (typeof url === 'string' && url.startsWith('http')) return url;
    } catch {
      /* try next format */
    }
  }
  return null;
}

async function resolveUrlForClient(innertube, videoId, client) {
  const info = await innertube.getBasicInfo(videoId, { client }).catch(() => null);
  if (!info?.streaming_data) return null;
  const sd = info.streaming_data;
  return pickDirectFromStreamingData(sd) || (await pickDecipheredAudioUrl(innertube, sd));
}

/**
 * Try every client in DOWNLOAD_CLIENTS until innertube.download() succeeds.
 * Returns a Node Readable suitable for discord-player's createStream.
 */
async function tryDownloadStream(innertube, videoId, opts = {}) {
  const { poToken, botName } = opts;
  for (const client of downloadClients()) {
    try {
      const stream = await innertube.download(videoId, {
        type: 'audio',
        quality: 'best',
        client,
        ...(poToken ? { po_token: poToken } : {}),
      });
      if (!stream) continue;
      // youtubei.js returns a WHATWG ReadableStream — discord-player wants a
      // node:stream.Readable. Convert if necessary.
      if (typeof stream.pipe === 'function') return stream;
      if (typeof Readable.fromWeb === 'function') return Readable.fromWeb(stream);
    } catch (err) {
      if (botName) {
        console.warn(
          `[${botName}] innertube.download(${client}) failed:`,
          err?.message || err,
        );
      }
    }
  }
  return null;
}

async function resolveDirectUrl(innertube, videoId) {
  for (const client of innertubeClients()) {
    const url = await resolveUrlForClient(innertube, videoId, client).catch(() => null);
    if (url) return url;
  }
  return null;
}

/**
 * Legacy entry point — returns just a direct URL string (no buffering). Kept
 * for any caller that wants discord-player to do the fetching itself.
 */
async function getYoutubeFfmpegStreamUrl(innertube, videoId, titleForError) {
  const url = await resolveDirectUrl(innertube, videoId);
  if (url) return url;
  const stream = await tryDownloadStream(innertube, videoId);
  if (stream) return stream;
  throw new Error('No direct audio URL found for: ' + (titleForError || videoId));
}

/**
 * Preferred entry point for createStream: returns a Node Readable (pre-buffered
 * WAV) produced by our own resilient FFmpeg. Eliminates the throttle/5xx
 * glitches ("electric" buzz) that affect discord-player's bare-URL path.
 */
async function getYoutubeBufferedStream(innertube, videoId, titleForError) {
  const url = await resolveDirectUrl(innertube, videoId);
  if (url) return streamUrlThroughFfmpeg(url);
  // No direct URL (age-gated / strict cipher) → fall back to youtubei.js's
  // own streamer. discord-player will FFmpeg this Readable normally.
  const stream = await tryDownloadStream(innertube, videoId);
  if (stream) return stream;
  throw new Error('No direct audio URL found for: ' + (titleForError || videoId));
}

/** Skip yt-dlp after hosts with Python < 3.10 (yt-dlp hard-requires 3.10+). */
let ytdlpDisabledReason = null;

function redactCookieInText(text) {
  return String(text || '')
    .replace(/Cookie:[^\n'"]*/gi, 'Cookie:[redacted]')
    .replace(/--add-header[^\n]*/gi, '--add-header Cookie:[redacted]')
    .slice(0, 400);
}

/**
 * Last-resort stream via bundled yt-dlp (youtube-dl-exec). Uses Netscape
 * cookies.txt (YOUTUBE_COOKIE_FILE) or a Cookie header (YOUTUBE_COOKIE).
 * Must never throw/reject unhandled — on Cybrancee, yt-dlp crashes with
 * Python 3.9 and previously killed the whole Node process.
 */
async function tryYtdlpStream(videoId, botName) {
  if (ytdlpDisabledReason) {
    if (botName) {
      console.warn(`[${botName}] yt-dlp skipped: ${ytdlpDisabledReason}`);
    }
    return null;
  }
  if (!loadYoutubeCookie() && !cookieFileExists()) return null;

  let youtubedl;
  try {
    youtubedl = require('youtube-dl-exec');
  } catch {
    ytdlpDisabledReason = 'youtube-dl-exec not installed';
    return null;
  }

  const cookieFile = resolveCookieFilePath();
  const cookieHeader = process.env.YOUTUBE_COOKIE?.trim();
  /** @type {Record<string, unknown>} */
  const opts = {
    format: 'bestaudio',
    output: '-',
    noWarnings: true,
    noProgress: true,
    quiet: true,
  };

  if (cookieFile) {
    opts.cookies = cookieFile;
  } else if (cookieHeader) {
    opts.addHeader = [`Cookie:${cookieHeader}`];
  } else {
    return null;
  }

  try {
    const dl = youtubedl.exec(`https://youtu.be/${videoId}`, opts);
    // CRITICAL: youtube-dl-exec rejects the promise on non-zero exit. Without
    // an immediate catch, that unhandled rejection crashes Node (seen on
    // Cybrancee with Python 3.9 / yt-dlp ImportError).
    const fail = new Promise((resolve) => {
      Promise.resolve(dl).then(
        () => resolve(null),
        (err) => {
          const raw =
            err?.stderr ||
            err?.message ||
            (err && String(err)) ||
            'yt-dlp failed';
          const safe = redactCookieInText(raw);
          if (/unsupported version of Python|Python versions 3\.10/i.test(safe)) {
            ytdlpDisabledReason =
              'host Python is < 3.10 (yt-dlp requires 3.10+); fallback disabled';
          }
          resolve(safe);
        },
      );
    });

    const stream = dl.stdout;
    if (!stream) {
      const errMsg = await fail;
      if (botName && errMsg) console.warn(`[${botName}] yt-dlp fallback failed:`, errMsg);
      return null;
    }

    const firstChunk = await Promise.race([
      new Promise((resolve) => {
        stream.once('data', (chunk) => resolve(chunk));
        stream.once('error', () => resolve(null));
        stream.once('end', () => resolve(null));
      }),
      fail.then((errMsg) => {
        if (errMsg && botName) console.warn(`[${botName}] yt-dlp fallback failed:`, errMsg);
        return null;
      }),
      new Promise((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);

    if (!firstChunk) {
      try {
        if (!dl.killed) dl.kill();
      } catch {
        /* ignore */
      }
      return null;
    }

    const out = new PassThrough();
    out.push(firstChunk);
    stream.pipe(out);
    const kill = () => {
      try {
        if (!dl.killed) dl.kill();
      } catch {
        /* ignore */
      }
    };
    out.on('close', kill);
    out.on('error', kill);
    stream.on('error', (err) => out.destroy(err));
    return out;
  } catch (err) {
    if (botName) {
      console.warn(`[${botName}] yt-dlp fallback failed:`, redactCookieInText(err?.message || err));
    }
    return null;
  }
}

function extractYoutubeVideoId(trackUrl) {
  const s = String(trackUrl || '');
  try {
    const u = new URL(s.includes('://') ? s : `https://${s}`);
    const v = u.searchParams.get('v');
    if (v && v.length >= 11) return v;
    if (u.hostname.replace('www.', '').includes('youtu.be')) {
      const id = u.pathname.replace(/^\//, '').split('/')[0];
      if (id && id.length >= 11) return id;
    }
  } catch {
    /* fall through */
  }
  const tail = s.split('/').pop()?.split('?')[0];
  if (tail && tail.length >= 11) return tail;
  return null;
}

module.exports = {
  getYoutubeFfmpegStreamUrl,
  getYoutubeBufferedStream,
  streamUrlThroughFfmpeg,
  streamLocalFileThroughFfmpeg,
  streamNodeThroughFfmpeg,
  streamNodeToPcmProcess,
  streamPcmThroughWavFfmpeg,
  resolveDirectUrl,
  tryDownloadStream,
  tryYtdlpStream,
  extractYoutubeVideoId,
};
