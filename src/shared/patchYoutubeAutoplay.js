const { Track, Util, QueryType } = require('discord-player');
const { YoutubeExtractor, getInnertube, buildVideoUrl, getVideoId } = require('discord-player-youtubei');

let patched = false;

function payloadVideoId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.videoId) return payload.videoId;
  if (payload.watchEndpoint?.videoId) return payload.watchEndpoint.videoId;
  if (payload.watchPlaylistEndpoint?.videoId) return payload.watchPlaylistEndpoint.videoId;
  return null;
}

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

function isBadSuggestion(node) {
  try {
    if (node?.is_live) return true;
    if (node?.is_premiere) return true;
    if (node?.is_upcoming) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** YouTube "related" is not music-aware — banks/news/promos appear like normal videos. */
function isLikelyNonMusicPromo(title, author) {
  const t = String(title || '');
  const a = String(author || '');
  const blob = `${t}\n${a}`;
  const lower = blob.toLowerCase();

  const ar = [
    'حول راتبك',
    'مديونيتك واحصل',
    'البنك التجاري',
    'سحب حساب',
    'الفائز بالجائزة',
    'استقبال وتسليم الفائز',
    'رابح المليون',
    'الجائزة الكبرى في سحب',
    'يتوج رابح',
    'دينار الرابع لسحب',
    'دينار كويتي',
    'كويتي السيد/',
    'الندوة الإعلامية',
    'مؤتمر صحفي',
    'البنك الأهلي',
    'بنك الخليج',
    'بنك الكويت',
    'حساب النجمة',
    'السحب الأسبوعي',
    'إعلان رسمي',
  ];
  for (const s of ar) {
    if (blob.includes(s)) return true;
  }

  const en = [
    'grand prize winner',
    'commercial bank',
    'million dinar',
    'million kuwaiti',
    'lottery draw',
    'salary and get',
    'transfer your salary',
    'debt and get',
    'winner of 1.5',
    'winner of 1,5',
    'account draw',
    'bank crowns',
  ];
  for (const s of en) {
    if (lower.includes(s)) return true;
  }

  // Upload title pattern seen on promo re-uploads
  if (/^play\s*[;:]/i.test(t.trim())) return true;

  return false;
}

function topicRank(author) {
  const s = String(author || '').toLowerCase();
  if (s.includes(' - topic')) return 2;
  if (s.endsWith('vevo') || s.includes('vevo')) return 1;
  return 0;
}

function tokenizeAutoplay(s) {
  return String(s || '')
    .normalize('NFC')
    .trim()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
}

function countArabicLetters(s) {
  return (String(s).match(/[\u0600-\u06FF]/g) || []).length;
}

/** Global kids / nursery / meme channels — unrelated to Arabic pop after skip. */
function isLikelyKidsNurseryContent(title, author) {
  const blob = `${String(title || '')}\n${String(author || '')}`.toLowerCase();
  const needles = [
    'pinkfong',
    'baby shark',
    'cocomelon',
    'chuchu tv',
    'chuchu',
    'little baby bum',
    'super simple songs',
    'ms rachel',
    'blippi',
    'nick jr',
    'peppa pig',
    'nursery rhyme',
    'nursery rhymes',
    'for kids',
    'for children',
    'kids song',
    'kids songs',
    'toddler',
    'preschool',
    'kids tv',
    'dave and ava',
    'like nastya',
    'vlad and niki',
    'children songs',
    'songs for children',
    'sing-along',
    'sing along kids',
  ];
  for (const n of needles) {
    if (blob.includes(n)) return true;
  }
  if (blob.includes('compilation') && (blob.includes('children') || blob.includes('kids') || blob.includes('toddler'))) {
    return true;
  }
  const raw = `${title || ''}${author || ''}`;
  const arKids = ['أغاني الأطفال', 'قناة الأطفال', 'تعليم الأطفال', 'اغاني الاطفال'];
  for (const x of arKids) {
    if (raw.includes(x)) return true;
  }
  return false;
}

function relevanceToCurrentTrack(track, cand) {
  const st = `${track.title || ''} ${track.author || ''}`;
  const tokens = tokenizeAutoplay(st);
  const hay = `${cand.title || ''} ${cand.author || ''}`.toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    const t = tok.toLowerCase();
    if (t.length >= 2 && hay.includes(t)) score += Math.min(10, 2 + Math.min(tok.length, 8));
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]} ${tokens[i + 1]}`.toLowerCase();
    if (bg.length > 4 && hay.includes(bg)) score += 12;
  }
  const arS = countArabicLetters(st);
  const arC = countArabicLetters(`${cand.title} ${cand.author}`);
  if (arS >= 10 && arC === 0) score -= 50;
  else if (arS >= 6 && arC >= 6) score += 15;
  score += topicRank(cand.author) * 5;
  return score;
}

function sortAutoplayCandidates(track, candidates) {
  const scored = candidates.map((c) => ({
    c,
    score: relevanceToCurrentTrack(track, c),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.c);
}

function nodeToCandidate(node) {
  const id = videoIdFromNode(node);
  if (!id || id.length < 11) return null;
  if (isBadSuggestion(node)) return null;
  const seconds = node.duration?.seconds ?? 0;
  const title = node.title?.toString?.() ?? 'YouTube';
  const author =
    node.author?.name ?? node.long_byline_text?.toString?.() ?? node.short_byline_text?.toString?.() ?? 'YouTube';
  return { id, title, author, seconds };
}

function collectFromVideoInfo(info, currentId, seen) {
  const candidates = [];
  const picked = new Set();
  const take = (id) => {
    if (!id || String(id).length < 11 || id === currentId || seen.has(id) || picked.has(id)) return false;
    picked.add(id);
    return true;
  };

  const ep = info?.autoplay_video_endpoint;
  if (ep?.payload) {
    const aid = payloadVideoId(ep.payload);
    if (aid && take(aid)) {
      candidates.push({
        id: aid,
        title: 'YouTube',
        author: 'YouTube',
        seconds: 0,
      });
    }
  }

  const feed = info?.watch_next_feed;
  if (feed) {
    const flat = flattenYoutubeTree(feed);
    for (const node of flat) {
      const id = videoIdFromNode(node);
      if (!id || !take(id)) continue;
      const c = nodeToCandidate(node);
      if (c) candidates.push(c);
    }
  }

  return candidates;
}

async function collectFromSearchQuery(tube, query, currentId, seen, maxResults) {
  if (!query || query.length < 2) return [];
  const search = await tube.search(query, { type: 'video' }).catch(() => null);
  if (!search?.results) return [];
  const flat = flattenYoutubeTree([...search.results]);
  const out = [];
  for (const node of flat) {
    const id = videoIdFromNode(node);
    if (!id || id === currentId || seen.has(id)) continue;
    const c = nodeToCandidate(node);
    if (c) out.push(c);
    if (out.length >= maxResults) break;
  }
  return out;
}

async function collectFromSearch(tube, track, currentId, seen) {
  const q = `${track.title || ''} ${track.author || ''}`.trim().slice(0, 120);
  return collectFromSearchQuery(tube, q, currentId, seen, 10);
}

/** When watch-next is noisy, bias toward music-shaped YouTube searches (like many public bots). */
async function collectMusicBiasedSearch(tube, track, currentId, seen, maxTotal) {
  const title = String(track.title || '').trim();
  const auth = String(track.author || '').trim();
  const base = `${auth} ${title}`.replace(/\s+/g, ' ').slice(0, 100);
  if (base.length < 2) return [];

  const queries = [
    `${base} official audio`,
    `${base} lyrics`,
    `${base} song`,
    `${base} أغنية`,
  ].filter((q) => q.length > 3);
  if (auth.length > 2) queries.push(`${auth} - topic`);

  const out = [];
  const used = new Set();
  for (const q of queries) {
    const batch = await collectFromSearchQuery(tube, q, currentId, seen, 12);
    for (const c of batch) {
      if (!c?.id || used.has(c.id)) continue;
      used.add(c.id);
      out.push(c);
      if (out.length >= maxTotal) return out;
    }
  }
  return out;
}

function dedupeCandidates(raw, seenIds, max) {
  const out = [];
  const used = new Set(seenIds);
  for (const c of raw) {
    if (!c?.id || used.has(c.id)) continue;
    used.add(c.id);
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

function toDiscordTracks(extractor, player, requestedBy, candidates) {
  return candidates.map((c) => {
    const t = new Track(player, {
      title: c.title,
      thumbnail: undefined,
      description: '',
      author: c.author,
      url: buildVideoUrl(c.id),
      requestedBy: requestedBy ?? undefined,
      queryType: QueryType.YOUTUBE_VIDEO,
      source: 'youtube',
      live: false,
      duration: Util.buildTimeCode(Util.parseMS((c.seconds || 0) * 1000)),
    });
    t.extractor = extractor;
    return t;
  });
}

/** Autoplay endpoint placeholder uses title "YouTube" — resolve real titles before building tracks. */
async function enrichYoutubeCandidateMetadata(tube, candidates) {
  if (!tube || !Array.isArray(candidates) || !candidates.length) return;
  for (const c of candidates) {
    if (!c?.id || String(c.id).length < 11) continue;
    const badTitle = !c.title || String(c.title).trim() === 'YouTube';
    const badAuthor = !c.author || String(c.author).trim() === 'YouTube';
    if (!badTitle && !badAuthor) continue;
    const info = await tube
      .getBasicInfo(c.id, { client: 'ANDROID_VR' })
      .catch(() => tube.getBasicInfo(c.id).catch(() => null));
    if (!info) continue;
    const basic = info.basic_info ?? info.video_details ?? {};
    const title =
      typeof basic.title === 'string'
        ? basic.title.trim()
        : basic.title?.toString?.()?.trim?.() ?? '';
    const author =
      typeof basic.author === 'string'
        ? basic.author.trim()
        : basic.author?.name?.toString?.()?.trim?.() ??
          basic.author?.toString?.()?.trim?.() ??
          '';
    if (badTitle && title) c.title = title;
    if (badAuthor && author) c.author = author;
  }
}

/**
 * discord-player-youtubei's YoutubeExtractor inherits BaseExtractor.getRelatedTracks()
 * which throws — so QueueRepeatMode.AUTOPLAY never gets related tracks and the queue ends.
 * Patch: watch-next + autoplay endpoint + search fallback.
 */
function patchYoutubeAutoplay() {
  if (patched) return;
  patched = true;

  YoutubeExtractor.prototype.getRelatedTracks = async function getRelatedTracksPatched(track, history) {
    try {
      if (!track?.url) return null;
      let vid;
      try {
        vid = getVideoId(track.url);
      } catch {
        return null;
      }
      if (!vid || String(vid).length < 11) return null;

      const tube = this.innertube || (await getInnertube(this.options));

      const seen = new Set(
        history.tracks
          .map((t) => {
            try {
              return getVideoId(t.url);
            } catch {
              return null;
            }
          })
          .filter(Boolean)
      );
      seen.add(vid);

      let info = await tube.getInfo(vid).catch(() => null);
      if (!info?.watch_next_feed && !info?.autoplay_video_endpoint) {
        info = await tube.getInfo(vid, { client: 'WEB' }).catch(() => null);
      }
      if (!info?.watch_next_feed && !info?.autoplay_video_endpoint) {
        info = await tube.getInfo(vid, { client: 'ANDROID' }).catch(() => null);
      }

      let raw = info ? collectFromVideoInfo(info, vid, seen) : [];
      if (raw.length < 4) {
        const extra = await collectFromSearch(tube, track, vid, seen);
        raw = raw.concat(extra);
      }

      let unique = dedupeCandidates(raw, seen, 28);
      if (!unique.length) {
        console.warn('[patchYoutubeAutoplay] no related candidates for', vid, track?.title);
        return null;
      }

      await enrichYoutubeCandidateMetadata(tube, unique);
      unique.sort((a, b) => topicRank(b.author) - topicRank(a.author));

      let good = unique.filter(
        (c) => !isLikelyNonMusicPromo(c.title, c.author) && !isLikelyKidsNurseryContent(c.title, c.author)
      );

      if (good.length < 2) {
        const seenMore = new Set(seen);
        for (const c of unique) seenMore.add(c.id);
        const biased = await collectMusicBiasedSearch(tube, track, vid, seenMore, 18);
        if (biased.length) {
          await enrichYoutubeCandidateMetadata(tube, biased);
          const merged = dedupeCandidates([...good, ...biased], seen, 24);
          merged.sort((a, b) => topicRank(b.author) - topicRank(a.author));
          good = merged.filter(
            (c) => !isLikelyNonMusicPromo(c.title, c.author) && !isLikelyKidsNurseryContent(c.title, c.author)
          );
        }
      }

      if (!good.length) {
        console.warn('[patchYoutubeAutoplay] all candidates filtered as promo/non-music', vid, track?.title);
        return null;
      }

      good = sortAutoplayCandidates(track, good);

      const tracks = toDiscordTracks(this, this.context.player, null, good.slice(0, 12));
      return this.createResponse(null, tracks);
    } catch (err) {
      console.error('[patchYoutubeAutoplay]', err?.message || err);
      return null;
    }
  };
}

module.exports = { patchYoutubeAutoplay, isLikelyNonMusicPromo };
