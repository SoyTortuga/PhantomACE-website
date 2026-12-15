/* ══════════════════════════════════════════════
   THE SIGIL SHOP — what Sigils are actually for

   Without this, Sigils are a score with a better name. This is the sink: the
   decision a viewer makes about what their earnings become.

   THE HARD PART IS THAT A PURCHASE TOUCHES TWO ROWS. The debit lands on
   sig_{userId} and the grant on inv_{userId}, and nothing can hold both under
   one lock. So the order is deliberate:

     debit  ->  grant  ->  refund the debit if the grant did not happen

   Debiting first means a crash between the two costs the viewer Sigils and
   gives them nothing, which the refund then repairs. Granting first would
   mean a crash hands out free cosmetics, which it cannot repair, because the
   item is already in someone's inventory and visible to other people. Of the
   two failure modes only one is recoverable, so we fail into that one.

   This mirrors consumeConsumable/refundConsumable in inventory.js, and for
   the same reason its comment gives: losing the money AND the item is the one
   outcome worse than either failure alone.

   THE VAULT — past seasons, for people who were not here yet

   A themed cosmetic belongs to the Phamily Time pass of its month, and while
   that month is RUNNING it must stay pass-only: putting it in the shop would
   let someone buy this month's reward instead of earning it, which is the
   pass's whole point. Once the month CLOSES, the opposite is true — nobody
   can earn it ever again, so a viewer who joined in December has no path to
   October's banner at all. The vault is that path, at a surcharge, because
   the people who earned it watched for it.

   It is DERIVED from SEASON_THEMES rather than hand-listed, so a new theme
   month joins the vault by itself when it ends. See vaultCatalogue().

   WHAT IS DELIBERATELY NOT FOR SALE
     - `exclusive` (the gold tier), in the vault included. It exists to mean
       something could not be bought. Putting a price on it is the one change
       that would empty it.
     - The CURRENT month's theme — see above.
     - Anything with no art or CSS behind it. Every item below resolves to a
       variant that already renders — see js/cosmetic-variants.js, and the
       KNOWN_THEMES guard in vaultCatalogue(). A shop that sells invisible
       cosmetics is worse than a shop with fewer items.
   ══════════════════════════════════════════════ */

import { getSigils, spendSigils, refundSigils } from './sigils.js';
import { SEASON_THEMES } from './phamily-rewards.js';
import { KNOWN_THEMES } from './cosmetics.js';
import { monthKey } from './season-time.js';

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

function inventoryKey(userId) {
  return `inv_${userId}`;
}

/* WHAT A TIER COSTS, once.

   Anchored to what the site pays out: a mythic drop is 50 Sigils, a daily
   clear 2, a Phamily tier 2-50. An engaged viewer earns a few hundred in a
   month, so a rare is a couple of weeks of showing up and a mythic is a
   month of it. Cheap enough to be reachable, dear enough that choosing one
   means not choosing another — which is the whole point of a currency. */
export const PRICES = Object.freeze({
  uncommon: 120,
  rare: 300,
  mythic: 600,
});

/* THE CATALOGUE. Server-authoritative: the price charged is always the one
   here, never a number that arrived in a request body.

   `rarity` is doing double duty and both matter: it picks the price above,
   and for a banner or name-effect it is what cosmetic-variants.js resolves
   the art and CSS from. A title is plain text, so its rarity is purely a
   price band. */
export const CATALOGUE = Object.freeze([
  /* ── Titles ─────────────────────────────────── */
  {
    id: 'title-called-it', type: 'title', name: 'Called It', rarity: 'uncommon',
    blurb: 'For marking the square before it happened on stream.',
  },
  {
    id: 'title-mana-burnt', type: 'title', name: 'Mana Burnt', rarity: 'uncommon',
    blurb: 'Six dice, nothing to show for it. We have all been here.',
  },
  {
    id: 'title-gravekeeper', type: 'title', name: 'Gravekeeper', rarity: 'rare',
    blurb: 'You have been around long enough to know where everything is buried.',
  },
  {
    id: 'title-boxcracker', type: 'title', name: 'Boxcracker', rarity: 'rare',
    blurb: 'Thirty-six packs deep and still calling the rare slot.',
  },
  {
    id: 'title-timekeeper', type: 'title', name: 'Timekeeper', rarity: 'rare',
    blurb: 'You noticed the fill was in seven. You said nothing. You knew.',
  },
  {
    id: 'title-blast-beat', type: 'title', name: 'Blast Beat', rarity: 'mythic',
    blurb: 'Reserved for the ones still awake at the end of a drum marathon.',
  },

  /* ── Name effects (render as name-fx-<rarity>) ── */
  {
    id: 'fx-emberline', type: 'name-effect', name: 'Emberline', rarity: 'rare',
    blurb: 'Your name, lit along the edge like a cooling coal.',
  },
  {
    id: 'fx-gravebloom', type: 'name-effect', name: 'Gravebloom', rarity: 'mythic',
    blurb: 'The mythic name effect. Hard to miss, which is the idea.',
  },

  /* ── Banners (render as banner-<rarity>.png) ──── */
  {
    id: 'banner-oxblood', type: 'banner', name: 'Oxblood Banner', rarity: 'rare',
    blurb: 'Deep red across the top of your profile.',
  },
  {
    id: 'banner-cracked-foil', type: 'banner', name: 'Cracked Foil Banner', rarity: 'mythic',
    blurb: 'The mythic profile banner, for a profile worth looking at.',
  },
]);

/* THE VAULT SURCHARGE. Half as much again as the same tier bought new.

   The people who hold these watched a month of streams for them. Catching up
   should be possible, which is why the vault exists at all, but it should not
   be the cheaper road — so the premium sits on exactly the items that were
   once earned rather than sold. */
export const VAULT_MULTIPLIER = 1.5;

/* The tiers a themed cosmetic has art for. `exclusive` has art too and is
   left out on purpose — see the header. */
const VAULT_TIERS = Object.freeze(['rare', 'mythic']);

/* The cosmetic types whose appearance is resolved from (type, rarity, theme)
   alone, with nothing else distinguishing one from another.

   This drives ownership, and the distinction is load-bearing: two different
   rare TITLES are genuinely different items because the text differs, but two
   rare BANNERS are the same picture. Selling someone a second copy of a
   picture they already wear is selling them nothing. */
const VARIANT_TYPES = Object.freeze(['banner', 'name-effect']);

/** Season themes whose month has finished, newest first. */
export function closedThemes(now = new Date()) {
  const current = monthKey(now);
  return Object.entries(SEASON_THEMES)
    /* Strictly before the current season month: a theme is pass-only for the
       whole of its own month, including the last day of it. */
    .filter(([mk, theme]) => mk < current
      /* The art guard. A theme named here but absent from KNOWN_THEMES has no
         CSS or banner image, so cosmetic-variants.js falls back to the plain
         tier and the buyer would get something other than what the card
         showed. Better to not list it. */
      && KNOWN_THEMES.indexOf(theme) !== -1)
    .map(([mk, theme]) => ({ month: mk, theme }))
    .sort((a, b) => (a.month < b.month ? 1 : -1));
}

function titleCase(s) {
  return String(s).charAt(0).toUpperCase() + String(s).slice(1);
}

/**
 * The vault, built from the closed theme months.
 *
 * Derived rather than listed so that adding a theme month to SEASON_THEMES is
 * the only edit a new season needs — the vault picks it up the month after.
 */
export function vaultCatalogue(now = new Date()) {
  const out = [];
  for (const { month, theme } of closedThemes(now)) {
    const label = titleCase(theme);
    for (const rarity of VAULT_TIERS) {
      out.push({
        id: `vault-${theme}-banner-${rarity}`,
        type: 'banner', theme, month, vault: true,
        name: `${label} Banner`,
        rarity,
        blurb: `The ${rarity} ${theme} profile banner from the ${month} pass.`,
        price: Math.round(PRICES[rarity] * VAULT_MULTIPLIER),
      });
      out.push({
        id: `vault-${theme}-name-effect-${rarity}`,
        type: 'name-effect', theme, month, vault: true,
        name: `${label} Name Effect`,
        rarity,
        blurb: `The ${rarity} ${theme} name effect from the ${month} pass.`,
        price: Math.round(PRICES[rarity] * VAULT_MULTIPLIER),
      });
    }
  }
  return out;
}

/** The catalogue with prices resolved, which is the only form callers want. */
export function catalogue(now = new Date()) {
  return [
    ...CATALOGUE.map(item => ({ ...item, price: PRICES[item.rarity], vault: false })),
    ...vaultCatalogue(now),
  ];
}

export function shopItem(itemId, now = new Date()) {
  return catalogue(now).find(i => i.id === itemId) || null;
}

/**
 * Does this inventory already contain what `item` would grant?
 *
 * TWO WAYS TO ALREADY OWN SOMETHING, and only one of them leaves a receipt:
 *
 *   1. Bought here before — meta.shopId matches. Matched on the id rather
 *      than the display name so renaming a catalogue entry later cannot make
 *      something somebody owns look unowned, and buyable again.
 *
 *   2. EARNED IT FROM THE PASS. This is the case the vault exists for and the
 *      one that bites: a viewer who claimed October's rare banner has it with
 *      no shopId at all. Matching only on the receipt would charge them a
 *      vault premium for a banner already on their profile. So for the types
 *      whose look is (type, rarity, theme) and nothing else, any owned item
 *      with that identity counts.
 */
function ownsEquivalent(inv, item) {
  const items = (inv && Array.isArray(inv.items)) ? inv.items : [];
  const wantTheme = item.theme || '';

  for (const it of items) {
    if (!it) continue;
    if (it.meta && it.meta.shopId && String(it.meta.shopId) === item.id) return true;

    if (VARIANT_TYPES.indexOf(item.type) !== -1
      && it.type === item.type
      && it.rarity === item.rarity
      && String((it.meta && it.meta.theme) || it.theme || '') === wantTheme) {
      return true;
    }
  }
  return false;
}

/**
 * Put a bought cosmetic in the inventory.
 *
 * Ownership is re-checked INSIDE the mutate, not just before the debit: two
 * taps a few milliseconds apart both pass an earlier check, and without this
 * the second one is charged for a duplicate.
 *
 * @returns {Promise<{granted: boolean, reason?: 'owned'}>}
 */
async function grantItem(env, userId, item) {
  let granted = false;
  let reason;

  await env.MARKETPLACE.mutate(inventoryKey(userId), (cur) => {
    const inv = (cur && typeof cur === 'object') ? cur : { userId: String(userId), items: [], equips: {} };
    if (!Array.isArray(inv.items)) inv.items = [];
    if (!inv.equips || typeof inv.equips !== 'object') inv.equips = {};

    if (ownsEquivalent(inv, item)) { reason = 'owned'; return undefined; }   // no write

    inv.items.push({
      id: `shop_${item.id}_${Date.now()}`,
      game: 'profile',
      type: item.type,
      name: item.name,
      rarity: item.rarity,
      acquiredAt: Date.now(),
      /* shopId is what ownsEquivalent matches a repurchase on, and `source`
         is what the inventory page shows so a bought item is never mistaken
         for a dropped or earned one.

         `theme` is what makes a vault item render as its season: the
         cosmetics resolver reads meta.theme to yield <theme>-<tier>, so
         without it a Halloween banner would come out as the plain rare one. */
      meta: item.theme
        ? { shopId: item.id, source: 'sigil-shop', theme: item.theme }
        : { shopId: item.id, source: 'sigil-shop' },
    });

    granted = true;
    return inv;
  });

  return granted ? { granted: true } : { granted: false, reason: reason || 'failed' };
}

/**
 * Buy one catalogue item.
 *
 * @returns {Promise<{ok: true, item, balance: number}
 *                 | {ok: false, reason: 'unknown'|'owned'|'insufficient'|'failed',
 *                    balance: number, price?: number}>}
 */
export async function buyItem(env, userId, username, itemId) {
  const item = shopItem(itemId);
  if (!item) return { ok: false, reason: 'unknown', balance: 0 };

  /* A courtesy pre-check so the common "already got it" case does not take
     someone's Sigils and hand them straight back. It is NOT the control —
     grantItem re-checks under the lock. */
  const inv = await env.MARKETPLACE.get(inventoryKey(userId), 'json');
  if (ownsEquivalent(inv, item)) {
    const purse = await getSigils(env, userId);
    return { ok: false, reason: 'owned', balance: purse.balance };
  }

  const paid = await spendSigils(env, userId, item.price, `shop:${item.id}`);
  if (!paid.ok) {
    return { ok: false, reason: 'insufficient', balance: paid.balance, price: item.price };
  }

  let outcome;
  try {
    outcome = await grantItem(env, userId, item);
  } catch (err) {
    outcome = { granted: false, reason: 'failed' };
  }

  if (!outcome.granted) {
    /* THE REFUND. refundSigils, NOT addSigils: this reverses the debit, so
       it must restore the balance without raising lifetime `earned` — a
       purchase that failed cannot be allowed to advance badge progress.

       Best-effort and deliberately not awaited into a failure path of its
       own: if this throws too there is nothing further to try, and
       swallowing it keeps the caller's error about the purchase rather than
       about the repair. Labelled distinctly in the history so support can
       see a refund for what it is. */
    try {
      await refundSigils(env, userId, item.price, `shop-refund:${item.id}`);
    } catch { /* nothing left to do */ }

    const purse = await getSigils(env, userId);
    return { ok: false, reason: outcome.reason, balance: purse.balance };
  }

  return { ok: true, item, balance: paid.balance };
}

/* ── GET /api/sigil-shop — catalogue + what you own ── */

export async function onRequestGet(context) {
  const { env, request } = context;
  const session = getSession(request);
  const list = catalogue();

  if (!session || !session.user_id) {
    return json({
      loggedIn: false,
      balance: 0,
      items: list.map(i => ({ ...i, owned: false, affordable: false })),
    });
  }

  const [purse, inv] = await Promise.all([
    getSigils(env, session.user_id),
    env.MARKETPLACE.get(inventoryKey(session.user_id), 'json'),
  ]);

  return json({
    loggedIn: true,
    balance: purse.balance,
    earned: purse.earned,
    items: list.map(i => ({
      ...i,
      owned: ownsEquivalent(inv, i),
      affordable: purse.balance >= i.price,
    })),
  });
}

/* ── POST /api/sigil-shop — buy one ───────────── */

export async function onRequestPost(context) {
  const { env, request } = context;
  const session = getSession(request);

  if (!session || !session.user_id) {
    return json({ error: 'Log in with Twitch to spend Sigils.' }, 401);
  }
  /* A guest id is local to one browser with no account behind it, so a
     cosmetic bought on one would be unreachable from anywhere else. */
  if (String(session.user_id).startsWith('guest_')) {
    return json({ error: 'Guest accounts cannot buy cosmetics.' }, 403);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Invalid request' }, 400); }

  const itemId = (body && body.itemId) ? String(body.itemId) : '';
  if (!itemId) return json({ error: 'No item given' }, 400);

  const result = await buyItem(env, session.user_id, session.display_name, itemId);

  if (!result.ok) {
    if (result.reason === 'unknown') return json({ error: 'No such item.' }, 404);
    if (result.reason === 'owned') return json({ error: 'You already own that.', balance: result.balance }, 409);
    if (result.reason === 'insufficient') {
      return json({
        error: `Not enough Sigils — that one costs ${result.price}.`,
        balance: result.balance,
        price: result.price,
      }, 400);
    }
    return json({ error: 'That did not go through. Your Sigils were not spent.', balance: result.balance }, 500);
  }

  return json({
    success: true,
    item: result.item,
    balance: result.balance,
  });
}
