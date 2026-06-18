const { isLikelyNonMusicPromo } = require('./patchYoutubeAutoplay');

/** discord-player-youtubei extractor id */
const YOUTUBE_EXTRACTOR_ID = 'com.retrouser955.discord-player.discord-player-youtubei';

function flattenYoutubeTree(root) {
  const out = [];
  const stack = [];
  if (root == null) return out;
  if (Array.isArray(root)) {
    for (let i = root.length - 1; i >= 0; i--) stack.push(root[i]);
  } else if (typeof root === 'string') {
    return out;
  } else if (typeof root[Symbol.iterator] === 'function') {
    const arr = [...root];
    for (let i = arr.length - 1; i >= 0; i--) stack.push(arr[i]);
  } else {
    stack.push(root);
  }
  while (stack.length) {
    const cur = stack.pop();
    if (cur == null) continue;
    if (Array.isArray(cur)) {
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
      continue;
    }
    if (typeof cur !== 'object') continue;
    out.push(cur);
    const inner = cur.contents;
    if (!inner) continue;
    if (Array.isArray(inner)) {
      for (let i = inner.length - 1; i >= 0; i--) stack.push(inner[i]);
    } else if (typeof inner[Symbol.iterator] === 'function') {
      const arr = [...inner];
      for (let i = arr.length - 1; i >= 0; i--) stack.push(arr[i]);
    }
  }
  return out;
}

function videoIdFromNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.video_id) return node.video_id;
  if (node.type === 'PlaylistVideo' && node.id) return node.id;
  return null;
}

function isBadSearchNode(node) {
  try {
    if (node?.is_live) return true;
    if (node?.is_premiere) return true;
    if (node?.is_upcoming) return true;
  } catch {
    /* ignore */
  }
  return false;
}

function nodeTitleAuthor(node) {
  const title = node?.title?.toString?.() ?? String(node?.title ?? '').trim();
  const author =
    node?.author?.name ??
    node?.long_byline_text?.toString?.() ??
    node?.short_byline_text?.toString?.() ??
    '';
  return { title, author: String(author).trim() };
}

function topicBonus(author) {
  const s = String(author || '').toLowerCase();
  if (s.includes(' - topic')) return 8;
  if (s.includes('vevo')) return 4;
  return 0;
}

/**
 * Strip emoji/noise and hashtags so search matches what the user meant, not Discord decoration.
 */
function sanitizePlayQuery(raw) {
  let s = String(raw || '').normalize('NFC').trim();
  if (!s) return '';
  s = s.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}]+/gu, ' ');
  s = s.replace(/#([\p{L}\p{N}_]+)/gu, '$1');
  s = s.replace(/[^\p{L}\p{N}\s'.,+\-|]/gu, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function tokenize(s) {
  const n = String(s || '').normalize('NFC').trim();
  if (!n) return [];
  return n.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);
}

function looksLikeUrlOrEngineQuery(q) {
  const s = String(q || '').trim();
  if (!s) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^ytsearch:/i.test(s)) return true;
  if (/\b(soundcloud\.com|open\.spotify\.com|spotify:|music\.apple\.com|youtu\.be\/|youtube\.com\/(watch|shorts|playlist))/i.test(s)) {
    return true;
  }
  return false;
}

function scoreCandidate(title, author, tokens, cleanQuery) {
  const hay = `${title} ${author}`.toLowerCase();
  const qLower = cleanQuery.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    const t = tok.toLowerCase();
    if (t.length < 2) continue;
    if (hay.includes(t)) score += t.length >= 5 ? 5 : t.length >= 3 ? 4 : 3;
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `${tokens[i]} ${tokens[i + 1]}`.toLowerCase();
    if (bigram.length > 3 && hay.includes(bigram)) score += 6;
  }
  if (qLower.length > 4 && hay.includes(qLower)) score += 10;
  score += topicBonus(author);
  if (isLikelyNonMusicPromo(title, author)) score -= 40;
  const tl = `${title} ${author}`.toLowerCase();
  if (/\b(cover|karaoke|reaction|news|تقرير|أخبار)\b/i.test(tl)) score -= 6;
  return score;
}

/**
 * For plain text queries: search YouTube once, score top results against the user's words,
 * then return a watch URL so discord-player does not blindly take the first hit.
 *
 * @param {import('discord-player').Player} player
 * @param {string} rawQuery
 * @returns {Promise<string>}
 */
async function resolvePlayQuery(player, rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return q;
  if (looksLikeUrlOrEngineQuery(q)) return q;

  const clean = sanitizePlayQuery(q);
  if (clean.length < 2) return q;

  const ext = player?.extractors?.get?.(YOUTUBE_EXTRACTOR_ID);
  const tube = ext?.innertube;
  if (!tube) return clean;

  try {
    const search = await tube.search(clean, { type: 'video' }).catch(() => null);
    if (!search?.results?.length) return clean;

    const flat = flattenYoutubeTree([...search.results]);
    const candidates = [];
    const seen = new Set();
    for (const node of flat) {
      const id = videoIdFromNode(node);
      if (!id || String(id).length < 11 || seen.has(id)) continue;
      if (isBadSearchNode(node)) continue;
      seen.add(id);
      const { title, author } = nodeTitleAuthor(node);
      candidates.push({ id, title, author });
      if (candidates.length >= 18) break;
    }

    if (!candidates.length) return clean;

    const tokens = tokenize(clean);
    if (!tokens.length) {
      return `https://www.youtube.com/watch?v=${candidates[0].id}`;
    }

    let best = candidates[0];
    let bestScore = scoreCandidate(best.title, best.author, tokens, clean);
    for (let i = 1; i < candidates.length; i++) {
      const c = candidates[i];
      const sc = scoreCandidate(c.title, c.author, tokens, clean);
      if (sc > bestScore) {
        best = c;
        bestScore = sc;
      }
    }

    return `https://www.youtube.com/watch?v=${best.id}`;
  } catch (err) {
    console.warn('[resolvePlayQuery]', err?.message || err);
    return clean;
  }
}

module.exports = {
  sanitizePlayQuery,
  resolvePlayQuery,
  looksLikeUrlOrEngineQuery,
};
