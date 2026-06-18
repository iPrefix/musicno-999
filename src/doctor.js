/**
 * Host health check. Run this ON the host to see exactly which piece of the
 * audio chain is broken, instead of guessing. It checks the four things that
 * cause "bot joins and replies but plays no sound":
 *   1. ffmpeg  — every source pipes through it; missing ffmpeg = total silence
 *   2. opus    — voice cannot send audio without an Opus encoder
 *   3. crypto  — Discord voice packets must be encrypted; no lib = silence
 *   4. YouTube — can this server's IP actually get a playable URL
 *
 * How to run on Bot-Hosting.net:
 *   Startup tab → set the JS file / BOT_JS_FILE to  src/doctor.js  → Restart →
 *   copy the report → set it back to  src/start.js.
 */
require('dotenv').config();
const { spawnSync } = require('node:child_process');
const { generateDependencyReport } = require('@discordjs/voice');
const { resolveFfmpegPath } = require('./shared/ffmpegPath');
const { isNativeYoutubeStream } = require('./shared/audioNodeOptions');

function line(ok, label, detail) {
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`);
}

(async () => {
  console.log('\n===== SH MUSIC DOCTOR =====');
  console.log(`Node ${process.version} | ${process.platform} ${process.arch}\n`);

  // 1) FFmpeg — must be runnable, or NOTHING plays (music or Quran).
  const ff = resolveFfmpegPath();
  try {
    const r = spawnSync(ff, ['-version'], { encoding: 'utf8' });
    if (r.status === 0 && /ffmpeg version/i.test(r.stdout || '')) {
      line(true, 'FFmpeg', `${(r.stdout.split('\n')[0] || '').trim()}  [${ff}]`);
    } else {
      line(false, 'FFmpeg', `cannot run "${ff}" (status=${r.status}, err=${r.error?.message || 'n/a'}). This alone = NO audio from any source.`);
    }
  } catch (e) {
    line(false, 'FFmpeg', `spawn failed for "${ff}": ${e.message}`);
  }

  // 2) Opus + encryption — use discord-voip's own dependency report.
  const report = generateDependencyReport();
  console.log(report);
  const lineOk = (re) =>
    report.split('\n').some((l) => re.test(l) && !/not found/i.test(l));
  const opusOk = lineOk(/@discordjs\/opus:|opusscript:|mediaplex:/);
  const encOk = lineOk(/sodium-native:|@noble\/ciphers:|libsodium-wrappers:/);
  line(opusOk, 'Opus encoder', opusOk ? 'available' : 'NO encoder → voice cannot encode → silence');
  line(
    encOk,
    'Voice encryption',
    encOk ? 'available' : 'NO crypto lib → Discord voice cannot encrypt → silence',
  );
  line(
    isNativeYoutubeStream(),
    'USE_NATIVE_STREAM',
    isNativeYoutubeStream()
      ? 'enabled (PoToken/SABR — required on datacenter hosts)'
      : 'not set (resilient FFmpeg — OK at home, usually broken on VPS hosts)',
  );

  // 3) YouTube — can this IP get a playable URL?
  try {
    const { Innertube } = require('youtubei.js');
    const { resolveDirectUrl, tryDownloadStream } = require('./shared/youtubeCreateStreamUrl');
    const cookie = process.env.YOUTUBE_COOKIE && process.env.YOUTUBE_COOKIE.trim();
    line(Boolean(cookie), 'YouTube cookie', cookie ? 'present in .env' : 'NOT set');
    const yt = await Innertube.create(cookie ? { cookie } : {});
    const vid = 'dQw4w9WgXcQ';
    const url = await resolveDirectUrl(yt, vid).catch((e) => { console.log('   resolve error:', e.message); return null; });
    line(
      Boolean(url),
      'YouTube direct URL',
      url ? 'resolved — this IP CAN stream YouTube directly' : 'FAILED — YouTube is blocking this server IP (needs PoToken/proxy)',
    );
    const dl = await tryDownloadStream(yt, vid).catch(() => null);
    line(Boolean(dl), 'YouTube download fallback', dl ? 'works' : 'FAILED');
    if (dl && typeof dl.destroy === 'function') dl.destroy();
  } catch (e) {
    line(false, 'YouTube test', (e.message || '').split('\n')[0]);
  }

  console.log('\nReading the result:');
  console.log('  • FFmpeg/Opus/Crypto ❌  → that is why BOTH music and Quran are silent.');
  console.log('  • Only YouTube ❌ (rest ✅) → Quran works; only YouTube is IP-blocked (proxy/PoToken).');
  console.log('===== END DOCTOR =====\n');
  process.exit(0);
})().catch((e) => {
  console.error('doctor crashed:', e);
  process.exit(1);
});
