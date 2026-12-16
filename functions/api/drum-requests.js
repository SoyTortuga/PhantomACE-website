/* ══════════════════════════════════════════════
   DRUM REQUESTS — the song queue for drum streams

   WHAT THIS IS FOR. On a drum stream the requests arrive in chat, scroll
   past, and get lost. The broadcaster ends up playing whatever they happen
   to catch, and the person who asked twenty minutes ago never finds out
   whether they were heard. This is the queue that fixes that: a viewer puts
   a song in, sees their position, and can tell their request is still there.

   WHERE THE MONEY ISN'T. The site keeps the MECHANICS; Streamlabs keeps the
   MONEY. That split is deliberate and site-wide (see ROADMAP Epic A), and it
   is why nothing here takes a payment, holds a balance, or talks to a payment
   API. A tip happens entirely on Streamlabs. All this queue does is carry a
   flag saying a request was tipped, set by a moderator who can see the tip in
   their Streamlabs alerts. That keeps the one genuinely dangerous thing —
   handling someone's money — out of a queue handler, while still letting a
   tip jump the line.

   THE FOUR THINGS A REQUEST QUEUE GETS WRONG

     1. IT GROWS FOR EVER. A queue row is appended on every request, and a
        drum marathon is a long stream. Both the pending list and the played
        history are hard-capped (MAX_PENDING, MAX_HISTORY), because an
        unbounded key is the failure that takes a route down weeks later.

     2. ONE PERSON FILLS IT. Without a per-user cap, one viewer queues
        fifteen songs and nobody else gets played. MAX_PER_USER is checked
        inside the same mutate() as the append — checking first and appending
        after is the same race as a double spend.

     3. A TIP THAT DOESN'T JUMP THE LINE. Someone paid. If the ordering
        ignores that, the feature is worse than not having it. Tipped
        requests sort ahead of untipped ones, and ties break on who asked
        first so a tip buys a position, never a reshuffle of other tips.

     4. NOTHING CAN BE TAKEN BACK. A viewer who mistypes a song, or asks for
        something they'd rather not have on stream, must be able to withdraw
        it. They can cancel their own pending request; moderators can remove
        anything.

   STORAGE. One key, `drum_queue`, holding the whole queue. One key rather
   than a row per request because the queue is read far more often than it is
   written (every open page polls it) and it is small by construction — the
   caps above are what make that true. Every write goes through mutate(), the
   advisory-locked read-modify-write, so two people requesting at the same
   moment cannot clobber each other.
   ══════════════════════════════════════════════ */

import { isModerator, isBroadcaster } from './admin/moderators.js';
import { pollNewTips, markApplied, isConnected, norm } from './streamlabs.js';
import { linksFor, idFromText, watchUrl } from './youtube.js';
import * as discord from './discord.js';

export const QUEUE_KEY = 'drum_queue';

/* The caps. MAX_PENDING is the whole queue; past it the queue answers "full"
   rather than silently dropping, so the tip is parked instead of lost.

   THERE IS NO PER-PERSON CAP ANY MORE. One existed when asking was free and
   the worry was somebody filling the queue for nothing. Every request is now
   paid for, so somebody who buys four songs gets four. */
export const MAX_PENDING = 60;
export const MAX_HISTORY = 40;
/* Tips that arrived but could not be matched to a request with certainty.
   They sit here for a moderator to assign, and are capped for the same
   reason everything else is: this row is written on a timer. */
export const MAX_LOOSE_TIPS = 20;

/* ── WHAT A SONG COSTS ────────────────────────────────────────────────
   Two tiers. A curated list PhantomACE keeps — songs he can pick up without
   rehearsing — costs less; anything else costs more, because learning it is
   the work being paid for.

   The list is EDITED FROM THE PAGE, not from a file, so it can change mid
   stream without a deploy. It is public: a viewer has to see what is on it
   before deciding what to tip.

   The amounts are read from the environment so the prices can move without
   a code change, but they have real defaults — a missing variable must not
   silently make every request free. */
export const CATALOGUE_KEY = 'drum_catalogue';
export const MAX_CATALOGUE = 120;

export function prices(env) {
  const listed = Number(env && env.DRUM_PRICE_LISTED);
  const custom = Number(env && env.DRUM_PRICE_CUSTOM);
  return {
    listed: Number.isFinite(listed) && listed > 0 ? listed : 6,
    custom: Number.isFinite(custom) && custom > 0 ? custom : 10,
  };
}

/* THE CURRENCY IS NOT CONVERTED, and must not be guessed at. A 6 in one
   currency is not a 6 in another, and this has no exchange rate and no
   business inventing one. A tip in anything other than the configured
   currency is parked for a moderator to judge rather than measured against
   a price it cannot be compared to. */
export function expectedCurrency(env) {
  return String((env && env.DRUM_CURRENCY) || 'USD').toUpperCase();
}

/* Field limits. Long enough for "Bleed - Meshuggah" and a sentence of
   context, short enough that the key cannot be inflated by one request. */
const MAX_SONG = 120;
const MAX_NOTE = 160;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function getSession(request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/(?:^|;\s*)pham_session=([^;]+)/);
  if (!match) return null;
  try { return JSON.parse(decodeURIComponent(match[1])); } catch { return null; }
}

/* Collapse whitespace and clip. Control characters go because a newline in a
   song title breaks the single-line layout the queue is built on, and a
   zero-width run is how someone sneaks a long "empty" title past a length
   check. */
function clean(s, max) {
  return String(s == null ? '' : s)
    /* Control characters and invisibles go first. A newline in a song title
       breaks the single-line row the queue is built on, and a run of
       zero-width characters is how an "empty" title gets past a length
       check and renders as a blank row nobody can explain. */
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function emptyQueue() {
  return { open: false, requests: [], nowPlaying: null, history: [], tips: [], seq: 0, tipSeq: 0 };
}

/* A stored queue is normalised on read so a key written by an older shape,
   or a hand-edited one, cannot crash a render. */
export function normalise(q) {
  const base = emptyQueue();
  if (!q || typeof q !== 'object') return base;
  return {
    open: !!q.open,
    requests: Array.isArray(q.requests) ? q.requests.filter(r => r && r.id) : [],
    nowPlaying: q.nowPlaying && q.nowPlaying.id ? q.nowPlaying : null,
    history: Array.isArray(q.history) ? q.history.filter(r => r && r.id) : [],
    tips: Array.isArray(q.tips) ? q.tips.filter(t => t && t.id) : [],
    seq: Number(q.seq) || 0,
    tipSeq: Number(q.tipSeq) || 0,
  };
}

/* THE ORDER. Tipped first, then first-come.

   WHICH "first-come" DIFFERS BETWEEN THE TWO GROUPS, and getting it wrong
   is the whole failure mode. An untipped request is ranked by when it was
   ASKED (`seq`). A tipped one is ranked by when it was TIPPED (`tipSeq`) —
   because if tipped rows also sorted on ask order, somebody who asked early
   and tipped late would land ahead of somebody who tipped before them. That
   is a tip reshuffling other people's tips, which is exactly what must not
   happen: a tip buys you a place at the back of the tipped group, not a
   place among people who paid before you.

   Counters rather than timestamps throughout: two actions in the same
   millisecond are perfectly possible, and a timestamp tie has no defined
   order, so positions flicker between polls for no visible reason. */
export function ordered(requests) {
  return requests.slice().sort((a, b) => {
    if (!!b.tipped !== !!a.tipped) return b.tipped ? 1 : -1;
    if (a.tipped && b.tipped) return (a.tipSeq || 0) - (b.tipSeq || 0);
    return (a.seq || 0) - (b.seq || 0);
  });
}

/* What a viewer is allowed to see. The requester's user id never goes out —
   the display name is what the queue shows, and shipping ids lets anyone
   build a list of who watches. */
function publicRow(r, position) {
  return {
    id: r.id,
    song: r.song,
    note: r.note || '',
    by: r.by,
    tipped: !!r.tipped,
    at: r.at,
    position,
  };
}

/* ── THE $6 LIST ────────────────────────────────────────── */

export function emptyCatalogue() {
  return { songs: [], seq: 0 };
}

export function normaliseCatalogue(c) {
  if (!c || typeof c !== 'object') return emptyCatalogue();
  return {
    songs: Array.isArray(c.songs) ? c.songs.filter(x => x && x.id && x.song) : [],
    seq: Number(c.seq) || 0,
  };
}

async function readCatalogue(env) {
  return normaliseCatalogue(await env.MARKETPLACE.get(CATALOGUE_KEY, 'json'));
}

/* Two titles are the same song when their words are. Comparing the raw
   strings would treat "American Idiot — Green Day" and "american idiot by
   green day" as different, which is how one performance ends up charged
   twice and queued twice. */
export function sameSong(a, b) {
  const wa = songWords(a);
  const wb = songWords(b);
  if (!wa.length || wa.length !== wb.length) return false;
  return wa.every((w, i) => w === wb[i]);
}

function songWords(s) {
  return norm(s).split(' ').filter(Boolean);
}

/* The catalogue entry a tip is asking for, or null for a custom request.

   Deliberately GENEROUS, unlike the queue matcher: here a near miss costs
   the tipper money rather than bumping a stranger's song. Someone who tips
   the listed price and writes the title a little loosely — the band's name
   on, a "please" trailing — should be charged the listed price, not parked
   as underpaid for a custom song. So a tip matches a listed song when it
   contains all of that song's words, or the song contains all of the tip's.

   When two listed songs both fit, the longest title wins: it is the more
   specific of the two, and both are the same price anyway, so there is no
   money riding on the choice. */
export function catalogueMatch(catalogue, text) {
  const want = songWords(text);
  if (!want.length) return null;
  const bag = new Set(want);

  const fits = catalogue.songs.filter((entry) => {
    const have = songWords(entry.song);
    if (!have.length) return false;
    const haveBag = new Set(have);
    return have.every(w => bag.has(w)) || want.every(w => haveBag.has(w));
  });
  if (!fits.length) return null;

  return fits.sort((a, b) => songWords(b.song).length - songWords(a.song).length)[0];
}

/* ── WHO TIPPED ───────────────────────────────────────── */

/* A Streamlabs tip name is free text, so it is a hint and never a claim.
   This links a request to an account ONLY when the typed name is a login
   the site already knows, resolved through loginidx_ and then verified
   against the profile it points at — the same way gift.js and profile.js do
   it, so a login that has since moved to another account resolves to
   nobody rather than to the wrong person.

   NOTHING IS INFERRED FROM A NEAR MISS. A request that does not resolve
   simply carries the name that was typed, which is all the queue needs. The
   link exists so a request can count toward Sigils or the pass later; a
   wrong link would credit a stranger. */
async function resolveTipper(env, name) {
  const l = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{1,30}$/.test(l)) return null;
  try {
    const mapped = await env.MARKETPLACE.get(`loginidx_${l}`);
    if (!mapped) return null;
    const userId = String(mapped).trim();
    const profile = await env.MARKETPLACE.get(`profile_${userId}`, 'json');
    if (!profile) return null;
    if (String(profile.login || '').toLowerCase() !== l) return null;   // stale pointer
    return { userId, displayName: profile.displayName || profile.login };
  } catch {
    /* A lookup failure must not stop a paid request from being queued. */
    return null;
  }
}

/* ── TELLING DISCORD ───────────────────────────────────
   A request that has been queued but not yet posted carries
   announced:false. This finds them, posts ONE message for the lot, and
   marks them. Run after the tips are applied, outside the lock.

   THE ORDER IS THE SAME LESSON AS THE TIP CURSOR: post first, mark
   second. A crash in between posts twice, which is noise; marking first
   and crashing would silently swallow the announcement for a song
   somebody paid for. Noise is the better failure.

   WHAT NEVER GOES TO DISCORD: what anybody paid. The channel is public,
   searchable and permanent, so it gets the song and the name and nothing
   else — a stricter rule than the site's own, deliberately.

   A HAND-ADDED REQUEST IS NOT ANNOUNCED. The post says a request came in
   and who asked; a moderator adding a song themselves is not that, and
   announcing it would credit a request to whoever was typed in the box. */
async function announceNew(env) {
  if (!discord.isConfigured(env)) return { posted: 0, error: null };

  const q = await readQueue(env);
  const pending = q.requests.filter(r => r.announced === false);
  if (!pending.length) return { posted: 0, error: null };

  let links;
  try {
    links = await linksFor(env, pending.map(r => ({
      song: r.song, message: r.tipMessage || '', listedUrl: r.listedUrl || '',
    })));
  } catch {
    links = new Map();
  }

  const rows = pending.map(r => ({
    song: r.song,
    by: r.by,
    url: (links.get(r.song) || {}).url || '',
  }));

  const res = await discord.post(env, discord.requestMessage(rows));
  /* Left unmarked on failure, so the next poll tries again. */
  if (!res.ok) return { posted: 0, error: res.reason };

  const ids = new Set(pending.map(r => r.id));
  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const qq = normalise(raw);
    let changed = false;
    for (const row of qq.requests) {
      if (!ids.has(row.id) || row.announced !== false) continue;
      row.announced = true;
      /* The tip note has done its job. Holding everyone's message in the
         queue for the rest of the stream is a copy nobody asked for. */
      delete row.tipMessage;
      delete row.listedUrl;
      changed = true;
    }
    return changed ? qq : undefined;
  });

  return { posted: rows.length, error: null };
}

/* ── APPLYING STREAMLABS TIPS ─────────────────────────────────────────
   Polled lazily, off the queue's own GET, rather than from a background
   worker. The page polls every few seconds while anyone has it open, which
   on a drum stream is the broadcaster at minimum, and streamlabs.js
   rate-limits the real call to one per POLL_MS however many pages are
   watching. Nothing polls while nobody is looking — and nothing needs to,
   because the donations endpoint returns recent history, so the first look
   catches up on everything missed.

   ORDER MATTERS: the queue is written FIRST and the tip marked applied
   second. A crash in between replays the tip, which is harmless (the
   request is already tipped and setting it again is a no-op) — whereas
   marking first and crashing would silently drop a tip somebody paid for.

   A tip that cannot be matched with certainty is NOT guessed at. It is
   parked on the queue for a moderator to assign, because bumping the wrong
   song both fails the person who paid and pushes somebody else down. */
async function applyTips(env, { force = false } = {}) {
  let poll;
  try {
    poll = await pollNewTips(env, { force });
  } catch {
    /* Streamlabs being down must never take the queue page down with it. */
    return { created: 0, parked: 0, error: 'unreachable' };
  }
  if (!poll.ok) return { created: 0, parked: 0, error: poll.reason || null };
  if (!poll.tips.length) return { created: 0, parked: 0, error: null };

  /* Oldest first, so tips land in the order they were paid rather than the
     newest-first order Streamlabs returns. */
  const incoming = poll.tips.slice().sort((a, b) => (a.at || 0) - (b.at || 0));
  const price = prices(env);
  const currency = expectedCurrency(env);
  const catalogue = await readCatalogue(env);

  /* Resolved BEFORE the mutate, because a lookup inside an advisory-locked
     read-modify-write holds the lock across network-ish waits. Only names
     that could plausibly be a Twitch login are looked up at all. */
  const linked = new Map();
  for (const tip of incoming) {
    if (linked.has(tip.name)) continue;
    linked.set(tip.name, await resolveTipper(env, tip.name));
  }

  let created = 0;
  let parked = 0;
  const handled = [];

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    let changed = false;

    for (const tip of incoming) {
      handled.push(tip.id);

      const park = (reason, extra) => {
        q.tips = [{
          id: tip.id, name: tip.name, message: tip.message,
          amount: tip.amount, currency: tip.currency, at: tip.at,
          reason, ...extra,
        }, ...q.tips.filter(t => t.id !== tip.id)].slice(0, MAX_LOOSE_TIPS);
        parked++;
        changed = true;
      };

      /* The song is whatever they wrote. No message, no song — and no
         guessing from the amount either. */
      const song = clean(tip.message, MAX_SONG);
      if (!song) { park('no-song'); continue; }

      /* A currency this cannot price is a currency it must not price. */
      if (String(tip.currency || '').toUpperCase() !== currency) {
        park('currency', { needed: null });
        continue;
      }

      /* Already waiting? Two people have now paid for one performance, and
         which of them goes without is not a decision code should make. */
      const dup = q.requests.find(r => sameSong(r.song, song));
      if (dup) { park('duplicate', { duplicateOf: dup.song }); continue; }

      /* On the list or not decides the price. */
      const listed = catalogueMatch(catalogue, song);
      const needed = listed ? price.listed : price.custom;
      if (tip.amount < needed) { park('underpaid', { needed, listed: !!listed }); continue; }

      if (q.requests.length >= MAX_PENDING) { park('queue-full', { needed }); continue; }

      /* Paid, priced and unique: it is a request. */
      const who = linked.get(tip.name);
      q.seq = (q.seq || 0) + 1;
      q.tipSeq = (q.tipSeq || 0) + 1;
      q.requests.push({
        id: 'dq_' + tip.id,
        /* The catalogue's spelling wins when it matched, so the queue reads
           consistently however the tipper typed it. */
        song: listed ? listed.song : song,
        note: '',
        by: who ? who.displayName : tip.name,
        /* Null unless the tip name resolved to a real account. Nothing is
           inferred from a near-miss: an unlinked request simply shows the
           name that was typed. */
        userId: who ? who.userId : null,
        at: tip.at || Date.now(),
        seq: q.seq,
        tipped: true,
        tipSeq: q.tipSeq,
        tip: { amount: tip.amount, currency: tip.currency, by: tip.name, listed: !!listed },
        /* Not yet posted to Discord. Set here rather than announced inside
           this mutate because posting is a network call and this is holding
           an advisory lock. */
        announced: false,
        /* Kept only until the announcement goes out: the tip message may
           contain a YouTube link the tipper chose, which beats anything a
           search would turn up. Cleared when announced, so the queue does
           not carry a copy of everyone's tip note around. */
        tipMessage: song === tip.message ? '' : clean(tip.message, MAX_SONG),
        listedUrl: listed ? (listed.url || '') : '',
      });
      created++;
      changed = true;
    }

    return changed ? q : undefined;
  });

  /* Second, deliberately. See the note above. */
  await markApplied(env, handled);

  return { created, parked, error: null };
}

async function readQueue(env) {
  return normalise(await env.MARKETPLACE.get(QUEUE_KEY, 'json'));
}

/* ── GET ─────────────────────────────────────────────────────────────
   The whole queue, plus what THIS viewer is allowed to do with it. The
   page needs `mine` to show a cancel button and `canModerate` to show the
   controls; working that out here means the page never has to guess. */
export async function onRequestGet(context) {
  const { request, env } = context;
  const session = getSession(request);

  /* Tips are pulled in before the queue is read, so a tip that landed since
     the last poll is already reflected in the order returned by this very
     call rather than showing up one poll later. Rate-limited inside
     streamlabs.js; a failure there is swallowed and the queue still renders. */
  const tipState = await applyTips(env);

  /* After the tips, because a tip queued a moment ago should go out in the
     same pass rather than waiting for the next one. Its own failures are
     swallowed the same way: Discord being down cannot stop the queue from
     rendering. */
  let announced = { posted: 0, error: null };
  try { announced = await announceNew(env); } catch { announced = { posted: 0, error: 'failed' }; }

  const q = await readQueue(env);
  const catalogue = await readCatalogue(env);

  const list = ordered(q.requests);
  const rows = list.map((r, i) => publicRow(r, i + 1));

  const uid = session && session.user_id;
  const mine = uid ? list.filter(r => r.userId === uid).map(r => r.id) : [];
  const mod = !!session && (isBroadcaster(env, session) || await isModerator(env, session));

  return json({
    open: q.open,
    nowPlaying: q.nowPlaying ? publicRow(q.nowPlaying, 0) : null,
    requests: rows,
    history: q.history.slice(0, MAX_HISTORY).map(r => publicRow(r, 0)),
    /* Which of these are theirs, so a viewer can see their own request in
       the list. Only ever set for a tip whose name resolved to their
       account — there is nothing to cancel and nothing to act on. */
    mine,
    counts: { pending: rows.length, max: MAX_PENDING },
    /* PUBLIC, AND IT HAS TO BE. Nobody can decide what to tip without
       seeing the prices and which songs are on the cheaper list. */
    prices: prices(env),
    currency: expectedCurrency(env),
    catalogue: catalogue.songs.map(x => ({ id: x.id, song: x.song, url: x.url || '' })),
    canModerate: mod,
    /* MODERATORS ONLY, all of it. A parked tip carries the tipper's name,
       their note and what they paid; none of that is the queue's business
       to broadcast. An ordinary viewer gets no `tips` key at all, not an
       empty one, so there is nothing to read either way. */
    ...(mod ? {
      tips: q.tips.slice(0, MAX_LOOSE_TIPS),
      streamlabs: {
        connected: await isConnected(env),
        error: tipState.error,
        lastCreated: tipState.created,
      },
      discord: {
        configured: discord.isConfigured(env),
        error: announced.error,
        lastPosted: announced.posted,
      },
    } : {}),
  });
}

/* ── POST ────────────────────────────────────────────────────────────── */
export async function onRequestPost(context) {
  const { request, env } = context;
  const session = getSession(request);
  if (!session || !session.user_id) return json({ error: 'Sign in with Twitch first.' }, 401);

  /* A guest id lives in one browser's localStorage. A queue entry has to be
     traceable back to a person who can be told their song is up, and a guest
     cannot be — so guests read the queue but do not join it. */
  if (String(session.user_id).startsWith('guest_')) {
    return json({ error: 'Guest accounts cannot queue a request. Log in with Twitch.' }, 403);
  }

  let body = {};
  try { body = await request.json(); } catch { /* an empty body falls through to the action check */ }
  const action = String(body.action || '');

  const mod = isBroadcaster(env, session) || await isModerator(env, session);
  /* 'request' IS A MODERATOR ACTION NOW. A request is something somebody
     paid for, so it arrives from a Streamlabs tip, not from a form a viewer
     fills in. What remains is the broadcaster adding a song by hand - from a
     tip that landed oddly, or because he simply wants to play one. */
  const MOD_ACTIONS = new Set(['request', 'open', 'close', 'play', 'done', 'skip', 'remove',
    'tip', 'untip', 'clear', 'assign-tip', 'drop-tip', 'refresh-tips',
    'catalogue-add', 'catalogue-remove']);
  if (MOD_ACTIONS.has(action) && !mod) return json({ error: 'Moderators only.' }, 403);

  switch (action) {
    case 'request':  return addRequest(env, session, body);
    case 'open':     return setOpen(env, true);
    case 'close':    return setOpen(env, false);
    case 'play':     return playNext(env, body);
    case 'done':     return finishPlaying(env, 'played');
    case 'skip':     return finishPlaying(env, 'skipped');
    case 'remove':   return removeRow(env, body);
    case 'tip':      return setTipped(env, body, true);
    case 'untip':    return setTipped(env, body, false);
    case 'clear':    return clearQueue(env, body);
    case 'assign-tip':   return assignTip(env, body);
    case 'drop-tip':     return dropTip(env, body);
    case 'refresh-tips': return refreshTips(env);
    case 'catalogue-add':    return catalogueAdd(env, body);
    case 'catalogue-remove': return catalogueRemove(env, body);
    default:         return json({ error: 'Unknown action.' }, 400);
  }
}

async function addRequest(env, session, body) {
  const song = clean(body.song, MAX_SONG);
  const note = clean(body.note, MAX_NOTE);
  if (song.length < 2) return json({ error: 'Give the song a name.' }, 400);

  let outcome = null;

  /* EVERY CHECK IS INSIDE THE MUTATE. The queue-full test, the per-user cap
     and the append are one atomic step; split across two calls, two tabs
     both pass a cap that only had room for one. */
  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);

    if (!q.open) { outcome = { error: 'The request queue is closed right now.', status: 409 }; return undefined; }
    if (q.requests.length >= MAX_PENDING) { outcome = { error: 'The queue is full. Try again once a few have been played.', status: 409 }; return undefined; }

    /* A duplicate of a song already waiting is refused rather than queued
       twice — that is nearly always a double-submit, and a second copy
       pushes somebody else down for nothing. Compared by WORDS, so the same
       song typed two ways is still the same song. */
    const dupe = q.requests.some(r => sameSong(r.song, song));
    if (dupe) { outcome = { error: 'That song is already in the queue.', status: 409 }; return undefined; }

    const seq = (q.seq || 0) + 1;
    const row = {
      id: 'dr_' + seq + '_' + Math.random().toString(36).slice(2, 8),
      seq,
      song,
      note,
      /* Whoever the moderator says it is for, falling back to their own
         name. A hand-added row carries no tip record, because no tip was
         read for it — `tipped` says whether it jumps the queue, and the
         moderator decides that. */
      by: clean(body.by, 80) || session.display_name || 'Someone',
      userId: null,
      tipped: !!body.tipped,
      tipSeq: body.tipped ? (q.tipSeq = (q.tipSeq || 0) + 1) : undefined,
      at: Date.now(),
    };
    q.seq = seq;
    q.requests.push(row);
    outcome = { ok: true, id: row.id };
    return q;
  });

  if (outcome && outcome.error) return json({ error: outcome.error }, outcome.status || 400);
  return json({ ok: true, id: outcome && outcome.id });
}

async function setOpen(env, open) {
  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    if (q.open === open) return undefined;
    q.open = open;
    return q;
  });
  return json({ ok: true, open });
}

/* Pull the next request (or a named one) into nowPlaying. Whatever was
   playing is pushed to history first, so starting a song never silently
   loses the record of the one before it. */
async function playNext(env, body) {
  const id = body.id ? String(body.id) : null;
  let started = null;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const list = ordered(q.requests);
    const row = id ? list.find(r => r.id === id) : list[0];
    if (!row) return undefined;

    if (q.nowPlaying) q.history.unshift({ ...q.nowPlaying, outcome: 'played', endedAt: Date.now() });
    q.requests = q.requests.filter(r => r.id !== row.id);
    q.nowPlaying = { ...row, startedAt: Date.now() };
    q.history = q.history.slice(0, MAX_HISTORY);
    started = row.id;
    return q;
  });

  if (!started) return json({ error: 'Nothing left to play.' }, 404);
  return json({ ok: true, id: started });
}

async function finishPlaying(env, outcome) {
  let done = false;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    if (!q.nowPlaying) return undefined;
    q.history.unshift({ ...q.nowPlaying, outcome, endedAt: Date.now() });
    q.history = q.history.slice(0, MAX_HISTORY);
    q.nowPlaying = null;
    done = true;
    return q;
  });

  if (!done) return json({ error: 'Nothing is playing.' }, 404);
  return json({ ok: true });
}

async function removeRow(env, body) {
  const id = String(body.id || '');
  let found = false;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const i = q.requests.findIndex(r => r.id === id);
    if (i < 0) return undefined;
    q.requests.splice(i, 1);
    found = true;
    return q;
  });

  if (!found) return json({ error: 'No such request.' }, 404);
  return json({ ok: true });
}

/* Mark a request as tipped, which moves it ahead of the untipped ones. Set
   by a moderator from their Streamlabs alerts — see the header on why no
   money touches this file. */
async function setTipped(env, body, tipped) {
  const id = String(body.id || '');
  let found = false;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const row = q.requests.find(r => r.id === id);
    if (!row || !!row.tipped === tipped) return undefined;
    row.tipped = tipped;
    /* Stamp WHEN it was tipped, so it queues behind tips already standing
       rather than being re-sorted in among them by its ask order. */
    if (tipped) { q.tipSeq = (q.tipSeq || 0) + 1; row.tipSeq = q.tipSeq; }
    else { delete row.tipSeq; }
    found = true;
    return q;
  });

  if (!found) return json({ error: 'No such request, or it is already in that state.' }, 404);
  return json({ ok: true, tipped });
}

/* Empty the pending list. History and whatever is playing are left alone:
   clearing the queue at the end of a stream should not erase the record of
   what was played during it. */
async function clearQueue(env, body) {
  const alsoHistory = !!body.history;
  let removed = 0;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    removed = q.requests.length;
    if (!removed && !alsoHistory) return undefined;
    q.requests = [];
    if (alsoHistory) q.history = [];
    return q;
  });

  return json({ ok: true, removed });
}

/* ── UNMATCHED TIPS ───────────────────────────────────────────────────
   A tip streamlabs.js could not tie to a request with certainty. The
   moderator says which song it was for, and it is applied exactly as a
   matched one would have been. */
async function assignTip(env, body) {
  const tipId = String(body.tipId || '');
  /* The moderator may correct the title — the tipper wrote it in a hurry, or
     wrapped it in a sentence. Falls back to the tip's own message. */
  const override = clean(body.song, MAX_SONG);
  let outcome = null;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const tip = q.tips.find(t => t.id === tipId);
    if (!tip) { outcome = { error: 'No such tip.', status: 404 }; return undefined; }

    const song = override || clean(tip.message, MAX_SONG);
    if (song.length < 2) {
      outcome = { error: 'Give the song a name.', status: 400 };
      return undefined;
    }
    if (q.requests.length >= MAX_PENDING) {
      outcome = { error: 'The queue is full.', status: 409 };
      return undefined;
    }
    /* Placing it onto a song already waiting would charge one performance
       twice over again, which is what parked it in the first place. */
    if (q.requests.some(r => sameSong(r.song, song))) {
      outcome = { error: 'That song is already in the queue.', status: 409 };
      return undefined;
    }

    q.seq = (q.seq || 0) + 1;
    q.tipSeq = (q.tipSeq || 0) + 1;
    q.requests.push({
      id: 'dq_' + tip.id,
      song,
      note: '',
      by: tip.name || 'Someone',
      /* Not linked to an account. The tip was placed by hand precisely
         because something about it was unclear; guessing at whose it is
         would be the one inference this is built to avoid. */
      userId: null,
      at: tip.at || Date.now(),
      seq: q.seq,
      tipped: true,
      tipSeq: q.tipSeq,
      tip: { amount: tip.amount, currency: tip.currency, by: tip.name, placed: true },
    });
    q.tips = q.tips.filter(t => t.id !== tipId);
    outcome = { ok: true };
    return q;
  });

  if (outcome && outcome.error) return json({ error: outcome.error }, outcome.status);
  return json({ ok: true });
}

/* Clear a tip off the unmatched list without applying it - a tip that was
   not about the queue at all. It stays recorded as applied in the Streamlabs
   cursor, so dropping it does not make it come back on the next poll. */
async function dropTip(env, body) {
  const tipId = String(body.tipId || '');
  let found = false;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    if (!q.tips.some(t => t.id === tipId)) return undefined;
    q.tips = q.tips.filter(t => t.id !== tipId);
    found = true;
    return q;
  });

  if (!found) return json({ error: 'No such tip.' }, 404);
  return json({ ok: true });
}

/* Poll Streamlabs now rather than waiting out the rate limit - for when the
   broadcaster can see a tip in their alerts and wants it in the queue. */
async function refreshTips(env) {
  const res = await applyTips(env, { force: true });
  return json({ ok: !res.error, ...res });
}

/* ── EDITING THE $6 LIST ──────────────────────────────────
   Kept in storage rather than a file so PhantomACE can add a song he has
   just learned without waiting on a deploy. */
async function catalogueAdd(env, body) {
  const song = clean(body.song, MAX_SONG);
  if (song.length < 2) return json({ error: 'Give the song a name.' }, 400);

  /* An optional YouTube link: the arrangement PhantomACE actually plays,
     rather than whatever a search would turn up. Stored as a canonical
     watch URL from the id, so a link pasted with tracking parameters or
     from the shortener is not kept verbatim. Anything that is not a
     YouTube link is dropped rather than refused — the song is the point
     and a bad link should not block adding it. */
  const videoId = idFromText(body.url);
  const url = videoId ? watchUrl(videoId) : '';
  let outcome = null;

  await env.MARKETPLACE.mutate(CATALOGUE_KEY, (raw) => {
    const c = normaliseCatalogue(raw);
    if (c.songs.length >= MAX_CATALOGUE) {
      outcome = { error: 'The list is full.', status: 409 };
      return undefined;
    }
    if (c.songs.some(x => sameSong(x.song, song))) {
      outcome = { error: 'That song is already on the list.', status: 409 };
      return undefined;
    }
    c.seq = (c.seq || 0) + 1;
    c.songs.push({ id: 'cat_' + c.seq, song, url, at: Date.now() });
    outcome = { ok: true };
    return c;
  });

  if (outcome && outcome.error) return json({ error: outcome.error }, outcome.status);
  return json({ ok: true });
}

async function catalogueRemove(env, body) {
  const id = String(body.id || '');
  let found = false;

  await env.MARKETPLACE.mutate(CATALOGUE_KEY, (raw) => {
    const c = normaliseCatalogue(raw);
    if (!c.songs.some(x => x.id === id)) return undefined;
    c.songs = c.songs.filter(x => x.id !== id);
    found = true;
    return c;
  });

  /* Removing a song does NOT touch anything already queued at the listed
     price. Somebody paid $6 under the list as it stood; re-pricing their
     request after the fact would be changing the deal retroactively. */
  if (!found) return json({ error: 'Not on the list.' }, 404);
  return json({ ok: true });
}
