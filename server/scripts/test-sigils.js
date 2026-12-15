#!/usr/bin/env node
/* ══════════════════════════════════════════════
   SIGILS — the currency that replaced giveaway entries

     node server/scripts/test-sigils.js

   THE FOUR THINGS THAT BREAK A CURRENCY, pinned below.

     1. DOUBLE SPEND. The affordability check and the debit must happen in
        ONE mutate(). Two tabs spending the same balance is not a theoretical
        race — it is the first thing anyone tries. A balance must never go
        negative, and the sum of successful spends must never exceed what was
        earned. Tested under genuine concurrency, not sequentially.

     2. A SPEND MUST NOT COST SOMEBODY A BADGE. `earned` is lifetime and only
        ever rises; `balance` is spendable and falls. If milestones ever read
        the balance, buying a cosmetic would silently revoke a badge the
        viewer had already earned. They are asserted to diverge.

     3. NO MONTHLY RESET. The entry ledger was keyed by month because the
        draw was monthly, so a balance died on the 1st. A saved-up currency
        cannot work that way: the key must carry the user and nothing else.

     4. THE ROW MUST NOT GROW FOR EVER. History is the one unbounded field,
        and this row is written on every single drop claim.
   ══════════════════════════════════════════════ */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addSigils, spendSigils, refundSigils, getSigils, sigilKey,
  SIGILS_BY_RARITY, sigilsForRarity, onRequestGet,
} from '../../functions/api/sigils.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

/* A fake store whose mutate() is SERIALISED the way the real advisory-locked
   one is, with an await between read and write so an unguarded
   read-modify-write really would interleave. Without that await the race
   tests below would pass even against broken code. */
function makeEnv(seed = {}) {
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
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          await null;                                   // a real await point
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

const sessionReq = (userId) => new Request('https://phantomace.tv/api/sigils', {
  headers: userId
    ? { Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: userId, display_name: 'Nyx' })) }
    : {},
});

/* ══ 1. EARNING ═════════════════════════════════ */
{
  const env = makeEnv();
  check('a grant returns the new balance', await addSigils(env, 'u1', 'Nyx', 15, 'drop:rare'), 15);
  check('a second grant accumulates', await addSigils(env, 'u1', 'Nyx', 5, 'maze:level3'), 20);

  const purse = await getSigils(env, 'u1');
  check('balance', purse.balance, 20);
  check('earned matches balance before any spend', purse.earned, 20);
  check('spent starts at zero', purse.spent, 0);
  check('the username is kept for the leaderboard/reel', purse.username, 'Nyx');
  check('history records both sources',
    purse.history.map(h => h.source), ['drop:rare', 'maze:level3']);

  /* Non-grants must be no-ops, not zero-value history rows. */
  check('zero grants nothing', await addSigils(env, 'u1', 'Nyx', 0, 'nope'), 0);
  check('a negative grant is refused', await addSigils(env, 'u1', 'Nyx', -50, 'nope'), 0);
  check('and neither touched the balance', (await getSigils(env, 'u1')).balance, 20);
  check('nor the history', (await getSigils(env, 'u1')).history.length, 2);

  check('an unknown user reads as an empty purse',
    (await getSigils(env, 'nobody')).balance, 0);
  ok('and is a row, not null — callers read .balance unguarded',
    (await getSigils(env, 'nobody')).history.length === 0);
}

/* ══ 2. NO MONTHLY RESET ════════════════════════ */
{
  /* The whole bug this currency exists to fix: gwe_ rows carried the month in
     the key, so a balance was unreachable the moment the month turned. */
  check('the key carries the user and nothing else', sigilKey('u1'), 'sig_u1');
  ok('no month anywhere in the key', !/\d{4}-\d{2}/.test(sigilKey('u1')));
}

/* ══ 3. SPENDING ════════════════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u2', 'Nyx', 100, 'seed');

  const r = await spendSigils(env, 'u2', 30, 'cosmetic:banner');
  check('a spend succeeds and returns the new balance', [r.ok, r.balance], [true, 70]);

  const purse = await getSigils(env, 'u2');
  check('balance fell', purse.balance, 70);
  check('spent rose', purse.spent, 30);
  /* THE BADGE GUARANTEE. */
  check('earned did NOT fall — badges key off this', purse.earned, 100);
  ok('the spend is in the history as a negative',
    purse.history.some(h => h.source === 'cosmetic:banner' && h.sigils === -30));

  /* Overdraft. */
  const over = await spendSigils(env, 'u2', 71, 'too-much');
  check('spending more than the balance is refused', over.ok, false);
  check('with a reason the caller can branch on', over.reason, 'insufficient');
  check('and the balance is untouched', (await getSigils(env, 'u2')).balance, 70);
  check('and nothing was logged', (await getSigils(env, 'u2')).spent, 30);

  check('spending the exact balance is allowed',
    (await spendSigils(env, 'u2', 70, 'all-in')).balance, 0);
  check('a spend against an empty purse is refused',
    (await spendSigils(env, 'u2', 1, 'nope')).ok, false);
  check('and zero is not a spend', (await spendSigils(env, 'u2', 0, 'nope')).ok, false);
  check('nor is a negative one', (await spendSigils(env, 'u2', -10, 'nope')).ok, false);
  check('the balance never went below zero', (await getSigils(env, 'u2')).balance, 0);
}

/* ══ 4. THE DOUBLE SPEND ════════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u3', 'Nyx', 100, 'seed');

  /* Three concurrent spends of 40 against 100. Exactly two can succeed. If
     the check sat outside the mutate, all three would read 100 and all three
     would pass, leaving -20. */
  const results = await Promise.all([
    spendSigils(env, 'u3', 40, 'a'),
    spendSigils(env, 'u3', 40, 'b'),
    spendSigils(env, 'u3', 40, 'c'),
  ]);

  check('exactly two of three concurrent spends succeed',
    results.filter(r => r.ok).length, 2);
  check('one is refused as insufficient',
    results.filter(r => !r.ok && r.reason === 'insufficient').length, 1);

  const purse = await getSigils(env, 'u3');
  check('the balance is exactly what is left', purse.balance, 20);
  ok('and never went negative', purse.balance >= 0);
  check('spent reflects only the successful debits', purse.spent, 80);
  check('earned is untouched by any of it', purse.earned, 100);

  /* Concurrent EARNING must not lose grants either — the original reason the
     entry ledger was put under mutate() in the first place. */
  const env2 = makeEnv();
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    addSigils(env2, 'u4', 'Nyx', 5, `drop:${i}`)));
  check('twelve concurrent grants all land', (await getSigils(env2, 'u4')).balance, 60);
}

/* ══ 4b. REFUNDS ARE NOT INCOME ═════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'r1', 'Nyx', 500, 'seed');
  await spendSigils(env, 'r1', 200, 'shop:thing');

  check('refunding restores the balance',
    await refundSigils(env, 'r1', 200, 'shop-refund:thing'), true);

  const purse = await getSigils(env, 'r1');
  check('the balance is whole again', purse.balance, 500);
  /* THE POINT OF A SEPARATE PRIMITIVE. Badges read `earned`; a refund that
     raised it would let a FAILED purchase advance badge progress. */
  check('lifetime earned did not move', purse.earned, 500);
  check('and spent was unwound', purse.spent, 0);
  ok('the row is marked a refund, not a grant',
    purse.history[purse.history.length - 1].refund === true);

  /* Refunding more than was ever spent must not leave `spent` negative. */
  await refundSigils(env, 'r1', 50, 'odd');
  check('spent never goes below zero', (await getSigils(env, 'r1')).spent, 0);

  check('a zero refund is a no-op', await refundSigils(env, 'r1', 0, 'x'), false);
  check('and so is a negative one', await refundSigils(env, 'r1', -5, 'x'), false);
}

/* ══ 5. THE RARITY TABLE ════════════════════════ */
{
  check('the four rarities', Object.keys(SIGILS_BY_RARITY).sort(),
    ['common', 'mythic', 'rare', 'uncommon']);
  ok('each is a positive integer',
    Object.values(SIGILS_BY_RARITY).every(n => Number.isInteger(n) && n > 0));
  ok('and they ascend',
    SIGILS_BY_RARITY.common < SIGILS_BY_RARITY.uncommon
    && SIGILS_BY_RARITY.uncommon < SIGILS_BY_RARITY.rare
    && SIGILS_BY_RARITY.rare < SIGILS_BY_RARITY.mythic);

  /* Carried over unchanged from the entry economy, so the drops the
     broadcaster already announces on stream kept their relative worth.
     Asserted key by key rather than against one object literal on purpose:
     test-giveaway-entry-labels.js scans the repo for a second written-down
     copy of this table, and an object literal here would BE one. */
  check('common is unchanged from the entry economy', SIGILS_BY_RARITY.common, 2);
  check('uncommon is unchanged', SIGILS_BY_RARITY.uncommon, 5);
  check('rare is unchanged', SIGILS_BY_RARITY.rare, 15);
  check('mythic is unchanged', SIGILS_BY_RARITY.mythic, 50);

  const before = SIGILS_BY_RARITY.rare;
  try { SIGILS_BY_RARITY.rare = 9999; } catch { /* strict mode throws */ }
  check('the table cannot be edited in place', SIGILS_BY_RARITY.rare, before);

  check('an unknown rarity falls back to common',
    sigilsForRarity('not-a-rarity'), SIGILS_BY_RARITY.common);
  check('and so does a missing one', sigilsForRarity(undefined), SIGILS_BY_RARITY.common);
}

/* ══ 6. THE ROW DOES NOT GROW FOR EVER ══════════ */
{
  const env = makeEnv();
  for (let i = 0; i < 70; i++) await addSigils(env, 'u5', 'Nyx', 1, `drop:${i}`);

  const purse = await getSigils(env, 'u5');
  check('history is capped at 50', purse.history.length, 50);
  check('the balance is NOT capped', purse.balance, 70);
  check('the cap keeps the most recent', purse.history[49].source, 'drop:69');
  check('and drops the oldest', purse.history[0].source, 'drop:20');
}

/* ══ 7. GET /api/sigils ═════════════════════════ */
{
  const env = makeEnv();
  await addSigils(env, 'u6', 'Nyx', 42, 'drop:mythic');
  await spendSigils(env, 'u6', 2, 'cosmetic:title');

  const d = await (await onRequestGet({ env, request: sessionReq('u6') })).json();
  check('the purse is served', [d.loggedIn, d.balance, d.earned, d.spent], [true, 40, 42, 2]);
  ok('history is newest first', d.history[0].source === 'cosmetic:title');

  const out = await (await onRequestGet({ env, request: sessionReq(null) })).json();
  check('logged out reads as zeroes, not an error',
    [out.loggedIn, out.balance, out.earned], [false, 0, 0]);
  ok('and carries an empty history the page can map over', Array.isArray(out.history));
}

/* ══ THE PURSE PAGE ═══════════════════ */
{
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

  const html = read('sigils.html');
  ['sigBalance', 'sigEarned', 'sigSpent', 'sigCodeInput', 'sigClaimBtn', 'sigClaimMsg',
   'sigDrops', 'sigHistory', 'sigPrize']
    .forEach((id) => ok('page has #' + id, new RegExp('id="' + id + '"').test(html)));
  ok('page uses the shared hero', /page-hero-title/.test(html));
  ok('page loads its css + js',
    /css\/pages\/sigils\.css/.test(html) && /js\/pages\/sigils\.js/.test(html));
  ok('page carries the no-flash theme script', /pham-theme/.test(html));
  ok('logged-out visitors are offered Twitch login', /loginWithTwitch\(\)/.test(html));

  /* The purse is where everything points: chat drop messages, the winner
     whisper and the nav all send people to /sigils. A page that moved and
     left those behind is worse than no page at all. */
  ok('the nav links the purse', /href="\/sigils"/.test(read('js/components.js')));
  ok('the old /giveaway URL still redirects here',
    /from: \['giveaway'\][\s\S]{0,60}to: '\/sigils'/.test(read('server/static.js')));

  /* DESIGN IDENTITY, enforced rather than remembered — the "AI-template
     tell" rules from CLAUDE.md that a stylesheet can quietly break. */
  const css = read('css/pages/sigils.css');
  check('no box-shadow', /^\s*box-shadow\s*:/m.test(css), false);
  check('no backdrop-filter / blur', /backdrop-filter\s*:|blur\s*\(/.test(css), false);
  check('no border-left rail', /^\s*border-left\s*:/m.test(css), false);
  check('no border-right rail', /^\s*border-right\s*:/m.test(css), false);

  const hexes = (css.match(/(?<!&)#[0-9a-fA-F]{3,8}\b/g) || [])
    .filter(h => !['#fff', '#ffffff'].includes(h.toLowerCase()));
  check('no hardcoded colours beyond #fff on the red fill', hexes, []);

  const BANNED_RARITY_HEX = ['#4488ff', '#ff6600', '#cc88ff', '#ffd700', '#d4af37'];
  check('no rarity hex is written down here',
    BANNED_RARITY_HEX.filter(h => css.toLowerCase().includes(h)), []);

  /* The drop feed polls. On a page people leave open in a background tab,
     a poll that does not check visibility is per-minute work forever. */
  const js = read('js/pages/sigils.js');
  ok('the drop poll bails while the tab is hidden', /document\.hidden/.test(js));
  ok('and catches up when the tab comes back', /visibilitychange/.test(js));
  ok('every source has a human label', /function entrySourceLabel/.test(js));
}

console.log('');
if (failures.length) {
  console.log(`[sigils] ${passed} passed, ${failures.length} FAILED`);
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`[sigils] ${passed} assertions passed.`);
