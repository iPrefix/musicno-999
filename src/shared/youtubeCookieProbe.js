/**
 * Verify at startup that YOUTUBE_COOKIE actually unlocks streaming on this host.
 */
const { loadYoutubeCookie, getYoutubeCookieSource, cookieLooksTruncated, resolveCookieFilePath, cookieFileExists } = require('./youtubeCookie');

const PROBE_VIDEO_ID = 'AVpCPDOCrSA';

async function probeYoutubeCookie() {
  const cookie = loadYoutubeCookie();
  const filePath = resolveCookieFilePath();

  if (!cookie && !filePath) {
    console.error(
      '[youtube] ❌ No YOUTUBE_COOKIE — datacenter hosts need a logged-in browser cookie.',
    );
    return false;
  }

  if (filePath && cookieFileExists()) {
    console.log(`[youtube] cookies.txt present (${filePath}) — used by yt-dlp fallback`);
  }

  if (!cookie) {
    console.warn(
      '[youtube] ⚠️ YOUTUBE_COOKIE header string not set — InnerTube/SABR need it. ' +
        'Export cookie header from your browser and set YOUTUBE_COOKIE="..." in .env.',
    );
    return false;
  }

  const source = getYoutubeCookieSource();
  console.log(`[youtube] Cookie loaded (${cookie.length} chars, source: ${source})`);

  if (cookieLooksTruncated(cookie)) {
    console.warn(
      '[youtube] ⚠️ Cookie looks truncated or incomplete. Wrap YOUTUBE_COOKIE in double quotes in .env, ' +
        'or upload a Netscape cookies.txt and set YOUTUBE_COOKIE_FILE=cookies.txt',
    );
  }

  const { Innertube } = require('youtubei.js');
  const { createYoutubeFetch } = require('discord-player-youtubei');
  const { getYoutubeProxyAgent, hasYoutubeProxy } = require('./youtubeProxy');
  const proxy = getYoutubeProxyAgent();
  const yt = await Innertube.create({
    cookie,
    retrieve_player: true,
    ...(proxy ? { fetch: createYoutubeFetch({ proxy }) } : {}),
  });
  if (!hasYoutubeProxy()) {
    console.warn(
      '[youtube] ⚠️ YOUTUBE_PROXY is not set. On Cybrancee, songs typically cut at ~60s ' +
        'even with a valid cookie. Add a residential proxy for full playback.',
    );
  }

  let info = null;
  let clientUsed = null;
  for (const client of ['WEB', 'ANDROID_VR', 'MWEB', 'ANDROID']) {
    info = await yt.getBasicInfo(PROBE_VIDEO_ID, { client }).catch(() => null);
    if (info?.streaming_data?.adaptive_formats?.length) {
      clientUsed = client;
      break;
    }
  }

  const status = info?.playability_status?.status ?? 'unknown';
  const hasStream = Boolean(info?.streaming_data?.adaptive_formats?.length);
  console.log(
    `[youtube] Cookie probe (${PROBE_VIDEO_ID}): playability=${status}, streaming_data=${hasStream}` +
      (clientUsed ? `, client=${clientUsed}` : ''),
  );

  if (status === 'LOGIN_REQUIRED' || !hasStream) {
    console.error(
      '[youtube] ❌ Cookie is NOT working on this host — YouTube returned login-required / no streams.\n' +
        '   1. In Chrome/Edge, log into YouTube and export a FRESH cookie (Get cookies.txt LOCALLY extension).\n' +
        '   2. Upload to Cybrancee as cookies.txt OR paste the header string into .env:\n' +
        '      YOUTUBE_COOKIE="paste entire cookie here"\n' +
        '   3. Restart the server.\n' +
        '   If it still fails after a fresh cookie, this datacenter IP may be fully blocked by YouTube.',
    );
    return false;
  }

  console.log('[youtube] ✅ Cookie probe passed — streaming_data available on this host');
  return true;
}

module.exports = { probeYoutubeCookie };
