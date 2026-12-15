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
import { pollNewTips, markApplied, matchTip, isConnected } from './streamlabs.js';

export const QUEUE_KEY = 'drum_queue';

/* The caps. MAX_PENDING is the whole queue; past it the queue answers "full"
   rather than silently dropping, so the viewer knows. MAX_PER_USER is how
   many a single person may have waiting at once. */
export const MAX_PENDING = 60;
export const MAX_PER_USER = 2;
export const MAX_HISTORY = 40;
/* Tips that arrived but could not be matched to a request with certainty.
   They sit here for a moderator to assign, and are capped for the same
   reason everything else is: this row is written on a timer. */
export const MAX_LOOSE_TIPS = 20;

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
    return { applied: 0, loose: 0, error: 'unreachable' };
  }
  if (!poll.ok) return { applied: 0, loose: 0, error: poll.reason || null };
  if (!poll.tips.length) return { applied: 0, loose: 0, error: null };

  /* Oldest first, so two tips for the same queue land in the order they
     were paid rather than the newest-first order Streamlabs returns. */
  const incoming = poll.tips.slice().sort((a, b) => (a.at || 0) - (b.at || 0));
  const minimum = Number(env.STREAMLABS_MIN_TIP) || 0;

  let applied = 0;
  let loose = 0;
  const handled = [];

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    let changed = false;

    for (const tip of incoming) {
      handled.push(tip.id);

      /* Under the threshold still counts as dealt with — it is recorded so
         it cannot come back, but it buys nothing. */
      if (tip.amount < minimum) continue;

      const hit = matchTip(tip, q.requests);
      if (hit) {
        const row = q.requests.find(r => r.id === hit.request.id);
        if (row && !row.tipped) {
          row.tipped = true;
          q.tipSeq = (q.tipSeq || 0) + 1;
          row.tipSeq = q.tipSeq;
          /* Amount and currency are kept for moderators only - publicRow
             never ships them. See the note there. */
          row.tip = { amount: tip.amount, currency: tip.currency, by: tip.name, how: hit.how };
          applied++;
          changed = true;
        }
        continue;
      }

      /* Unmatched: park it, newest first, capped. */
      q.tips = [{
        id: tip.id, name: tip.name, message: tip.message,
        amount: tip.amount, currency: tip.currency, at: tip.at,
      }, ...q.tips.filter(t => t.id !== tip.id)].slice(0, MAX_LOOSE_TIPS);
      loose++;
      changed = true;
    }

    return changed ? q : undefined;
  });

  /* Second, deliberately. See the note above. */
  await markApplied(env, handled);

  return { applied, loose, error: null };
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

  const q = await readQueue(env);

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
    mine,
    counts: { pending: rows.length, max: MAX_PENDING, perUser: MAX_PER_USER },
    canRequest: !!uid && !String(uid).startsWith('guest_'),
    canModerate: mod,
    /* MODERATORS ONLY, all of it. An unmatched tip carries the tipper's
       name, their note and what they paid; none of that is the queue's
       business to broadcast. An ordinary viewer gets no `tips` key at all,
       not an empty one, so there is nothing to read either way. */
    ...(mod ? {
      tips: q.tips.slice(0, MAX_LOOSE_TIPS),
      streamlabs: {
        connected: await isConnected(env),
        error: tipState.error,
        lastApplied: tipState.applied,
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
  const MOD_ACTIONS = new Set(['open', 'close', 'play', 'done', 'skip', 'remove', 'tip', 'untip', 'clear',
    'assign-tip', 'drop-tip', 'refresh-tips']);
  if (MOD_ACTIONS.has(action) && !mod) return json({ error: 'Moderators only.' }, 403);

  switch (action) {
    case 'request':  return addRequest(env, session, body);
    case 'cancel':   return cancelOwn(env, session, body);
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

    const own = q.requests.filter(r => r.userId === session.user_id).length;
    if (own >= MAX_PER_USER) {
      outcome = { error: `You already have ${own} in the queue. Wait for one to be played.`, status: 409 };
      return undefined;
    }

    /* A duplicate of a song already waiting is refused rather than queued
       twice — on a stream that is nearly always a double-submit, and a
       second copy pushes somebody else down for nothing. */
    const dupe = q.requests.some(r => r.song.toLowerCase() === song.toLowerCase());
    if (dupe) { outcome = { error: 'That song is already in the queue.', status: 409 }; return undefined; }

    const seq = (q.seq || 0) + 1;
    const row = {
      id: 'dr_' + seq + '_' + Math.random().toString(36).slice(2, 8),
      seq,
      song,
      note,
      by: session.display_name || 'Someone',
      userId: session.user_id,
      tipped: false,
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

async function cancelOwn(env, session, body) {
  const id = String(body.id || '');
  let found = false;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const i = q.requests.findIndex(r => r.id === id && r.userId === session.user_id);
    if (i < 0) return undefined;
    q.requests.splice(i, 1);
    found = true;
    return q;
  });

  if (!found) return json({ error: 'That request is not yours, or is no longer waiting.' }, 404);
  return json({ ok: true });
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
  const id = String(body.id || '');
  let outcome = null;

  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    const tip = q.tips.find(t => t.id === tipId);
    if (!tip) { outcome = { error: 'No such tip.', status: 404 }; return undefined; }
    const row = q.requests.find(r => r.id === id);
    if (!row) { outcome = { error: 'No such request.', status: 404 }; return undefined; }

    if (!row.tipped) {
      row.tipped = true;
      q.tipSeq = (q.tipSeq || 0) + 1;
      row.tipSeq = q.tipSeq;
    }
    /* Recorded even if it was already tipped: two people may tip the same
       song, and the second one still paid. */
    row.tip = { amount: tip.amount, currency: tip.currency, by: tip.name, how: 'assigned' };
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
