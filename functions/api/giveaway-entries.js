/* ══════════════════════════════════════════════
   DROP CODES — the codes that pay out Sigils

   WHAT THIS IS NOW. A code is posted in chat, anyone has five minutes to
   claim it, and claiming pays Sigils. That is the whole of it.

   WHAT IT USED TO BE, and why the file still has this name: it also owned a
   monthly giveaway ENTRY ledger (gwe_), a weighted end-of-month draw, and a
   free alternate method of entry. The monthly giveaway has been stood down,
   so all three are gone — a draw nobody runs is not a feature, it is a
   mechanism quietly accumulating rows. What remains is the part that still
   does something: the codes, the prize handoff, and the live feed of what is
   currently claimable.

   The gwe_ rows people earned are converted to Sigils 1:1 by
   server/scripts/convert-entries-to-sigils.js rather than being abandoned.

   REQUIRES the self-hosted server — mutate() does not exist on a Cloudflare
   KV binding.
   ══════════════════════════════════════════════ */

const COOKIE_NAME = 'pham_session';
const DROP_PREFIX = 'gwc_';

/** Codes are claimable for five minutes from the drop. */
export const DROP_WINDOW_SECONDS = 300;

/* A GIVEAWAY PRIZE IS NOT A DROP, AND ITS WINDOW SAYS SO.
   A dropped code is a race — five minutes, first come. A prize code belongs
   to exactly one person who has already won it, so there is nobody to race
   and no reason for it to expire while they are asleep. Seven days is long
   enough to survive a weekend away and short enough that the row does not
   live for ever. */
export const PRIZE_WINDOW_SECONDS = 7 * 86400;

const PRIZE_PREFIX = 'gwp_';

export function prizeKey(userId) {
  return `${PRIZE_PREFIX}${userId}`;
}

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

export function dropKey(code) {
  return `${DROP_PREFIX}${String(code).trim().toUpperCase()}`;
}

/* WHAT A RARITY IS WORTH now lives in sigils.js, beside the purse the numbers
   land in — re-exported here ONLY because this file is where it used to live
   and the drop machinery below still quotes it. Import it from sigils.js in
   anything new; there is one table, and this is a signpost to it. */
export { SIGILS_BY_RARITY, sigilsForRarity } from './sigils.js';

/**
 * Register a code that has just been dropped in chat, making it claimable
 * for DROP_WINDOW_SECONDS.
 *
 * The five-minute limit is enforced by the row's own expiry, not by a
 * comparison in a handler: kv.js filters expired rows out of every read, so
 * a late claim finds nothing rather than relying on someone remembering to
 * check a timestamp.
 */
export async function registerDropCode(env, code, tier, entries, opts = {}) {
  if (!code) return null;

  /* `lockedTo` turns a public code into one person's property. It is the
     whole of what "user locked" means: the code is still an ordinary row in
     the same family, claimed through the same endpoint, but redeemDropCode
     refuses everyone else — so a winner reading their code out on stream, or
     pasting it into the wrong window, loses nothing.

     A locked code never reaches the live-drop feed, which would otherwise
     publish a code nobody but the winner may use. */
  const lockedTo = opts.lockedTo ? String(opts.lockedTo) : null;
  const ttl = Math.max(60, Math.floor(Number(opts.ttlSeconds) || DROP_WINDOW_SECONDS));

  const record = {
    code: String(code).trim().toUpperCase(),
    tier: tier || 'common',
    entries: Math.floor(Number(entries) || 0),
    droppedAt: Date.now(),
    expiresAt: Date.now() + ttl * 1000,
    lockedTo,
    redeemedBy: [],
  };
  await env.MARKETPLACE.put(dropKey(record.code), JSON.stringify(record), {
    expirationTtl: ttl,
  });

  /* Every entry-code drop flows through here, so this is the one place that
     sees all of them — hype train, panel button and !drop alike. */
  if (opts.announce !== false && !lockedTo) {
    await recordLiveDrop(env, {
      kind: 'entries',
      code: record.code,
      rarity: record.tier,
      entries: record.entries,
      source: opts.source || 'manual',
      level: opts.level || null,
      expiresAt: record.expiresAt,
      redeemPath: '/sigils',
    });
  }

  return record;
}

/**
 * Hand a won prize code to one viewer.
 *
 * Two rows, deliberately. The drop row is keyed by the CODE and is what
 * redeemDropCode checks; this one is keyed by the WINNER, so the giveaway
 * page can show someone their prize without them having to know the code
 * first. A whisper that never arrives — Twitch drops whispers from accounts
 * a viewer has never messaged — then costs nothing.
 */
export async function recordPrize(env, userId, prize) {
  if (!userId) return null;
  const rec = {
    userId: String(userId),
    code: String(prize.code || '').trim().toUpperCase(),
    tier: prize.tier || 'common',
    entries: Math.floor(Number(prize.entries) || 0),
    wonAt: Date.now(),
    expiresAt: Date.now() + PRIZE_WINDOW_SECONDS * 1000,
  };
  await env.MARKETPLACE.put(prizeKey(rec.userId), JSON.stringify(rec), {
    expirationTtl: PRIZE_WINDOW_SECONDS,
  });
  return rec;
}

/** The winner's prize, with whether it has been claimed yet. */
export async function getPrize(env, userId) {
  if (!userId) return null;
  const rec = await env.MARKETPLACE.get(prizeKey(userId), 'json');
  if (!rec || !rec.code) return null;

  /* Claimed-ness lives on the DROP row, not here, so a claim made by typing
     the code into the box shows up on this card too — one fact, one place.
     A missing drop row means the code has outlived its window, which reads
     the same way to the viewer as claimed: there is nothing left to do. */
  const drop = await env.MARKETPLACE.get(dropKey(rec.code), 'json');
  const claimed = !drop || (drop.redeemedBy || []).includes(String(userId));
  return { ...rec, claimed };
}

/* ══════════════════════════════════════════════
   THE LIVE DROP FEED

   One list of every code currently claimable, whatever dropped it.

   Before this, the site read hype_train_drops — written ONLY by
   hype-train.js. A code dropped from the panel or by !drop was registered as
   claimable and posted to chat, and appeared nowhere on the site at all:
   anyone who had tabbed away, scrolled past, or was reading the giveaway
   page in another window never saw it existed.

   Worse, hype-train.js DELETED that key when a train ended, so a code
   dropped at level 20 stayed claimable for its full five minutes while
   vanishing from the page the instant the train finished. The claim window
   and the display window disagreed.

   Entries here carry their own expiresAt and are pruned on write, so
   nothing else's lifecycle can clear a code that is still good.
   ══════════════════════════════════════════════ */

const LIVE_DROPS_KEY = 'live_drops';
const LIVE_DROPS_MAX = 40;

export async function recordLiveDrop(env, entry) {
  if (!entry || !entry.code) return;
  const now = Date.now();

  /* The overlay alert is raised here rather than at each call site, for the
     same reason the feed itself is: this is the single point every drop
     passes through, so nothing can be added later that reaches chat without
     reaching the screen. */
  /* overlayAlert:false suppresses only the on-screen "claim the code" card,
     not the chat message or the live-drops feed below. Dino egg drops use this
     — they have their own egg-video alert, so the standard drop card would be a
     duplicate. Every other drop keeps its card (default on). */
  if (entry.overlayAlert !== false) {
    const { pushOverlayEvent } = await import('./overlay/events.js');
    await pushOverlayEvent(env, {
      type: 'drop',
      kind: entry.kind,
      code: entry.code,
      rarity: entry.rarity,
      entries: entry.entries || null,
      itemName: entry.itemName || null,
      source: entry.source,
      level: entry.level || null,
      redeemPath: entry.redeemPath,
      expiresAt: entry.expiresAt,
    });
  }
  await env.MARKETPLACE.mutate(LIVE_DROPS_KEY, (current) => {
    const list = current && Array.isArray(current.drops) ? current.drops : [];
    /* Prune by each entry's OWN expiry, never by an external event. */
    const live = list.filter(d => d && d.expiresAt > now && d.code !== entry.code);
    live.push({ ...entry, at: now });
    return { drops: live.slice(-LIVE_DROPS_MAX) };
  });
}

/** Everything still inside its claim window, newest first. */
export async function getLiveDrops(env) {
  const rec = await env.MARKETPLACE.get(LIVE_DROPS_KEY, 'json');
  const now = Date.now();
  return (rec && Array.isArray(rec.drops) ? rec.drops : [])
    .filter(d => d && d.expiresAt > now)
    .sort((a, b) => b.at - a.at);
}

/**
 * Claim a dropped code for one user.
 *
 * @returns {Promise<{ok: true, entries: number, total: number, tier: string}
 *                 | {ok: false, reason: 'unknown'|'already'|'locked'}>}
 */
export async function redeemDropCode(env, userId, username, code) {
  const key = dropKey(code);

  /* An expired code is filtered out by the read, so 'unknown' covers both
     "never existed" and "the five minutes are up". Deliberately the same
     answer for both: distinguishing them tells someone probing which codes
     were real. */
  const existing = await env.MARKETPLACE.get(key, 'json');
  if (!existing) return { ok: false, reason: 'unknown' };
  if ((existing.redeemedBy || []).includes(String(userId))) {
    return { ok: false, reason: 'already' };
  }
  /* A prize code belongs to the person who won it. Answered distinctly from
     'unknown' on purpose: this code IS real and its owner can see it on
     their own page, so pretending it does not exist would be a lie they
     could disprove in one click. */
  if (existing.lockedTo && String(existing.lockedTo) !== String(userId)) {
    return { ok: false, reason: 'locked' };
  }

  let claimed = false;
  let tier = existing.tier;
  let entries = existing.entries;

  await env.MARKETPLACE.mutate(key, (current) => {
    if (!current) return undefined;
    const list = current.redeemedBy || [];
    if (list.includes(String(userId))) return undefined;   // lost the race
    if (current.lockedTo && String(current.lockedTo) !== String(userId)) return undefined;
    claimed = true;
    tier = current.tier;
    entries = current.entries;
    return { ...current, redeemedBy: [...list, String(userId)] };
  });

  if (!claimed) return { ok: false, reason: 'already' };

  /* A dropped code pays SIGILS now, not a monthly giveaway entry. The drop
     machinery around it is unchanged — the code, the five-minute window, the
     chat post and the overlay card are all still what they were; only what
     lands in the viewer's account at the end of it changed. */
  const { addSigils } = await import('./sigils.js');
  const total = await addSigils(env, userId, username, entries, `drop:${tier}`);
  return { ok: true, entries, total, tier };
}

/**
 * What the Sigils page shows about CODES: everything claimable right now,
 * and the viewer's own unclaimed prize if they have one.
 *
 * The balance is NOT here — that is /api/sigils, which owns the purse. Two
 * endpoints rather than one because the drop feed is public and changes every
 * few seconds, while a purse is private and changes when the viewer does
 * something.
 */
export async function getDropSummary(env, session) {
  return {
    loggedIn: !!session,
    drops: await getLiveDrops(env),
    prize: session ? await getPrize(env, session.user_id) : null,
  };
}

/* ── GET — claimable codes and your prize ────── */

export async function onRequestGet(context) {
  const { env, request } = context;
  return json(await getDropSummary(env, getSession(request)));
}

/* ── POST — redeem a dropped code ─────────────── */

export async function onRequestPost(context) {
  const { env, request } = context;
  const session = getSession(request);

  /* Login is required, by design: Sigils have to belong to an account to be
     worth anything. The page gates on this too, but the check lives here so
     it cannot be bypassed by calling the API directly. */
  if (!session || !session.user_id) {
    return json({ error: 'Log in with Twitch to claim Sigils.' }, 401);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }

  const code = (body && body.code ? String(body.code) : '').trim().toUpperCase();
  if (!code) return json({ error: 'No code provided' }, 400);

  const result = await redeemDropCode(env, session.user_id, session.display_name, code);

  if (!result.ok) {
    if (result.reason === 'already') {
      return json({ error: 'You have already claimed this code.' }, 409);
    }
    if (result.reason === 'locked') {
      return json({ error: 'That code was won as a prize and only its winner can claim it.' }, 403);
    }
    return json({ error: 'That code is not valid, or the 5 minutes are up.' }, 404);
  }

  return json({
    success: true,
    /* `sigils` is what this pays; `entries` is kept beside it for one release
       so a cached copy of the old page still renders a number instead of
       "undefined Sigils" while people's browsers catch up. */
    sigils: result.entries,
    entries: result.entries,
    tier: result.tier,
    balance: result.total,
  });
}
