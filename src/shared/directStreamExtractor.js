const { spawn } = require('child_process');
const { Transform } = require('stream');
const { resolveFfmpegPath } = require('./ffmpegPath');
const ffmpegPath = resolveFfmpegPath();
const { BaseExtractor, Track, StreamType, QueryType } = require('discord-player');

/**
 * Plays a trusted direct audio URL (a live radio stream or a surah MP3) by
 * running FFmpeg ourselves and handing discord-player finished 48kHz s16le
 * stereo PCM. Requires the Player to be created with `{ skipFFmpeg: true }`.
 *
 * Why a custom path instead of letting discord-player FFmpeg the URL?
 *   - discord-player's default invocation is tuned for short YouTube tracks,
 *     not ICY radio streams: it allows the server to interleave metadata bytes
 *     into the audio (Icy-MetaData), has tight read timeouts, and no
 *     corrupt-packet tolerance. That combination is what produced the "buzzy"
 *     / "electric" noise on Quran radio.
 *
 * Never auto-selects (`validate => false`); only used via
 * `searchEngine: 'ext:com.shquran.directstream'`.
 */

const PCM_BYTES_PER_SECOND = 48000 /* Hz */ * 2 /* ch */ * 2 /* s16 */;
// 4s cushion for live radio: it's held in the readable buffer and drained at
// playback rate, so it acts as a sustained jitter buffer — a network stall up
// to ~4s no longer starves the Opus encoder (which is what the intermittent
// "buzz" was). Costs ~4s of startup latency on a station, which is fine for
// radio. Static surah files stream from a stable CDN so need almost none.
const LIVE_PREBUFFER_SECONDS = 4;
const FILE_PREBUFFER_SECONDS = 0.5;
// If a station sends no audio at all within this window, treat it as down and
// stop retrying (prevents endless 500-reconnect console spam on dead mirrors).
const NO_DATA_TIMEOUT_MS = 10000;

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
 * Build the FFmpeg argv. For live streams we:
 *   - reconnect aggressively on TCP/TLS blips, EOF, AND HTTP errors (the
 *     mp3quran mirrors return a transient 500/502 every few hours, which
 *     previously killed FFmpeg dead → no audio. `-reconnect_on_http_error
 *     4xx,5xx` makes it sleep and retry the same URL instead.)
 *   - tell the server "do NOT interleave ICY metadata in the audio" (the most
 *     common cause of buzz on Shoutcast/Icecast Quran feeds)
 *   - discard corrupt packets instead of failing the whole stream
 *   - cap read stalls at 15s so a half-dead mirror gets killed instead of
 *     trickling glitched bytes forever.
 */
function buildFfmpegArgs(url, isLive) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'warning',
    // HTTP input behavior — survive transient server hiccups instead of dying.
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_on_network_error', '1',
    '-reconnect_on_http_error', '4xx,5xx',
    '-reconnect_delay_max', '8',
    '-rw_timeout', '15000000', // 15s — kills hung mirrors
    '-fflags', '+discardcorrupt',
    '-err_detect', 'ignore_err',
  ];

  if (isLive) {
    // Disable ICY metadata interleaving + identify as a normal browser. Some
    // mirrors otherwise inject text frames into the audio every N bytes.
    args.push('-headers', 'Icy-MetaData: 0\r\nUser-Agent: Mozilla/5.0\r\n');
    args.push('-reconnect_at_eof', '1');
  } else {
    args.push('-headers', 'User-Agent: Mozilla/5.0\r\n');
  }

  args.push(
    '-i', url,
    '-vn',
    '-ar', '48000',
    '-ac', '2',
    '-f', 's16le',
    'pipe:1'
  );
  return args;
}

/**
 * mp3quran's radio mirrors `backup.qurango.net` and `Qurango.net` serve the
 * same content for the same path. When one returns a 4xx/5xx (it happens),
 * the other usually still works. Build the list of candidate hostnames to try.
 */
function qurangoHostCandidates(url) {
  const out = [url];
  try {
    const u = new URL(url);
    if (/^backup\.qurango\.net$/i.test(u.hostname)) {
      const alt = new URL(url); alt.hostname = 'Qurango.net'; out.push(alt.toString());
    } else if (/^qurango\.net$/i.test(u.hostname)) {
      const alt = new URL(url); alt.hostname = 'backup.qurango.net'; out.push(alt.toString());
    }
  } catch { /* ignore malformed URLs */ }
  return out;
}

/**
 * Probe each candidate URL and return the first one that responds 2xx.
 * Times out fast (3.5s) per candidate so /radio doesn't feel laggy.
 * If everything fails, falls back to the original URL (let FFmpeg surface
 * the real error to the operator).
 */
async function resolvePlayableUrl(originalUrl) {
  const candidates = qurangoHostCandidates(originalUrl);
  if (candidates.length === 1) return originalUrl; // not a qurango stream — don't bother probing
  for (const candidate of candidates) {
    let ac;
    try {
      ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3500);
      const res = await fetch(candidate, {
        method: 'GET',
        headers: { 'Icy-MetaData': '0', 'User-Agent': 'Mozilla/5.0' },
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        try { res.body?.cancel?.(); } catch { /* ignore */ }
        if (candidate !== originalUrl) {
          console.warn(`[directStream] primary host failed, using ${new URL(candidate).hostname}`);
        }
        return candidate;
      }
      try { res.body?.cancel?.(); } catch { /* ignore */ }
    } catch { /* probe failed, try next */ }
  }
  return originalUrl;
}

class DirectStreamExtractor extends BaseExtractor {
  static identifier = 'com.shquran.directstream';

  /**
   * Search-time entry (when `searchEngine: 'ext:com.shquran.directstream'` is
   * set on `player.play()`) bypasses `validate()` and goes straight to
   * `handle()`, so we never auto-claim user queries.
   *
   * Stream-time, discord-player iterates registered extractors and only calls
   * `stream(track)` on one whose `validate(track.url, queryType)` returns true.
   * Our tracks have `source: 'arbitrary'`, so accept ARBITRARY here — otherwise
   * the queue throws "Could not extract stream for this track" even though our
   * own `handle()` produced the track.
   */
  async validate(_query, type) {
    return type === QueryType.ARBITRARY;
  }

  /**
   * Detect live vs static-file from the URL. discord-player's `play()` builds
   * its own context (`{ type, requestedBy, requestOptions, protocol }`) and
   * hands it to `handle()`, so we can't smuggle a `live` flag through it.
   * Static surah files always end in `.mp3`; everything else (Shoutcast,
   * Icecast, qurango streams) is treated as live.
   */
  async handle(query, context) {
    const isLive = !/\.mp3(?:\?|$)/i.test(String(query));
    const track = new Track(this.context.player, {
      title: isLive ? 'Quran Radio' : 'Quran Surah',
      author: 'Quran',
      url: query,
      duration: '0:00',
      thumbnail: '',
      source: 'arbitrary',
      engine: query,
      live: isLive,
      requestedBy: context?.requestedBy ?? null,
      raw: { url: query, live: isLive },
    });
    track.extractor = this;
    return this.createResponse(null, [track]);
  }

  async stream(track) {
    const isLive = track?.raw?.live !== false;
    const prebufferBytes = Math.floor(
      PCM_BYTES_PER_SECOND * (isLive ? LIVE_PREBUFFER_SECONDS : FILE_PREBUFFER_SECONDS)
    );

    // For live qurango streams, probe once and swap to the alternate host if
    // the API-provided URL is currently 5xx. Static .mp3 surah files come from
    // a stable CDN, so we skip the probe to keep /surah snappy.
    const playUrl = isLive ? await resolvePlayableUrl(track.url) : track.url;

    const args = buildFfmpegArgs(playUrl, isLive);
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const kill = () => {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    };

    // No-data watchdog: a persistently-dead station (e.g. server returns 500
    // for every request) would otherwise make FFmpeg's reconnect-on-http-error
    // retry forever, spamming the console and never producing audio. If no
    // bytes arrive within NO_DATA_TIMEOUT_MS, give up. Once audio is flowing we
    // clear the watchdog so transient mid-stream blips still get the benefit of
    // reconnection.
    let gotData = false;
    const watchdog = setTimeout(() => {
      if (!gotData) {
        console.warn(`[directStream] no audio within ${NO_DATA_TIMEOUT_MS / 1000}s, giving up: ${playUrl}`);
        kill();
      }
    }, NO_DATA_TIMEOUT_MS);
    watchdog.unref?.();
    proc.stdout.once('data', () => {
      gotData = true;
      clearTimeout(watchdog);
    });

    // Surface FFmpeg diagnostics (capped) so a dead mirror is diagnosable
    // without drowning the console.
    let stderrLinesLogged = 0;
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      if (stderrLinesLogged >= 3) return;
      for (const raw of String(chunk).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        console.warn('[directStream]', line);
        if (++stderrLinesLogged >= 3) break;
      }
    });
    proc.on('error', (err) => {
      console.warn('[directStream] ffmpeg spawn error:', err.message);
    });

    const pcm = proc.stdout.pipe(new Prebuffer(prebufferBytes));

    pcm.once('close', () => { clearTimeout(watchdog); kill(); });
    pcm.once('error', () => { clearTimeout(watchdog); kill(); });
    proc.once('close', (code) => {
      clearTimeout(watchdog);
      if (code && code !== 0 && code !== null) {
        console.warn(`[directStream] ffmpeg exited code=${code} url=${playUrl}`);
      }
      pcm.destroy();
    });

    return { $fmt: StreamType.Raw, stream: pcm };
  }
}

module.exports = { DirectStreamExtractor };
