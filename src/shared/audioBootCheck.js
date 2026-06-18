/**
 * Run once at startup. Logs whether the audio chain (FFmpeg, Opus, voice crypto)
 * is healthy so a host operator can see why playback is silent without guessing.
 */
const { spawnSync } = require('node:child_process');
const { generateDependencyReport } = require('@discordjs/voice');
const { resolveFfmpegPath } = require('./ffmpegPath');
const { isNativeYoutubeStream } = require('./audioNodeOptions');
const { loadYoutubeCookie, getYoutubeCookieSource, cookieFileExists } = require('./youtubeCookie');

function runAudioBootCheck() {
  console.log('\n===== Audio boot check =====');
  console.log(`Node ${process.version} | ${process.platform} ${process.arch}`);
  console.log(
    `YouTube mode: ${isNativeYoutubeStream() ? 'NATIVE (PoToken/SABR — required on datacenter hosts)' : 'resilient FFmpeg (local/residential)'}`,
  );
  if (process.platform === 'linux' && !isNativeYoutubeStream()) {
    console.warn(
      '[audio] ⚠️ Running on Linux without USE_NATIVE_STREAM=1. YouTube direct URLs ' +
        'are usually blocked on hosting IPs — set USE_NATIVE_STREAM=1 in your host env vars.',
    );
  }
  if (!loadYoutubeCookie() && !cookieFileExists()) {
    console.warn('[audio] ⚠️ YOUTUBE_COOKIE not set — YouTube may reject streams from this IP.');
  } else if (loadYoutubeCookie()) {
    console.log(`[audio] YouTube cookie present (${getYoutubeCookieSource()})`);
  } else {
    console.log('[audio] YouTube cookies.txt present (yt-dlp only — set YOUTUBE_COOKIE for InnerTube)');
  }

  const ff = resolveFfmpegPath();
  try {
    const r = spawnSync(ff, ['-version'], { encoding: 'utf8', timeout: 10_000 });
    if (r.status === 0 && /ffmpeg version/i.test(r.stdout || '')) {
      console.log(`✅ FFmpeg: ${(r.stdout.split('\n')[0] || '').trim()}`);
    } else {
      console.error(
        `❌ FFmpeg cannot run ("${ff}", status=${r.status}). ` +
          'No source can play — allow npm install scripts or set FFMPEG_PATH.',
      );
    }
  } catch (err) {
    console.error(`❌ FFmpeg spawn failed ("${ff}"): ${err.message}`);
  }

  const report = generateDependencyReport();
  const lineOk = (re) =>
    report.split('\n').some((l) => re.test(l) && !/not found/i.test(l));
  const hasOpus = lineOk(/@discordjs\/opus:|opusscript:|mediaplex:/);
  const hasCrypto = lineOk(/sodium-native:|@noble\/ciphers:|libsodium-wrappers:/);
  console.log(report);

  if (!hasOpus) {
    console.error('❌ No Opus encoder — voice cannot encode audio.');
  }
  if (!hasCrypto) {
    console.error(
      '❌ No voice encryption library — Discord voice will be SILENT. ' +
        'Ensure sodium-native@4.x installs (see package.json).',
    );
  }
  console.log('===== End audio boot check =====\n');
}

module.exports = { runAudioBootCheck };
