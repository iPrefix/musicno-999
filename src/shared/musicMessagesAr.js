/** User-facing music bot replies (English). */

function userMention(user) {
  if (user == null || user === '') return 'Unknown';
  if (typeof user === 'string') {
    const s = user.trim();
    if (s.startsWith('<@') && s.endsWith('>')) return s;
    if (/^\d+$/.test(s)) return `<@${s}>`;
    return s || 'Unknown';
  }
  const id = user.id;
  return id ? `<@${id}>` : 'Unknown';
}

/** Second line `by @user` only when someone explicitly requested (omit for autoplay picks). */
function optionalByLine(requester) {
  if (requester == null || requester === '') return '';
  return `\nby ${userMention(requester)}`;
}

const { QueueRepeatMode } = require('discord-player');

/**
 * Requester to show in replies. Autoplay picks must not ping; keep ping for user `p` while
 * something is already playing (`pendingUserTaggedPlay` on queue metadata).
 * @param {{ clearPending?: boolean }} opts
 */
function replyRequesterForTrack(queue, track, opts = {}) {
  let who = track.requestedBy ?? null;
  const meta = queue?.metadata;
  if (meta?.pendingUserTaggedPlay) {
    who = track.requestedBy ?? null;
    if (opts.clearPending) meta.pendingUserTaggedPlay = false;
  } else if (queue.repeatMode === QueueRepeatMode.AUTOPLAY) {
    who = null;
  }
  return who;
}

function textish(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object') {
    if (typeof v.name === 'string' && v.name.trim()) return v.name.trim();
    if (typeof v.simple_text === 'string') return v.simple_text.trim();
    if (Array.isArray(v.runs)) {
      return v.runs.map((r) => (r && r.text) || '').join('').trim();
    }
    if (typeof v.toString === 'function') {
      const s = String(v.toString()).trim();
      if (s && s !== '[object Object]') return s;
    }
  }
  return String(v).trim();
}

const GENERIC_TITLES = new Set([
  'youtube',
  'youtube music',
  'soundcloud',
  'spotify',
  'unknown',
  'audio',
  'video',
  'by',
]);

function isGenericTitle(s) {
  const t = textish(s).toLowerCase();
  return !t || t.length < 2 || GENERIC_TITLES.has(t);
}

/** Best-effort title for replies (autoplay sometimes leaves generic "YouTube"). */
function trackDisplayName(track, queryFallback) {
  if (!track) {
    const q = textish(queryFallback);
    return q && q.length >= 2 ? q : 'Unknown track';
  }
  const raw = track.raw;
  const fromRaw =
    raw &&
    (textish(raw.title) ||
      textish(raw?.video_details?.title) ||
      textish(raw?.basic_info?.title));
  if (fromRaw && !isGenericTitle(fromRaw)) return fromRaw;

  const ct = textish(track.cleanTitle);
  if (ct && !isGenericTitle(ct)) return ct;

  const title = textish(track.title);
  if (title && !isGenericTitle(title)) return title;

  const q = textish(queryFallback);
  if (q && q.length >= 2) return q;

  const desc = textish(track.description);
  if (desc) {
    const first = desc.split(/\r?\n/)[0].trim();
    if (first && !isGenericTitle(first) && first.length < 280) return first;
  }

  const author = textish(track.author);
  if (author && !isGenericTitle(author)) return author;

  try {
    const u = new URL(track.url);
    const v = u.searchParams.get('v');
    if (v && v.length >= 6) return `YouTube (${v})`;
  } catch {
    /* ignore */
  }

  return title || 'Unknown track';
}

function nowPlaying(track, requestedBy, queue) {
  const queryFallback = queue?.metadata?.lastPlayQuery;
  const label = queryFallback?.trim() || trackDisplayName(track, queryFallback);
  return `Play; ${label}${optionalByLine(requestedBy)}`;
}

/** User queued another track while something is already playing (`p` / slash). */
function queuedWhilePlayingAck(titleOrQuery, requestedBy) {
  const q = (titleOrQuery && String(titleOrQuery).trim()) || 'song';
  return `**Queued**: ${q} has been Queued.${optionalByLine(requestedBy)}`;
}

/** Resolved title from player (e.g. audioTrackAdd) — same wording as prefix queue ack. */
function addedToQueue(titleOrTrack, requestedBy) {
  const label =
    titleOrTrack && typeof titleOrTrack === 'object' && typeof titleOrTrack.url === 'string'
      ? trackDisplayName(titleOrTrack)
      : (titleOrTrack && String(titleOrTrack).trim()) || 'song';
  return queuedWhilePlayingAck(label, requestedBy);
}

function loopLabel(modeKey) {
  switch (modeKey) {
    case 'off':
      return 'Off';
    case 'track':
      return 'Current track';
    case 'queue':
      return 'Queue';
    case 'autoplay':
      return 'Autoplay';
    default:
      return String(modeKey);
  }
}

/** `l` / `loop` / slash — by user only when mode is autoplay */
function loopPrefixChangeReply(modeKey, requester) {
  const label = loopLabel(modeKey);
  if (modeKey === 'autoplay') {
    return `Autoplay: Autoplay has been turned on.${optionalByLine(requester)}`;
  }
  return `Repeat: **${label}**`;
}

/** Standalone `off` / `track` / `queue` / `autoplay` — by user only for autoplay */
function standaloneRepeatReply(modeKey, requester) {
  if (modeKey === 'autoplay') {
    return `Autoplay: Autoplay has been turned on.${optionalByLine(requester)}`;
  }
  return `Repeat: **${loopLabel(modeKey)}**`;
}

function loopInvalidUsage() {
  return (
    'Usage: `l` / `loop` then mode, or alone: `off` — `track` — `queue` — `autoplay`.\n' +
    'Modes: **off** (off) · **track** (repeat current) · **queue** (repeat queue) · **autoplay** (similar songs)'
  );
}

function queueListMessage(currentTitle, listBlock) {
  const body = listBlock.trim() ? `${listBlock}\n` : 'No other tracks in the queue after the current one.\n';
  return `Now playing: **${currentTitle}**\n\nQueue:\n\n${body}`;
}

function skipDone(titleOrTrack, requester) {
  const t =
    titleOrTrack && typeof titleOrTrack === 'object' && typeof titleOrTrack.url === 'string'
      ? trackDisplayName(titleOrTrack)
      : (titleOrTrack && String(titleOrTrack).trim()) || 'Unknown track';
  return `Skipped: **${t}**${optionalByLine(requester)}`;
}

/** One line when there's no playback / nothing queued / nothing to skip to. */
const emptyQueuePlayHint =
  'Nothing in queue add song to queue by **p song**';

module.exports = {
  userMention,
  replyRequesterForTrack,
  trackDisplayName,
  nowPlaying,
  addedToQueue,
  queuedWhilePlayingAck,
  loopPrefixChangeReply,
  standaloneRepeatReply,
  loopInvalidUsage,
  queueListMessage,
  skipDone,

  playNeedQuery: () => 'Send a song name or link.',
  needVoice: () => 'Join a voice channel first.',
  needPerms: () => 'I need **Connect** and **Speak** in your voice channel.',
  playFailed: () => 'Could not play that track.',
  playSlashError: (m) => `Could not play: ${m}`,

  botsBusy: () => 'All music bots are busy. Try again in a moment.',
  playerNotFound: () => 'No music player available for that bot.',

  nothingPlaying: () => emptyQueuePlayHint,
  nothingInQueue: () => emptyQueuePlayHint,

  skipNothingQueued: () => emptyQueuePlayHint,

  seekUnsupported: () =>
    'Seek / forward is not supported here (including many YouTube links and live streams).',

  stopped: () => 'Stopped and cleared the queue.',
  paused: (requester) => `Song paused:${optionalByLine(requester)}`,
  alreadyPaused: () => 'Already paused.',
  resumed: (requester) => `Song resumed:${optionalByLine(requester)}`,
  alreadyPlaying: () => 'Already playing.',

  npLine: (title, duration) => `Now playing: **${title}** — ${duration}`,

  volumeCurrent: (n) => `Volume: **${n}%**`,
  volumeInvalid: () => 'Volume must be between 0 and 100.',
  volumeSet: (from, to) => `Volume set from **${from}%** to **${to}%**.`,

  disconnected: () => 'Left the voice channel.',
  botNotInVoice: () => 'Not in a voice channel.',

  playerError: (m) => `Player error: ${m}`,
  queueError: (m) => `Queue error: ${m}`,

  autoplayCapReached: () =>
    '**Autoplay**: stopped to use it again play a song and use automod',

  helpIntro: () => 'Commands and help:',

  owNotOwner: () => 'Owner only.',
  owNeedTarget: () => 'Mention a user or paste their ID.',
  owAdded: (id) => `Added <@${id}> as owner.`,
  owRemoved: (id) => `Removed <@${id}> from owners.`,
  owCannotRemoveMain: () => 'Cannot remove the main owner.',
  owUsage: () => 'Use: `+ow add @user` / `+ow remove @user`',
};
