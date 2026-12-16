/* ══════════════════════════════════════════════
   STREAMLABS — reading tips, so a tipped drum request jumps the queue

   Library, not a route. Declared in server/router.js NON_ROUTE_MODULES —
   adding a file under functions/ without declaring it fails the boot.

   WHY REST POLLING AND NOT THE SOCKET API. Streamlabs offers both. The
   socket needs socket.io-client pinned to the 2.x line their sample uses,
   and this project has NO runtime dependencies at all — adding one, in an
   old major, to carry events that matter within half a minute is a bad
   trade. The socket token is itself obtained through the same OAuth dance,
   so the socket buys no setup simplicity either. Polling it is.

   NOTHING HERE TOUCHES MONEY. It reads a list of tips that have already
   happened. It cannot create, refund or move a payment, and the site never
   sees a card, an account or a payer's email (the donations endpoint does
   not return one). The money stays entirely inside Streamlabs; all this
   learns is "somebody tipped, here is the name and note they left".

   FOUR THINGS THE DOCS DO NOT SAY, each coded around rather than guessed:

     1. NO `expires_in`. The token response is documented as access_token,
        token_type and refresh_token, with no lifetime anywhere. So the
        access token is NOT refreshed on a timer — it is used until a call
        comes back 401, and refreshed then. That is correct for any
        lifetime, including one that changes later.

     2. REFRESH ROTATION IS UNDOCUMENTED. Whether a refresh returns a new
        refresh_token, and whether the old one dies, is not stated. So the
        new one is stored whenever the response carries it, and the old one
        is kept when it does not. Assuming either way risks locking the
        integration out until somebody re-authorises by hand.

     3. `after` IS UNDOCUMENTED. The endpoint takes an `after` donation id,
        but the docs never say whether it means newer or older, nor whether
        it is inclusive. Results are newest-first. Rather than depend on
        it, this asks for a page of recent tips and decides for itself what
        is new, by id. Slightly more data, no guessing.

     4. NO RATE LIMIT IS PUBLISHED. So this self-limits hard: one call every
        POLL_MS at most, no matter how many pages are open.

   THE TOKENS ARE SECRETS. They live in `streamlabs_tokens` and must never
   be logged, returned by a route, or put in an error message. The only
   thing any caller gets back from here is tips.
   ══════════════════════════════════════════════ */

const API = 'https://streamlabs.com/api/v2.0';

export const TOKENS_KEY = 'streamlabs_tokens';
export const CURSOR_KEY = 'streamlabs_cursor';

/* At most one call to Streamlabs this often, however many pages are open.
   The queue page polls every 4s and the broadcaster's panel alongside it;
   without this that would be two calls a second to somebody else's API. */
export const POLL_MS = 15000;

/* How many recent tips to read. Generous because it is also the catch-up
   window: nothing polls while no one has the queue open, so this has to
   cover a stretch of unwatched stream. Tips are tiny. */
const PAGE_SIZE = 100;

/* Ids of tips already applied. Bounded — this row is written on every poll
   that finds something, and an unbounded list is the failure that takes a
   key down weeks later. Comfortably more than PAGE_SIZE so nothing is
   forgotten while it could still come back in a page. */
const SEEN_CAP = 400;

export function blankCursor() {
  return { seen: [], checkedAt: 0, lastError: null };
}

function normaliseCursor(c) {
  const b = blankCursor();
  if (!c || typeof c !== 'object') return b;
  return {
    seen: Array.isArray(c.seen) ? c.seen.map(String).slice(0, SEEN_CAP) : [],
    checkedAt: Number(c.checkedAt) || 0,
    lastError: c.lastError || null,
  };
}

/** Is Streamlabs connected at all? Cheap, and leaks nothing. */
export async function isConnected(env) {
  const t = await env.MARKETPLACE.get(TOKENS_KEY, 'json');
  return !!(t && t.accessToken);
}

/* ── Tokens ───────────────────────────────────────────────────────────── */

function tokenForm(env, extra) {
  const body = new URLSearchParams({
    client_id: env.STREAMLABS_CLIENT_ID || '',
    client_secret: env.STREAMLABS_CLIENT_SECRET || '',
    redirect_uri: env.STREAMLABS_REDIRECT_URI || '',
    ...extra,
  });
  return body;
}

/**
 * Exchange an authorization code for tokens and store them.
 *
 * Codes are one-time and expire after five minutes, so this is called
 * straight from the OAuth callback and never retried with the same code.
 */
export async function exchangeCode(env, code) {
  const res = await fetch(`${API}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenForm(env, { grant_type: 'authorization_code', code }),
  });
  if (!res.ok) {
    /* The body can echo the client_secret back in an error; never surface
       it. The status is all a caller needs to act on. */
    return { ok: false, status: res.status };
  }
  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) return { ok: false, status: 502 };

  await env.MARKETPLACE.put(TOKENS_KEY, JSON.stringify({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    updatedAt: Date.now(),
  }));
  return { ok: true };
}

/**
 * Swap the refresh token for a fresh access token.
 *
 * Returns the new access token, or null if there is nothing to refresh with
 * or Streamlabs refused — in which case the stored tokens are left ALONE
 * rather than cleared. A transient 500 must not log the broadcaster out of
 * an integration they would then have to re-authorise by hand.
 */
async function refresh(env) {
  const cur = await env.MARKETPLACE.get(TOKENS_KEY, 'json');
  if (!cur || !cur.refreshToken) return null;

  const res = await fetch(`${API}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenForm(env, { grant_type: 'refresh_token', refresh_token: cur.refreshToken }),
  });
  if (!res.ok) return null;

  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) return null;

  const next = {
    accessToken: data.access_token,
    /* Rotation is undocumented. Take a new refresh token when one comes
       back; keep the old one when none does. Dropping it on a response that
       simply omits it would lock the integration out. */
    refreshToken: data.refresh_token || cur.refreshToken,
    updatedAt: Date.now(),
  };
  await env.MARKETPLACE.put(TOKENS_KEY, JSON.stringify(next));
  return next.accessToken;
}

/* ── Reading tips ─────────────────────────────────────────────────────── */

async function getDonations(env, accessToken) {
  const url = `${API}/donations?limit=${PAGE_SIZE}`;
  return fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
}

/**
 * Recent tips, newest first, as {id, name, message, amount, currency, at}.
 *
 * Refreshes once on a 401 and retries — the only way to find out the token
 * died, since no expiry is published.
 */
export async function fetchRecentTips(env) {
  const stored = await env.MARKETPLACE.get(TOKENS_KEY, 'json');
  if (!stored || !stored.accessToken) return { ok: false, reason: 'not-connected', tips: [] };

  let res = await getDonations(env, stored.accessToken);
  if (res.status === 401) {
    const fresh = await refresh(env);
    if (!fresh) return { ok: false, reason: 'auth', tips: [] };
    res = await getDonations(env, fresh);
  }
  if (!res.ok) return { ok: false, reason: `http-${res.status}`, tips: [] };

  const body = await res.json().catch(() => null);
  const rows = body && Array.isArray(body.data) ? body.data : [];

  return {
    ok: true,
    reason: null,
    tips: rows.map(d => ({
      id: String(d.donation_id),
      name: String(d.name || '').slice(0, 80),
      message: String(d.message == null ? '' : d.message).slice(0, 300),
      amount: Number(d.amount) || 0,
      currency: String(d.currency || '').slice(0, 8),
      /* Documented as a string holding a Unix timestamp (seconds). */
      at: (Number(d.created_at) || 0) * 1000,
    })).filter(t => t.id && t.id !== 'undefined'),
  };
}

/**
 * The tips that have arrived since the last look.
 *
 * Rate-limited to one real call per POLL_MS, and the cursor of applied ids
 * is NOT advanced here — the caller marks them applied once it has acted,
 * so a crash between reading and applying replays the tip instead of
 * swallowing it. Losing a tip somebody paid for is the bad direction.
 */
export async function pollNewTips(env, { force = false } = {}) {
  const cursor = normaliseCursor(await env.MARKETPLACE.get(CURSOR_KEY, 'json'));
  const now = Date.now();
  if (!force && now - cursor.checkedAt < POLL_MS) {
    return { ok: true, fresh: false, tips: [], cursor };
  }

  const res = await fetchRecentTips(env);

  /* The check time advances even on failure, or a broken token means a
     call to Streamlabs on every single page poll. */
  const seen = new Set(cursor.seen);
  const next = { ...cursor, checkedAt: now, lastError: res.ok ? null : res.reason };
  await env.MARKETPLACE.put(CURSOR_KEY, JSON.stringify(next));

  if (!res.ok) return { ok: false, fresh: true, reason: res.reason, tips: [], cursor: next };

  /* FIRST RUN CLAIMS THE BACKLOG WITHOUT ACTING ON IT. Without this, the
     moment Streamlabs is connected every tip in recent history would be
     matched against the live queue and bump whatever happened to look
     similar. A connection must start from now. */
  if (!cursor.seen.length && !cursor.checkedAt) {
    await markApplied(env, res.tips.map(t => t.id));
    return { ok: true, fresh: true, tips: [], cursor: next, primed: res.tips.length };
  }

  return { ok: true, fresh: true, tips: res.tips.filter(t => !seen.has(t.id)), cursor: next };
}

/** Record tips as dealt with, so they are never applied twice. */
export async function markApplied(env, ids) {
  if (!ids || !ids.length) return;
  await env.MARKETPLACE.mutate(CURSOR_KEY, (cur) => {
    const c = normaliseCursor(cur);
    const seen = [...ids.map(String), ...c.seen];
    const deduped = [];
    const have = new Set();
    for (const id of seen) {
      if (have.has(id)) continue;
      have.add(id);
      deduped.push(id);
      if (deduped.length >= SEEN_CAP) break;
    }
    return { ...c, seen: deduped, checkedAt: c.checkedAt || Date.now() };
  });
}

/* ── Matching a tip to a request ──────────────────────────────────────── */

/* Comparison form: lowercase, accents folded, punctuation dropped, runs of
   space collapsed. "Bleed — Meshuggah!" and "bleed meshuggah" must match;
   people do not retype a song title exactly. */
export function norm(s) {
  return String(s == null ? '' : s)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/* Below this many characters a match means nothing — "yes" would match
   half the queue. */
const MIN_SONG_MATCH = 6;

function words(s) {
  return norm(s).split(' ').filter(Boolean);
}

/* Every word of `need` appears among `have`. WHOLE WORDS, not substrings:
   this is what stops a song called "Day" matching a tip that says "today",
   and it is why the filler people pad a tip with costs nothing.

   Substring matching was the first attempt and it failed the single most
   likely case. A request typed "American Idiot — Green Day" against a tip
   reading "American Idiot BY Green Day" does not contain it — one word in
   the middle, and the tip fell through to the name check, which only saves
   the tipper whose Streamlabs name matches their Twitch display name. Most
   do not. Comparing word sets lets a tip read like a sentence instead. */
function covers(have, need) {
  const bag = new Set(have);
  return need.length > 0 && need.every(w => bag.has(w));
}

/**
 * Which pending request a tip is for, or null when it cannot be told.
 *
 * DELIBERATELY REFUSES TO GUESS. A wrong match bumps a stranger's song and
 * quietly drops the one somebody paid for, which is worse than not matching
 * at all — an unmatched tip is still shown to moderators to assign by hand,
 * so nothing is lost by declining.
 *
 * Two ways to be sure, in order:
 *   1. the tip message names the song, and exactly one queued song matches
 *   2. the tipper's name is a queued requester's display name, and that
 *      person has exactly one request waiting
 */
export function matchTip(tip, requests) {
  const msg = norm(tip.message);
  if (msg) {
    const msgWords = words(tip.message);
    const hits = requests.filter((r) => {
      const song = norm(r.song);
      if (song.length < MIN_SONG_MATCH) return false;
      const songWords = words(r.song);

      /* The tip names the song, however it is padded: "play American Idiot
         by Green Day please" covers "American Idiot — Green Day". */
      if (covers(msgWords, songWords)) return true;

      /* Or the tip names PART of it — "American Idiot" against a request
         typed with the band as well, or "Green Day" when only one of their
         songs is queued. Length-guarded so a bare "day" or a "ty!" cannot
         reach in, and ambiguity still refuses below. */
      return msg.length >= MIN_SONG_MATCH && covers(songWords, msgWords);
    });
    /* Exactly one, or it is ambiguous and a human decides. */
    if (hits.length === 1) return { request: hits[0], how: 'message' };
    if (hits.length > 1) return null;
  }

  const who = norm(tip.name);
  if (who) {
    const theirs = requests.filter(r => norm(r.by) === who);
    if (theirs.length === 1) return { request: theirs[0], how: 'name' };
  }

  return null;
}
