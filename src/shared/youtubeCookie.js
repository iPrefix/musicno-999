/**
 * YouTube auth for InnerTube (header cookie string) and optional cookies.txt
 * for yt-dlp. Datacenter hosts need at least one for YouTube to return streams.
 */
const fs = require('node:fs');
const path = require('node:path');

function resolveCookieFilePath() {
  const raw = process.env.YOUTUBE_COOKIE_FILE?.trim();
  if (!raw) return null;
  return path.isAbsolute(raw) ? raw : path.join(process.cwd(), raw);
}

/** Header cookie string for InnerTube / discord-player-youtubei (YOUTUBE_COOKIE env). */
function loadYoutubeCookie() {
  return process.env.YOUTUBE_COOKIE?.trim() || null;
}

function getYoutubeCookieSource() {
  if (loadYoutubeCookie()) return 'env';
  if (resolveCookieFilePath()) return 'file';
  return null;
}

function hasYoutubeAuth() {
  return Boolean(loadYoutubeCookie() || resolveCookieFilePath());
}

function cookieLooksTruncated(cookie) {
  if (!cookie) return true;
  if (cookie.length < 400) return true;
  return !cookie.includes('SID=') && !cookie.includes('__Secure-3PSID=');
}

function cookieFileExists() {
  const filePath = resolveCookieFilePath();
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

module.exports = {
  loadYoutubeCookie,
  getYoutubeCookieSource,
  resolveCookieFilePath,
  cookieLooksTruncated,
  hasYoutubeAuth,
  cookieFileExists,
};
