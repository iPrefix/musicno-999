const { QueueRepeatMode } = require('discord-player');

/** Max number of similar tracks autoplay may queue in one chain (reset when autoplay is turned on again). */
const AUTOPLAY_BUDGET_MAX = 3;

/**
 * Set repeat mode and refresh autoplay budget when switching to autoplay.
 * @param {import('discord-player').GuildQueue} queue
 * @param {'off'|'track'|'queue'|'autoplay'} modeKey
 */
function applyRepeatModeFromKey(queue, modeKey) {
  if (!queue.metadata) queue.metadata = {};
  queue.setRepeatMode(REPEAT_FROM_KEY[modeKey]);
  if (modeKey === 'autoplay') {
    queue.metadata.autoplayBudgetRemaining = AUTOPLAY_BUDGET_MAX;
  } else {
    delete queue.metadata.autoplayBudgetRemaining;
  }
}

/** Arabic labels for success messages (+ help). */
const LABEL_AR = {
  off: 'بدون تكرار',
  track: 'تكرار الأغنية الحالية',
  queue: 'تكرار قائمة التشغيل كاملة',
  autoplay: 'تشغيل أغاني مشابهة تلقائيًا',
};

const REPEAT_FROM_KEY = {
  off: QueueRepeatMode.OFF,
  track: QueueRepeatMode.TRACK,
  queue: QueueRepeatMode.QUEUE,
  autoplay: QueueRepeatMode.AUTOPLAY,
};

function norm(s) {
  return String(s)
    .trim()
    .replace(/\s+/g, ' ')
    .normalize('NFKC')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase();
}

// Full phrases (normalized) — longest / most specific first where needed
const PHRASES = [
  ['تشغيل اغاني مشابهه تلقائيا', 'autoplay'],
  ['تكرار قائمه التشغيل كامله', 'queue'],
  ['تكرار الاغنيه الحاليه', 'track'],
  ['بدون تكرار', 'off'],
];

/**
 * Map user input (English keys or Arabic phrases) to off|track|queue|autoplay.
 * Join all args so `l بدون تكرار` works.
 */
function normalizeLoopMode(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;

  const lower = raw.toLowerCase();
  if (['off', 'track', 'queue', 'autoplay'].includes(lower)) return lower;

  const n = norm(raw);

  for (const [phrase, key] of PHRASES) {
    if (n.includes(phrase)) return key;
  }

  if (n.includes('تلقائي') || n.includes('تلقائيا') || n.includes('مشابه')) return 'autoplay';
  if (n.includes('قائمه') && n.includes('تكرار')) return 'queue';
  if (n.includes('قائمة') && n.includes('تكرار')) return 'queue';
  if ((n.includes('اغنيه') || n.includes('اغنية')) && (n.includes('حاليه') || n.includes('حالي'))) return 'track';
  if (n === 'بدون' || (n.includes('بدون') && n.includes('تكرار'))) return 'off';

  return null;
}

function getLoopModeLabelAr(key) {
  return LABEL_AR[key] ?? key;
}

module.exports = {
  normalizeLoopMode,
  getLoopModeLabelAr,
  REPEAT_FROM_KEY,
  applyRepeatModeFromKey,
  AUTOPLAY_BUDGET_MAX,
};
