require('dotenv').config();
const { runAudioBootCheck } = require('./shared/audioBootCheck');
const { probeYoutubeCookie } = require('./shared/youtubeCookieProbe');
const createMusicBot = require('./createMusicBot');
const createControlBot = require('./createControlBot');
const createRadioBot = require('./createRadioBot');
const musicHandler = require('./shared/musicHandler');
const fleetRegistry = require('./shared/fleetRegistry');

// googlevideo SABR can reject a floating background promise mid-song. Without
// this guard, Node exits and Cybrancee marks the server offline.
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason || '');
  if (
    /No media parts|No valid parts|SabrStream|ustreamer|PoToken|stream protection|APF:Failed/i.test(
      msg,
    )
  ) {
    console.warn('[process] Swallowed SABR unhandledRejection (track ended):', msg.slice(0, 200));
    return;
  }
  console.error('[process] unhandledRejection:', reason);
});

// Pass fleet registry into music handler for smart routing
musicHandler.setFleetRegistry(fleetRegistry);

// Diagnostic isolation:
//   SOLO=1            → run only SH-1 (no control bot, no Quran bot, no other
//                       music bots) to test whether audio artifacts are caused
//                       by event-loop contention from running everything in one
//                       process.
//   ONLY_BOTS=SH-1,SH-2 → run only the listed music bots.
const SOLO = process.env.SOLO === '1' || process.env.SOLO === 'true';
const onlyBots = (process.env.ONLY_BOTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

(async () => {
  runAudioBootCheck();
  await probeYoutubeCookie();

  // Start SH CONTROL (skipped in SOLO mode)
  if (!SOLO && process.env.BOT_TOKEN_CONTROL) {
    await createControlBot(process.env.BOT_TOKEN_CONTROL);
  }

  // Start all music bots (BOT_TOKEN_1, BOT_TOKEN_2, ...)
  let musicTokens = [
    { token: process.env.BOT_TOKEN_1, name: 'SH-1' },
    { token: process.env.BOT_TOKEN_2, name: 'SH-2' },
    { token: process.env.BOT_TOKEN_3, name: 'SH-3' },
    { token: process.env.BOT_TOKEN_4, name: 'SH-4' },
    { token: process.env.BOT_TOKEN_5, name: 'SH-5' },
  ];

  if (SOLO) {
    musicTokens = musicTokens.slice(0, 1);
    console.log('[start] SOLO mode: launching only SH-1');
  } else if (onlyBots.length) {
    musicTokens = musicTokens.filter((b) => onlyBots.includes(b.name));
    console.log(`[start] ONLY_BOTS: ${onlyBots.join(', ')}`);
  }

  for (const { token, name } of musicTokens) {
    if (token) {
      await createMusicBot(token, name);
    }
  }

  // Start the private, owner-only Quran radio bot (separate app, not in the fleet)
  if (!SOLO && process.env.BOT_TOKEN_RADIO) {
    await createRadioBot(process.env.BOT_TOKEN_RADIO, 'QURAN');
  }

  console.log('\n✅ All bots are online and ready!\n');
})().catch(err => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
