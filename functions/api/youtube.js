/* ══════════════════════════════════════════════
   A YOUTUBE LINK FOR A SONG SOMEBODY ASKED FOR

   Library, not a route. Declared in server/router.js NON_ROUTE_MODULES —
   adding a file under functions/ without declaring it fails the boot.

   The Discord post for a drum request carries a link to the song, so the
   channel can hear what was asked for. Turning "American Idiot — Green Day"
   into a link is the whole job here.

   FOUR WAYS TO GET ONE, CHEAPEST AND MOST ACCURATE FIRST. Each falls
   through to the next, so this works with no Google account at all and
   simply gets better when there is one.

     1. THE TIPPER ALREADY LINKED IT. If the tip message contains a YouTube
        URL, that is the version they meant — nobody can second-guess that,
        and it costs nothing to honour.

     2. THE LIST SAYS WHICH VERSION. A song on the cheaper list can carry a
        link PhantomACE chose: the arrangement he actually plays, not
        whatever a search turns up. Also free, and better than a search.

     3. A CACHED LOOKUP. Popular songs get asked for repeatedly, and the
        answer does not change.

     4. THE DATA API, if a key is configured. search.list costs 100 units
        against a default allowance of 100 searches a day, so every result
        is cached and nothing is ever looked up twice. The allowance resets
        at midnight Pacific — the same boundary the rest of the site rolls
        on, by coincidence rather than design.

   WITH NO KEY, AND WHEN THE ALLOWANCE RUNS OUT, it falls back to a YouTube
   SEARCH URL rather than posting nothing. A search page for the right song
   beats a missing link, and it needs no credentials, so the Discord side
   can be set up on its own and the API key added later or never.
   ══════════════════════════════════════════════ */

import { norm } from './streamlabs.js';

export const YT_CACHE_KEY = 'yt_link_cache';

/* Songs are asked for again and again, so this earns its keep quickly. Capped
   because it is written from a poller, and an unbounded row written on a
   timer is the failure that shows up weeks later. */
const CACHE_CAP = 300;

/* A YouTube id is eleven characters of base64url. Matching the id rather
   than the whole URL is what lets this accept the shortener, the mobile
   host, a Shorts link, and anything with tracking parameters glued on. */
const ID = '[A-Za-z0-9_-]{11}';
const URL_PATTERNS = [
  new RegExp('youtube\\.com/watch\\?(?:[^\\s]*&)?v=(' + ID + ')', 'i'),
  new RegExp('youtu\\.be/(' + ID + ')', 'i'),
  new RegExp('youtube\\.com/shorts/(' + ID + ')', 'i'),
  new RegExp('youtube\\.com/embed/(' + ID + ')', 'i'),
  new RegExp('youtube\\.com/live/(' + ID + ')', 'i'),
];

export function watchUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function searchUrl(song) {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(song)}`;
}

/** The video id in a piece of text, or null. */
export function idFromText(text) {
  const s = String(text == null ? '' : text);
  for (const re of URL_PATTERNS) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

function normaliseCache(c) {
  if (!c || typeof c !== 'object') return { songs: {}, exhaustedUntil: 0 };
  return {
    songs: c.songs && typeof c.songs === 'object' ? c.songs : {},
    exhaustedUntil: Number(c.exhaustedUntil) || 0,
  };
}

/* The quota is a day's allowance, so a 403 means there is no point asking
   again this hour. Backing off keeps a dead key from costing a request on
   every single poll. */
const EXHAUSTED_MS = 60 * 60 * 1000;

async function search(env, song) {
  const key = env.YOUTUBE_API_KEY;
  if (!key) return null;

  const url = 'https://www.googleapis.com/youtube/v3/search'
    + '?part=snippet&type=video&maxResults=1'
    + `&q=${encodeURIComponent(song)}`
    + `&key=${encodeURIComponent(key)}`;

  const res = await fetch(url);

  /* 403 is how the Data API reports both a bad key and a spent allowance.
     Either way the answer is to stop asking for a while. */
  if (res.status === 403) return { exhausted: true };
  if (!res.ok) return null;

  const body = await res.json().catch(() => null);
  const item = body && Array.isArray(body.items) ? body.items[0] : null;
  const id = item && item.id && item.id.videoId;
  return id ? { id } : null;
}

/**
 * A link for each song, resolved in bulk.
 *
 * Takes `[{ song, message, listedUrl }]` and returns a Map from song to
 * `{ url, how }`. Bulk because the caller has a batch of new requests and
 * one cache read and one cache write for the lot beats one of each per
 * song.
 *
 * NEVER THROWS AND NEVER RETURNS NOTHING. A song always comes back with at
 * least a search URL, because the Discord post goes out either way and a
 * request with no link at all is the one outcome worth avoiding.
 */
export async function linksFor(env, items) {
  const out = new Map();
  if (!items || !items.length) return out;

  let cache;
  try {
    cache = normaliseCache(await env.MARKETPLACE.get(YT_CACHE_KEY, 'json'));
  } catch {
    cache = normaliseCache(null);
  }

  const now = Date.now();
  let exhausted = cache.exhaustedUntil > now;
  const learned = {};

  for (const item of items) {
    const song = item.song;
    if (out.has(song)) continue;

    /* 1. The tipper linked it themselves. */
    const fromTip = idFromText(item.message);
    if (fromTip) { out.set(song, { url: watchUrl(fromTip), how: 'tipper' }); continue; }

    /* 2. The list says which version. */
    const fromList = idFromText(item.listedUrl);
    if (fromList) { out.set(song, { url: watchUrl(fromList), how: 'listed' }); continue; }

    const k = norm(song);
    if (!k) { out.set(song, { url: searchUrl(song), how: 'search-page' }); continue; }

    /* 3. Looked up before. */
    const cached = cache.songs[k];
    if (cached) { out.set(song, { url: watchUrl(cached), how: 'cached' }); continue; }

    /* 4. Ask, unless there is no key or the allowance is spent. */
    if (!exhausted && env.YOUTUBE_API_KEY) {
      let hit = null;
      try { hit = await search(env, song); } catch { hit = null; }
      if (hit && hit.exhausted) {
        exhausted = true;
      } else if (hit && hit.id) {
        learned[k] = hit.id;
        out.set(song, { url: watchUrl(hit.id), how: 'searched' });
        continue;
      }
    }

    /* Nothing found, no key, or the allowance is gone: a search page still
       gets somebody to the song. */
    out.set(song, { url: searchUrl(song), how: 'search-page' });
  }

  const learnedAny = Object.keys(learned).length > 0;
  const nowExhausted = exhausted && cache.exhaustedUntil <= now;
  if (learnedAny || nowExhausted) {
    try {
      await env.MARKETPLACE.mutate(YT_CACHE_KEY, (raw) => {
        const c = normaliseCache(raw);
        const merged = { ...c.songs, ...learned };

        /* Trim oldest-first by insertion order, which is what object key
           order gives for string keys. */
        const keys = Object.keys(merged);
        if (keys.length > CACHE_CAP) {
          for (const dead of keys.slice(0, keys.length - CACHE_CAP)) delete merged[dead];
        }
        return {
          songs: merged,
          exhaustedUntil: nowExhausted ? Date.now() + EXHAUSTED_MS : c.exhaustedUntil,
        };
      });
    } catch {
      /* A cache that cannot be written is a slower lookup, not a failure. */
    }
  }

  return out;
}
