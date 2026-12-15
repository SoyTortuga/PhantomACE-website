#!/usr/bin/env node
/* ══════════════════════════════════════════════
   THE SIGIL SHOP — spending, and the vault of past seasons

     node server/scripts/test-sigil-shop.js

   THE FIVE THINGS THAT BREAK A SHOP, pinned below.

     1. A PURCHASE TOUCHES TWO ROWS and nothing can lock both. If the grant
        fails after the debit, the Sigils must come back — losing the money
        AND the item is the one outcome worse than either failure alone.

     2. SELLING SOMEBODY WHAT THEY ALREADY EARNED. The vault exists so a
        late joiner can buy a past season's cosmetic, and a banner's whole
        appearance is (type, rarity, theme) — so a viewer who CLAIMED
        October's rare banner from the pass already owns, visually, exactly
        what the vault would sell them. Their pass item carries no purchase
        receipt, so a receipt-only ownership check charges them a premium
        for a banner already on their profile.

     3. THE CURRENT MONTH'S THEME GOING ON SALE. While a theme month is
        running its cosmetics are the pass's reward. Buying this month's
        instead of earning it is the one thing the vault must never allow.

     4. SELLING SOMETHING THAT DOES NOT RENDER. A theme in SEASON_THEMES but
        not in KNOWN_THEMES has no CSS or art, and would silently fall back
        to the plain tier — the buyer gets something other than the card.

     5. A PRICE THAT CAME FROM THE REQUEST. The catalogue is the authority.
   ══════════════════════════════════════════════ */

import {
  catalogue, vaultCatalogue, closedThemes, shopItem, buyItem,
  PRICES, VAULT_MULTIPLIER, onRequestGet, onRequestPost,
} from '../../functions/api/sigil-shop.js';
import { addSigils, getSigils } from '../../functions/api/sigils.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

/* December 2026: both theme months (Oct halloween, Nov harvest) have closed,
   and the current season month is itself unthemed. */
const NOW = new Date('2026-12-15T12:00:00Z');

function makeEnv(seed = {}, opts = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  return {
    _store: store,
    MARKETPLACE: {
      async get(k, t) { const v = store.get(k); return v === undefined ? null : (t === 'json' ? JSON.parse(v) : v); },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      mutate(k, fn) {
        const run = async () => {
          if (opts.failWrites && opts.failWrites(k)) throw new Error('store unavailable');
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          await null;
          const next = await fn(cur);
          if (next !== undefined) store.set(k, JSON.stringify(next));
          return next === undefined ? cur : next;
        };
        chain = chain.then(run, run);
        return chain;
      },
    },
  };
}

const inv = (env, uid) => {
  const raw = env._store.get(`inv_${uid}`);
  return raw ? JSON.parse(raw) : { items: [] };
};
const req = (userId, body) => new Request('https://phantomace.tv/api/sigil-shop', {
  method: body ? 'POST' : 'GET',
  headers: {
    'Content-Type': 'application/json',
    ...(userId ? { Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: userId, display_name: 'Nyx' })) } : {}),
  },
  body: body ? JSON.stringify(body) : undefined,
});

/* ══ 1. THE CATALOGUE ═══════════════════════════ */
{
  const cat = catalogue(NOW);
  ok('there is a catalogue', cat.length > 0);
  check('every id is unique', cat.length, new Set(cat.map(i => i.id)).size);
  ok('every item is priced', cat.every(i => Number.isInteger(i.price) && i.price > 0));
  ok('every item has a blurb', cat.every(i => typeof i.blurb === 'string' && i.blurb.length > 10));

  /* The gold tier is not for sale anywhere, vault included. */
  check('nothing exclusive is on sale', cat.filter(i => i.rarity === 'exclusive'), []);

  /* Only types the cosmetics resolver actually renders. */
  const TYPES = ['title', 'banner', 'name-effect'];
  check('no item has a type that would not render',
    cat.filter(i => TYPES.indexOf(i.type) === -1).map(i => i.id), []);

  check('an unknown id resolves to nothing', shopItem('nope', NOW), null);
  check('prices come from the tier table',
    shopItem('fx-emberline', NOW).price, PRICES.rare);
}

/* ══ 2. THE VAULT ═══════════════════════════════ */
{
  check('both finished theme months are in the vault',
    closedThemes(NOW).map(t => t.theme).sort(), ['halloween', 'harvest']);

  const vault = vaultCatalogue(NOW);
  ok('the vault has stock', vault.length > 0);
  ok('every vault item is flagged as one', vault.every(i => i.vault === true));
  ok('and carries the theme that makes it render',
    vault.every(i => typeof i.theme === 'string' && i.theme));
  ok('and names the month it came from', vault.every(i => /^\d{4}-\d{2}$/.test(i.month)));

  check('the vault charges the surcharge',
    vault.find(i => i.rarity === 'rare').price,
    Math.round(PRICES.rare * VAULT_MULTIPLIER));
  ok('which is dearer than buying the same tier new',
    vault.find(i => i.rarity === 'rare').price > PRICES.rare);

  /* 3. THE CURRENT MONTH IS NEVER IN THE VAULT. Asked from inside October,
     October is the live pass and must not be on sale — while November, which
     had finished by then, is. */
  const inOctober = closedThemes(new Date('2026-10-20T12:00:00Z')).map(t => t.theme);
  check('asked from inside a theme month, that month is NOT on sale', inOctober, []);

  const inNovember = closedThemes(new Date('2026-11-05T12:00:00Z')).map(t => t.theme);
  check('and the month before it is', inNovember, ['halloween']);

  /* The boundary: the last day of a theme month is still pass-only. */
  check('the last day of a theme month is still pass-only',
    closedThemes(new Date('2026-11-30T12:00:00Z')).map(t => t.theme), ['halloween']);
}

/* ══ 4. BUYING ══════════════════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u1', 'Nyx', 1000, 'seed');

  const r = await buyItem(env, 'u1', 'Nyx', 'fx-emberline');
  check('a purchase succeeds', r.ok, true);
  check('and debits the price', r.balance, 1000 - PRICES.rare);
  check('the purse agrees', (await getSigils(env, 'u1')).balance, 1000 - PRICES.rare);
  check('earned is untouched by spending', (await getSigils(env, 'u1')).earned, 1000);

  const items = inv(env, 'u1').items;
  check('one item was granted', items.length, 1);
  check('of the right type', items[0].type, 'name-effect');
  check('at the right rarity', items[0].rarity, 'rare');
  check('stamped with the shop id', items[0].meta.shopId, 'fx-emberline');
  check('and marked as bought, not earned', items[0].meta.source, 'sigil-shop');

  /* Buying it twice. */
  const again = await buyItem(env, 'u1', 'Nyx', 'fx-emberline');
  check('buying it again is refused', [again.ok, again.reason], [false, 'owned']);
  check('and charged nothing', (await getSigils(env, 'u1')).balance, 1000 - PRICES.rare);
  check('and granted nothing', inv(env, 'u1').items.length, 1);
}

/* ══ 5. A VAULT BUY RENDERS AS ITS SEASON ═══════ */
{
  const env = makeEnv();
  await addSigils(env, 'u2', 'Nyx', 2000, 'seed');

  const r = await buyItem(env, 'u2', 'Nyx', 'vault-halloween-banner-rare');
  check('a vault purchase succeeds', r.ok, true);
  check('at the surcharged price', r.balance, 2000 - Math.round(PRICES.rare * VAULT_MULTIPLIER));

  const item = inv(env, 'u2').items[0];
  /* Without meta.theme the resolver yields the PLAIN rare banner, so the
     buyer pays a Halloween premium for a non-Halloween banner. */
  check('meta.theme is stamped so it renders as the season', item.meta.theme, 'halloween');
  check('and it is a banner at the right tier', [item.type, item.rarity], ['banner', 'rare']);
}

/* ══ 6. WHAT THEY ALREADY EARNED ════════════════ */
{
  /* THE BUG THIS EXISTS FOR. A pass-claimed banner carries meta.theme and a
     rarity, and NO shopId — matching only on the receipt would sell it
     straight back to them at a premium. */
  const env = makeEnv({
    inv_u3: {
      userId: 'u3',
      items: [{
        id: 'pass_banner_oct', game: 'profile', type: 'banner', rarity: 'rare',
        name: 'Halloween Banner', meta: { theme: 'halloween' },
      }],
      equips: {},
    },
  });
  await addSigils(env, 'u3', 'Nyx', 2000, 'seed');

  const r = await buyItem(env, 'u3', 'Nyx', 'vault-halloween-banner-rare');
  check('the vault refuses what the pass already gave them',
    [r.ok, r.reason], [false, 'owned']);
  check('and does not take the premium', (await getSigils(env, 'u3')).balance, 2000);
  check('and does not duplicate the banner', inv(env, 'u3').items.length, 1);

  /* The same identity at a DIFFERENT tier is a different cosmetic. */
  const up = await buyItem(env, 'u3', 'Nyx', 'vault-halloween-banner-mythic');
  check('but the mythic one is still theirs to buy', up.ok, true);

  /* And a different SEASON is a different cosmetic too. */
  const other = await buyItem(env, 'u3', 'Nyx', 'vault-harvest-banner-rare');
  check('as is the same tier in another season', other.ok, true);

  /* Titles are NOT variant-typed: two rare titles differ by their text, so
     owning one must not block the other. */
  const env2 = makeEnv();
  await addSigils(env2, 'u4', 'Nyx', 2000, 'seed');
  check('a rare title can be bought', (await buyItem(env2, 'u4', 'Nyx', 'title-gravekeeper')).ok, true);
  check('and a DIFFERENT rare title is not blocked by it',
    (await buyItem(env2, 'u4', 'Nyx', 'title-boxcracker')).ok, true);
  check('both are owned', inv(env2, 'u4').items.length, 2);
}

/* ══ 7. NOT ENOUGH SIGILS ═══════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u5', 'Nyx', 10, 'seed');

  const r = await buyItem(env, 'u5', 'Nyx', 'fx-gravebloom');
  check('an unaffordable purchase is refused', [r.ok, r.reason], [false, 'insufficient']);
  check('it reports the price so the UI can say what is needed', r.price, PRICES.mythic);
  check('the balance is untouched', (await getSigils(env, 'u5')).balance, 10);
  check('and nothing was granted', inv(env, 'u5').items.length, 0);
}

/* ══ 8. THE REFUND ══════════════════════════════ */
{
  /* THE TWO-ROW FAILURE. The debit lands, then the inventory write throws.
     Without the compensating refund the viewer is simply robbed. */
  const env = makeEnv({}, { failWrites: (k) => k.startsWith('inv_') });
  await addSigils(env, 'u6', 'Nyx', 1000, 'seed');

  const r = await buyItem(env, 'u6', 'Nyx', 'fx-emberline');
  check('the purchase reports failure', r.ok, false);
  check('the Sigils were given back', (await getSigils(env, 'u6')).balance, 1000);
  check('and nothing was granted', inv(env, 'u6').items.length, 0);

  const purse = await getSigils(env, 'u6');
  ok('the refund is labelled as one, never as earnings',
    purse.history.some(h => String(h.source).startsWith('shop-refund:') && h.refund === true));

  /* A REFUND IS NOT INCOME. If it went back through addSigils, lifetime
     `earned` would rise and a purchase that FAILED would advance badge
     progress — paying somebody for a thing that did not happen. */
  check('lifetime earned is NOT inflated by the refund', purse.earned, 1000);
  check('and `spent` is unwound rather than left standing', purse.spent, 0);
}

/* ══ 9. THE HTTP SURFACE ════════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u7', 'Nyx', 400, 'seed');

  const d = await (await onRequestGet({ env, request: req('u7') })).json();
  check('the balance is served', d.balance, 400);
  ok('items carry owned/affordable for the UI',
    d.items.every(i => typeof i.owned === 'boolean' && typeof i.affordable === 'boolean'));
  check('a 300 item is affordable at 400',
    d.items.find(i => i.id === 'fx-emberline').affordable, true);
  check('a 600 item is not',
    d.items.find(i => i.id === 'fx-gravebloom').affordable, false);

  const out = await (await onRequestGet({ env, request: req(null) })).json();
  check('logged out still sees the catalogue', out.loggedIn, false);
  ok('with nothing owned or affordable',
    out.items.every(i => i.owned === false && i.affordable === false));

  /* 5. THE PRICE IS NOT NEGOTIABLE. */
  const cheat = await onRequestPost({ env, request: req('u7', { itemId: 'fx-gravebloom', price: 1 }) });
  check('a price in the body is ignored', cheat.status, 400);
  check('and the 600 item was not granted', inv(env, 'u7').items.length, 0);

  const bought = await onRequestPost({ env, request: req('u7', { itemId: 'fx-emberline' }) });
  check('a real purchase goes through over HTTP', bought.status, 200);
  check('and reports the new balance', (await bought.json()).balance, 100);

  check('logging out blocks buying',
    (await onRequestPost({ env, request: req(null, { itemId: 'fx-emberline' }) })).status, 401);
  check('a guest cannot buy — the item would be unreachable elsewhere',
    (await onRequestPost({ env, request: req('guest_abc', { itemId: 'fx-emberline' }) })).status, 403);
  check('an unknown item is a 404',
    (await onRequestPost({ env, request: req('u7', { itemId: 'nope' }) })).status, 404);
  check('no item at all is a 400',
    (await onRequestPost({ env, request: req('u7', {}) })).status, 400);
}

/* ══ 10. THE PAGE ═══════════════════════════════ */
{
  const html = read('shop.html');
  ['shopBalance', 'shopGrid', 'shopVaultGrid', 'shopSectionBase', 'shopSectionVault', 'shopLoading']
    .forEach((id) => ok('page has #' + id, new RegExp('id="' + id + '"').test(html)));
  ok('page uses the shared hero', /page-hero-title/.test(html));
  ok('page loads its css + js',
    /css\/pages\/shop\.css/.test(html) && /js\/pages\/shop\.js/.test(html));
  ok('page carries the no-flash theme script', /pham-theme/.test(html));
  ok('logged-out visitors are offered Twitch login', /loginWithTwitch\(\)/.test(html));
  ok('the nav links the shop', /href="\/shop"/.test(read('js/components.js')));

  /* DESIGN IDENTITY, enforced rather than remembered. These are the four
     "AI-template tell" rules from CLAUDE.md that a stylesheet can break. */
  const css = read('css/pages/shop.css');
  check('no box-shadow', /^\s*box-shadow\s*:/m.test(css), false);
  check('no backdrop-filter / blur', /backdrop-filter\s*:|blur\s*\(/.test(css), false);
  check('no border-left rail', /^\s*border-left\s*:/m.test(css), false);
  check('no border-right rail', /^\s*border-right\s*:/m.test(css), false);

  /* The only literal hex allowed is #fff, for text sitting on the red fill —
     that fill is dark red in BOTH themes, so the text must not flip to ink.
     Everything else must come from a token or the themes break. */
  const hexes = (css.match(/(?<!&)#[0-9a-fA-F]{3,8}\b/g) || [])
    .filter(h => h.toLowerCase() !== '#fff' && h.toLowerCase() !== '#ffffff');
  check('no hardcoded colours beyond #fff on the red fill', hexes, []);

  /* A rarity colour must be a token, never a literal — CLAUDE.md names the
     exact hexes that must not appear. */
  const BANNED_RARITY_HEX = ['#4488ff', '#ff6600', '#cc88ff', '#ffd700', '#d4af37'];
  check('no rarity hex is written down here',
    BANNED_RARITY_HEX.filter(h => css.toLowerCase().includes(h)), []);

  const js = read('js/pages/shop.js');
  ok('the page reads rarity colour from the tokens',
    /var\(--rarity-/.test(js));
  /* A purchase can change another card's owned state (two entries resolving
     to one piece of art), so the page must re-read rather than patch. */
  ok('a successful buy re-reads the catalogue', /return load\(\);/.test(js));
  ok('clicks are delegated, not re-bound per render', /data-buy/.test(js) && /addEventListener\('click'/.test(js));
}

console.log('');
if (failures.length) {
  console.log(`[sigil-shop] ${passed} passed, ${failures.length} FAILED`);
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`[sigil-shop] ${passed} assertions passed.`);
