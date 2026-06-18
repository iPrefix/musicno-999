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

let resolved = null;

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

module.exports = { resolveFfmpegPath };
