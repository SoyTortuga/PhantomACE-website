/* ══════════════════════════════════════════════
   SIGILS — the site currency that replaced giveaway entries

   WHY THIS EXISTS. Every reward on the site used to mint a giveaway entry:
   a maze clear, a bingo win, a check-in streak, a Phamily Time tier, a
   dropped code. Those entries were only ever worth anything because a draw
   happened at the end of the month. With the monthly giveaway stood down,
   an entry became a number that nothing consumed — fifteen systems paying
   out into a dead ledger.

   A Sigil is what they pay out instead, and the difference that matters is
   that a Sigil is SPENT, not drawn. The viewer decides what it becomes. An
   entry was a lottery ticket you could only wait on.

   THREE DELIBERATE DIFFERENCES FROM THE ENTRY LEDGER

     1. NO MONTHLY RESET. gwe_ rows were keyed by month because the draw
        was monthly, so a balance was worthless the moment the month turned.
        A currency that deletes itself on the 1st cannot be saved toward
        anything, so sig_ is keyed by USER ALONE and persists.

     2. BALANCE AND LIFETIME ARE SEPARATE NUMBERS. `balance` is spendable
        and goes down; `earned` only ever goes up. Badges and milestones key
        off `earned`, so buying something never costs someone a badge they
        had already earned — which it would if progress read the balance.

     3. SPENDING CANNOT GO NEGATIVE, EVER, and the check is inside the same
        mutate() as the debit. Checking the balance and then debiting in two
        calls is the classic double-spend: two tabs, one balance, both pass
        the check. See spendSigils.

   The rarity table is carried over from the entry economy unchanged, so a
   mythic is still worth 25x a common and the drops the broadcaster already
   announces on stream kept their relative worth across the switch.
   ══════════════════════════════════════════════ */

const SIGIL_PREFIX = 'sig_';

/** Trimmed like the old ledger's: this is "where did these come from", not an audit log. */
const HISTORY_MAX = 50;

export function sigilKey(userId) {
  return `${SIGIL_PREFIX}${userId}`;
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

/* WHAT A RARITY IS WORTH, once, for the whole site.

   These are the old ENTRIES_BY_RARITY numbers moved across untouched. They
   are the same table the bot quotes in chat when a code drops and the same
   one the Phamily pass pays its tiers from; the reason it was centralised in
   the first place was that it had been written out four times and nothing
   made the copies agree. Frozen so a caller cannot edit the shared table by
   assigning to it. */
export const SIGILS_BY_RARITY = Object.freeze({
  common: 2,
  uncommon: 5,
  rare: 15,
  mythic: 50,
});

/** Sigils for a rarity, falling back to common for anything unrecognised. */
export function sigilsForRarity(rarity) {
  return SIGILS_BY_RARITY[rarity] || SIGILS_BY_RARITY.common;
}

function blankRow(userId, username) {
  return {
    userId: String(userId),
    username: username || '',
    balance: 0,
    earned: 0,
    spent: 0,
    history: [],
  };
}

/**
 * Grant Sigils to a user.
 *
 * Signature deliberately mirrors the addEntries() it replaced — (env, userId,
 * username, count, source) — so the fifteen call sites that pay out could be
 * switched without re-reading each one's argument order and getting one wrong.
 *
 * Under mutate() for the same reason the entry ledger was: when a code drops,
 * dozens of viewers claim within the same few seconds, and an unlocked
 * read-modify-write loses grants constantly rather than theoretically.
 *
 * @returns {Promise<number>} the user's new spendable balance
 */
export async function addSigils(env, userId, username, count, source) {
  const n = Math.floor(Number(count) || 0);
  if (!userId || n <= 0) return 0;

  let balance = 0;

  await env.MARKETPLACE.mutate(sigilKey(userId), (current) => {
    const rec = current && current.userId ? current : blankRow(userId, username);

    rec.balance = Number(rec.balance || 0) + n;
    rec.earned = Number(rec.earned || 0) + n;
    rec.username = username || rec.username || '';
    rec.history = [...(rec.history || []), { source, sigils: n, at: Date.now() }].slice(-HISTORY_MAX);

    balance = rec.balance;
    return rec;
  });

  return balance;
}

/**
 * Debit Sigils for a purchase.
 *
 * THE DOUBLE-SPEND GUARD IS THE POINT OF THIS FUNCTION. The affordability
 * check and the debit happen inside ONE mutate(), so two requests racing on
 * the same balance cannot both pass: the second sees the first's write. A
 * caller that reads getSigils() and then calls this is still safe, because
 * this re-checks — the earlier read is a courtesy for the UI, never the
 * control.
 *
 * `spent` is tracked alongside so a balance of zero can still be told apart
 * from an account that never earned anything.
 *
 * @returns {Promise<{ok: true, balance: number, spent: number}
 *                 | {ok: false, reason: 'insufficient', balance: number}>}
 */
export async function spendSigils(env, userId, count, reason) {
  const n = Math.floor(Number(count) || 0);
  if (!userId || n <= 0) return { ok: false, reason: 'insufficient', balance: 0 };

  let ok = false;
  let balance = 0;
  let spent = 0;

  await env.MARKETPLACE.mutate(sigilKey(userId), (current) => {
    const rec = current && current.userId ? current : blankRow(userId, '');

    balance = Number(rec.balance || 0);
    spent = Number(rec.spent || 0);
    if (balance < n) return undefined;              // not enough; write nothing

    rec.balance = balance - n;
    rec.spent = spent + n;
    rec.history = [...(rec.history || []), { source: reason || 'spend', sigils: -n, at: Date.now() }].slice(-HISTORY_MAX);

    ok = true;
    balance = rec.balance;
    spent = rec.spent;
    return rec;
  });

  return ok ? { ok: true, balance, spent } : { ok: false, reason: 'insufficient', balance };
}

/**
 * Give back Sigils taken by a spend that then failed.
 *
 * NOT addSigils. A refund is the reversal of a debit, not income: it restores
 * `balance` and unwinds `spent`, and leaves `earned` exactly where it was.
 * Refunding through addSigils instead would raise lifetime earnings, so a
 * purchase that FAILED would advance badge progress — paying someone for a
 * thing that did not happen.
 *
 * Best-effort by contract: the caller has already lost the item write, so
 * this returning false is the end of the road, not something to retry.
 *
 * @returns {Promise<boolean>} whether the refund was written
 */
export async function refundSigils(env, userId, count, reason) {
  const n = Math.floor(Number(count) || 0);
  if (!userId || n <= 0) return false;

  let done = false;

  await env.MARKETPLACE.mutate(sigilKey(userId), (current) => {
    const rec = current && current.userId ? current : blankRow(userId, '');

    rec.balance = Number(rec.balance || 0) + n;
    /* Never below zero: a refund of something this row has no record of
       spending would otherwise leave a negative `spent`. */
    rec.spent = Math.max(0, Number(rec.spent || 0) - n);
    rec.history = [...(rec.history || []), { source: reason || 'refund', sigils: n, refund: true, at: Date.now() }].slice(-HISTORY_MAX);

    done = true;
    return rec;
  });

  return done;
}

/**
 * One user's purse. Returns a zeroed row rather than null for somebody who
 * has never earned any, so every caller can read `.balance` without a guard.
 */
export async function getSigils(env, userId) {
  if (!userId) return blankRow('', '');
  const rec = await env.MARKETPLACE.get(sigilKey(userId), 'json');
  if (!rec || !rec.userId) return blankRow(userId, '');
  return {
    userId: String(rec.userId),
    username: rec.username || '',
    balance: Number(rec.balance || 0),
    earned: Number(rec.earned || 0),
    spent: Number(rec.spent || 0),
    history: Array.isArray(rec.history) ? rec.history : [],
  };
}

/* ── GET /api/sigils — the viewer's own purse ── */

export async function onRequestGet(context) {
  const { env, request } = context;
  const session = getSession(request);

  if (!session || !session.user_id) {
    return json({ loggedIn: false, balance: 0, earned: 0, spent: 0, history: [] });
  }

  const purse = await getSigils(env, session.user_id);
  return json({
    loggedIn: true,
    balance: purse.balance,
    earned: purse.earned,
    spent: purse.spent,
    /* Newest first, and capped below the stored 50 — the purse card shows a
       recent-activity list, not the whole history. */
    history: purse.history.slice(-15).reverse(),
  });
}
