/**
 * Optional residential/datacenter HTTP(S) proxy for YouTube (InnerTube + SABR + media).
 *
 * Cybrancee (and most VPS IPs) are hard-capped by YouTube (~60s SABR / ~900KB Adaptive).
 * Code workarounds cannot fully bypass that. A residential proxy can.
 *
 * Set one of: YOUTUBE_PROXY, HTTPS_PROXY, HTTP_PROXY
 * Example: YOUTUBE_PROXY=http://user:pass@host:port
 */
const { createProxy } = require('discord-player-youtubei');

let cachedAgent = undefined; // undefined = not resolved yet; null = none

function getYoutubeProxyUri() {
  const uri =
    process.env.YOUTUBE_PROXY?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    '';
  return uri || null;
}

function hasYoutubeProxy() {
  return Boolean(getYoutubeProxyUri());
}

/**
 * @returns {import('undici').ProxyAgent|null}
 */
function getYoutubeProxyAgent() {
  if (cachedAgent !== undefined) return cachedAgent;
  const uri = getYoutubeProxyUri();
  if (!uri) {
    cachedAgent = null;
    return null;
  }
  try {
    cachedAgent = createProxy({ uri });
    // Redact credentials in logs
    const safe = uri.replace(/\/\/([^/@]+)@/, '//***@');
    console.log(`[youtube] Proxy enabled: ${safe}`);
    return cachedAgent;
  } catch (err) {
    console.warn('[youtube] Failed to create proxy agent:', err?.message || err);
    cachedAgent = null;
    return null;
  }
}

module.exports = {
  getYoutubeProxyUri,
  hasYoutubeProxy,
  getYoutubeProxyAgent,
};
