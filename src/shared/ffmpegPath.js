/**
 * Resolve a usable ffmpeg binary.
 *
 * The whole bot (music + Quran radio) pipes audio through ffmpeg, so if there is
 * no ffmpeg there is NO sound from any source — even though the bots still log in
 * and reply (that's just the Discord API). On some hosts (Bot-Hosting.net etc.)
 * package install scripts are blocked for "security", which means
 * `ffmpeg-static`'s postinstall — the step that DOWNLOADS the ffmpeg binary —
 * never runs, so `require('ffmpeg-static')` points at a file that isn't there.
 *
 * Resolution order:
 *   1. FFMPEG_PATH env var, if it points at a real file (manual override).
 *   2. ffmpeg-static's downloaded binary, if it actually exists on disk.
 *   3. A system `ffmpeg` on PATH (many hosts provide one even when the
 *      ffmpeg-static download was blocked). Combined with opusscript (pure-JS
 *      Opus, no build step) this can restore audio without unblocking scripts.
 *
 * We resolve once and log the outcome so a host operator can instantly see
 * whether ffmpeg is missing instead of chasing silent playback.
 */
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

let resolved = null;
/** @type {{ major: number, minor: number } | null} */
let parsedVersion = null;

function fileExists(p) {
  try {
    return typeof p === 'string' && p.length > 0 && fs.existsSync(p);
  } catch {
    return false;
  }
}

function resolveFfmpegPath() {
  if (resolved) return resolved;

  if (fileExists(process.env.FFMPEG_PATH)) {
    resolved = process.env.FFMPEG_PATH;
    console.log(`[ffmpeg] Using FFMPEG_PATH override: ${resolved}`);
    return resolved;
  }

  let staticPath = null;
  try {
    staticPath = require('ffmpeg-static');
  } catch {
    /* module missing entirely */
  }
  if (fileExists(staticPath)) {
    resolved = staticPath;
    return resolved;
  }

  // ffmpeg-static's binary is not on disk — its download postinstall was almost
  // certainly blocked. Fall back to a system ffmpeg and warn loudly.
  resolved = 'ffmpeg';
  console.warn(
    '[ffmpeg] ⚠️ ffmpeg-static binary not found (its install script was likely ' +
      "blocked by the host). Falling back to a system 'ffmpeg' on PATH. If you " +
      'hear no audio, the host has no ffmpeg: allow npm install scripts so ' +
      'ffmpeg-static can download its binary, or set FFMPEG_PATH to a real ffmpeg.',
  );
  return resolved;
}

function parseFfmpegVersion(text) {
  const m = String(text || '').match(/ffmpeg version (\d+)\.(\d+)/i);
  if (!m) return { major: 0, minor: 0 };
  return { major: Number(m[1]), minor: Number(m[2]) };
}

function getFfmpegVersion() {
  if (parsedVersion) return parsedVersion;
  const ff = resolveFfmpegPath();
  try {
    const r = spawnSync(ff, ['-version'], { encoding: 'utf8', timeout: 10_000 });
    parsedVersion = parseFfmpegVersion(r.stdout || r.stderr || '');
  } catch {
    parsedVersion = { major: 0, minor: 0 };
  }
  return parsedVersion;
}

/**
 * HTTP reconnect flags supported from FFmpeg 4.4+. Cybrancee ships 4.3.x where
 * `-reconnect_on_network_error` / `-reconnect_on_http_error` crash immediately.
 */
function ffmpegSupportsModernReconnect() {
  const { major, minor } = getFfmpegVersion();
  return major > 4 || (major === 4 && minor >= 4);
}

/** Shared reconnect argv for remote HTTP/live inputs (radio + YouTube URLs). */
function ffmpegReconnectArgs({ delayMax = 8 } = {}) {
  const args = [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', String(delayMax),
  ];

  if (ffmpegSupportsModernReconnect()) {
    args.push(
      '-reconnect_on_network_error', '1',
      '-reconnect_on_http_error', '4xx,5xx',
    );
  }

  return args;
}

module.exports = {
  resolveFfmpegPath,
  getFfmpegVersion,
  ffmpegReconnectArgs,
  ffmpegSupportsModernReconnect,
};
