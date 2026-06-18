// mp3quran.net v3 API — the canonical free Quran source most public bots use.
// We DO NOT rewrite the radio host: the API serves URLs like
// `https://backup.qurango.net/radio/<slug>` and many of those slugs only exist
// on that mirror, so swapping the host silently breaks ~half the stations and
// can serve a *different* reciter than the user asked for.
const API = 'https://mp3quran.net/api/v3';
// Legacy mp3quran radio endpoint. Returns ~10 entries that aren't in v3:
// non-Arabic tafsir streams + special-occasion broadcasts (Ashura, Dhul Hijjah,
// etc.). Worth merging to maximize station count.
const LEGACY_RADIOS = 'https://api.mp3quran.net/radios/radio_arabic.json';

const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h is plenty; reciter list barely changes.

const _cache = {
  stations: null, stationsAt: 0,
  reciters: null, recitersAt: 0,
  suwar: null,    suwarAt: 0,
};

async function _get(path) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${API}/${path}`, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`${path} -> ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function _getJson(url) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function _fresh(ts) {
  return ts && Date.now() - ts < CACHE_TTL_MS;
}

function _normUrl(u) {
  return String(u || '').replace(/\/+$/, '').toLowerCase();
}

// Known-good continuous Quran streams, used only if every API endpoint is
// unreachable. Each entry mirrors the merged shape (`id`/`name`/`nameEn`/`url`).
const FALLBACK_STATIONS = [
  { id: -1, name: 'Mishary Rashid Alafasy', nameEn: 'Mishary Rashid Alafasy', url: 'https://Qurango.net/radio/mishary_rashid_alafasy' },
  { id: -2, name: 'Abdul Basit Abdul Samad (Mujawwad)', nameEn: 'Abdul Basit Abdul Samad (Mujawwad)', url: 'https://Qurango.net/radio/abdulbasit_mojawad' },
  { id: -3, name: 'Abdul Rahman Al-Sudais', nameEn: 'Abdul Rahman Al-Sudais', url: 'https://Qurango.net/radio/abdul_rahman_alsudais' },
  { id: -4, name: 'Maher Al Muaiqly', nameEn: 'Maher Al Muaiqly', url: 'https://Qurango.net/radio/maher_almuaiqly' },
  { id: -5, name: 'Saud Al-Shuraim', nameEn: 'Saud Al-Shuraim', url: 'https://Qurango.net/radio/saud_alshuraim' },
  { id: -6, name: 'Mahmoud Khalil Al-Husary', nameEn: 'Mahmoud Khalil Al-Husary', url: 'https://Qurango.net/radio/mahmoud_khalil_alhusary' },
  { id: -7, name: 'Quran Radio (Varied Reciters)', nameEn: 'Quran Radio (Varied Reciters)', url: 'https://Qurango.net/radio/mix' },
];

/**
 * Merge three mp3quran sources into one station list:
 *   1. v3 `radios?language=ar` (176 entries, Arabic names — most complete)
 *   2. v3 `radios?language=eng` (174 entries, English names — used as alias)
 *   3. Legacy `api.mp3quran.net/radios/radio_arabic.json` (+~10 unique extras)
 *
 * Returned shape: { id, name, nameEn, url }
 *   - `name` is the display label (Arabic when available)
 *   - `nameEn` is the English label, used for search alias and English fallback
 *
 * Each entry is keyed by trailing-slash-stripped URL to deduplicate.
 */
async function getStations() {
  if (_cache.stations && _fresh(_cache.stationsAt)) return _cache.stations;
  try {
    const [arData, enData, legacyData] = await Promise.all([
      _get('radios?language=ar').catch(() => null),
      _get('radios?language=eng').catch(() => null),
      _getJson(LEGACY_RADIOS).catch(() => null),
    ]);

    const merged = new Map(); // normUrl -> { id, name, nameEn, url }

    for (const r of arData?.radios || []) {
      const url = String(r.radio_url || r.url || '').trim();
      if (!url) continue;
      merged.set(_normUrl(url), {
        id: Number(r.id) || 0,
        name: String(r.name || '').trim(),
        nameEn: '',
        url,
      });
    }

    for (const r of enData?.radios || []) {
      const url = String(r.radio_url || r.url || '').trim();
      if (!url) continue;
      const key = _normUrl(url);
      const existing = merged.get(key);
      const englishName = String(r.name || '').trim();
      if (existing) {
        existing.nameEn = englishName;
        if (!existing.name) existing.name = englishName;
        if (!existing.id) existing.id = Number(r.id) || existing.id;
      } else {
        merged.set(key, { id: Number(r.id) || 0, name: englishName, nameEn: englishName, url });
      }
    }

    // Legacy entries don't always carry a numeric id — synthesize one in a
    // high range so it can't collide with the v3 id space (real ids are ≤ ~500).
    let synthId = 900000;
    for (const r of legacyData?.radios || []) {
      const url = String(r.radio_url || r.url || '').trim();
      if (!url) continue;
      const key = _normUrl(url);
      if (merged.has(key)) continue;
      const arabicName = String(r.name || '').trim();
      merged.set(key, { id: synthId++, name: arabicName, nameEn: '', url });
    }

    const list = [...merged.values()].filter((s) => s.id && s.name && s.url);
    _cache.stations = list.length ? list : FALLBACK_STATIONS;
  } catch (e) {
    console.error('[quranSource] radios API unavailable, using fallback list:', e.message);
    _cache.stations = FALLBACK_STATIONS;
  }
  _cache.stationsAt = Date.now();
  return _cache.stations;
}

async function getSuwar() {
  if (_cache.suwar && _fresh(_cache.suwarAt)) return _cache.suwar;
  try {
    const data = await _get('suwar?language=eng');
    const list = (data.suwar || []).map((s) => ({
      number: Number(s.id),
      // mp3quran sometimes embeds soft hyphens (\u00AD) — strip them for matching.
      name: String(s.name || '').replace(/\u00AD/g, '').trim() || `Surah ${s.id}`,
    }));
    if (!list.length) throw new Error('empty suwar');
    _cache.suwar = list;
  } catch (e) {
    console.error('[quranSource] suwar API unavailable, numbers only:', e.message);
    _cache.suwar = Array.from({ length: 114 }, (_, i) => ({ number: i + 1, name: `Surah ${i + 1}` }));
  }
  _cache.suwarAt = Date.now();
  return _cache.suwar;
}

async function getReciters() {
  if (_cache.reciters && _fresh(_cache.recitersAt)) return _cache.reciters;
  try {
    const data = await _get('reciters?language=eng');
    const list = (data.reciters || [])
      .map((r) => ({
        id: Number(r.id),
        name: String(r.name || '').trim(),
        moshaf: (r.moshaf || [])
          .map((m) => ({
            id: Number(m.id),
            name: String(m.name || '').trim(),
            server: String(m.server || '').trim(),
            surahList: String(m.surah_list || ''),
            surahTotal: Number(m.surah_total || 0),
          }))
          .filter((m) => m.server),
      }))
      .filter((r) => r.id && r.name && r.moshaf.length);
    if (!list.length) throw new Error('empty reciters');
    _cache.reciters = list;
  } catch (e) {
    console.error('[quranSource] reciters API unavailable:', e.message);
    _cache.reciters = [];
  }
  _cache.recitersAt = Date.now();
  return _cache.reciters;
}

function _pad3(n) {
  return String(n).padStart(3, '0');
}

/**
 * Build the direct MP3 URL for a surah from one of a reciter's moshaf servers.
 * Picks the first moshaf that actually contains the requested surah.
 */
function surahUrlFrom(reciter, surahNumber) {
  for (const m of reciter.moshaf) {
    if (!m.server) continue;
    if (m.surahList) {
      const list = m.surahList.split(',').map((x) => x.trim()).filter(Boolean);
      if (list.length && !list.includes(String(surahNumber))) continue;
    }
    const base = m.server.endsWith('/') ? m.server : `${m.server}/`;
    return `${base}${_pad3(surahNumber)}.mp3`;
  }
  return null;
}

async function getStationById(id) {
  const stations = await getStations();
  const n = Number(id);
  return stations.find((s) => s.id === n) || null;
}

async function getReciterById(id) {
  const reciters = await getReciters();
  const n = Number(id);
  return reciters.find((r) => r.id === n) || null;
}

/**
 * Resolve a reciter when the user typed free text instead of picking from
 * autocomplete. Prefers exact name match; falls back to a known popular reciter
 * if the user typed nothing.
 */
async function resolveReciterFreeText(query) {
  const reciters = await getReciters();
  if (!reciters.length) return null;

  const raw = String(query || '').trim();
  if (raw) {
    if (/^\d+$/.test(raw)) {
      const byId = reciters.find((r) => r.id === Number(raw));
      if (byId) return byId;
    }
    const q = raw.toLowerCase();
    const exact = reciters.find((r) => r.name.toLowerCase() === q);
    if (exact) return exact;
    const startsWith = reciters.find((r) => r.name.toLowerCase().startsWith(q));
    if (startsWith) return startsWith;
    const includes = reciters.find((r) => r.name.toLowerCase().includes(q));
    if (includes) return includes;
  }

  // Default — widely-known reciter that exists in the API.
  const preferred = ['mishary', 'afasy', 'sudais', 'maher', 'shuraim', 'husary', 'minshawi', 'abdulbasit'];
  for (const kw of preferred) {
    const hit = reciters.find((r) => r.name.toLowerCase().includes(kw));
    if (hit) return hit;
  }
  return reciters[0];
}

/**
 * Resolve a surah from user input: a number (1-114) or a name fragment.
 */
async function resolveSurahFreeText(query) {
  const suwar = await getSuwar();
  const q = String(query || '').trim();
  if (!q) return null;

  if (/^\d{1,3}$/.test(q)) {
    const n = Number(q);
    if (n < 1 || n > 114) return null;
    return suwar.find((s) => s.number === n) || { number: n, name: `Surah ${n}` };
  }

  const lower = q.toLowerCase();
  const exact = suwar.find((s) => s.name.toLowerCase() === lower);
  if (exact) return exact;
  const startsWith = suwar.find((s) => s.name.toLowerCase().startsWith(lower));
  if (startsWith) return startsWith;
  return suwar.find((s) => s.name.toLowerCase().includes(lower)) || null;
}

// Warm caches in the background so autocomplete is instant.
function warm() {
  getStations().catch(() => {});
  getSuwar().catch(() => {});
  getReciters().catch(() => {});
}

module.exports = {
  getStations,
  getSuwar,
  getReciters,
  getStationById,
  getReciterById,
  resolveReciterFreeText,
  resolveSurahFreeText,
  surahUrlFrom,
  warm,
};
