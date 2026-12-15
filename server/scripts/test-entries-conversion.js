#!/usr/bin/env node
/* ══════════════════════════════════════════════
   CONVERTING OUTSTANDING ENTRIES TO SIGILS

     node server/scripts/test-entries-conversion.js

   A migration that touches people's balances gets one chance to be right, so
   the three ways this can go wrong are pinned here.

     1. PAYING TWICE FOR A MONTH THAT WAS DRAWN. Those entries already did
        their job — somebody won with them. Converting them hands out the
        prize AND the Sigils.

     2. PAYING TWICE BECAUSE SOMEBODY RAN IT TWICE. Migrations get re-run:
        after a crash, after a deploy, by a second pair of hands. A second
        run must be a no-op.

     3. NOT PAYING AT ALL. The reason this exists is that abandoning the
        rows silently deletes work real people did, so the months nobody
        drew must actually convert, at exactly 1:1.
   ══════════════════════════════════════════════ */

import { run } from './convert-entries-to-sigils.js';
import { getSigils } from '../../functions/api/sigils.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

/* Silence the script's progress output; a test run should print its own
   result, not a migration log. */
const realLog = console.log;
const quiet = async (fn) => { console.log = () => {}; try { return await fn(); } finally { console.log = realLog; } };

function makeEnv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  return {
    _store: store,
    MARKETPLACE: {
      async get(k, t) { const v = store.get(k); return v === undefined ? null : (t === 'json' ? JSON.parse(v) : v); },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      async listValues({ prefix }) {
        const out = [];
        for (const [k, v] of store) if (k.startsWith(prefix)) out.push({ key: k, value: JSON.parse(v) });
        return out;
      },
      mutate(k, fn) {
        const go = async () => {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          await null;
          const next = await fn(cur);
          if (next !== undefined) store.set(k, JSON.stringify(next));
          return next === undefined ? cur : next;
        };
        chain = chain.then(go, go);
        return chain;
      },
    },
  };
}

const ledger = (userId, month, entries, username = 'Nyx') =>
  [`gwe_${userId}_${month}`, { userId, username, month, entries, history: [] }];

/* --commit is read from argv by the script, so set it for the whole run. */
if (!process.argv.includes('--commit')) process.argv.push('--commit');

/* ══ 1. THE MONTHS NOBODY DREW CONVERT, 1:1 ═════ */
{
  const env = makeEnv(Object.fromEntries([
    ledger('u1', '2026-10', 40),
    ledger('u2', '2026-10', 15),
    ledger('u1', '2026-11', 7),
  ]));

  await quiet(() => run(env));

  /* 40 + 7 across two undrawn months. */
  check('a viewer gets every undrawn month, 1:1', (await getSigils(env, 'u1')).balance, 47);
  check('and so does everyone else', (await getSigils(env, 'u2')).balance, 15);
  check('it counts as earned, so badges see it', (await getSigils(env, 'u1')).earned, 47);

  const hist = (await getSigils(env, 'u1')).history.map(h => h.source);
  ok('each row says which month it came from',
    hist.includes('entries-conversion:2026-10') && hist.includes('entries-conversion:2026-11'));

  /* Nothing is deleted — the old rows stay readable for support. */
  ok('the gwe_ rows are left in place', env._store.has('gwe_u1_2026-10'));
}

/* ══ 2. A DRAWN MONTH IS NOT PAID TWICE ═════════ */
{
  const env = makeEnv(Object.fromEntries([
    ledger('u1', '2026-10', 40),
    ledger('u1', '2026-11', 7),
    ['giveaway_monthly_winner_2026-10', { month: '2026-10', username: 'SomeoneElse', userId: 'u9' }],
  ]));

  await quiet(() => run(env));

  /* October was won by someone — those entries bought a prize already. */
  check('a drawn month is skipped; only the undrawn one pays',
    (await getSigils(env, 'u1')).balance, 7);
  ok('and the drawn month is NOT recorded as converted',
    !(env._store.get('entries_conversion') || '').includes('2026-10'));
}

/* ══ 3. RUNNING IT TWICE CHANGES NOTHING ════════ */
{
  const env = makeEnv(Object.fromEntries([ledger('u1', '2026-10', 40)]));

  await quiet(() => run(env));
  check('first run pays', (await getSigils(env, 'u1')).balance, 40);

  await quiet(() => run(env));
  check('second run pays nothing more', (await getSigils(env, 'u1')).balance, 40);

  await quiet(() => run(env));
  check('and neither does a third', (await getSigils(env, 'u1')).balance, 40);

  const marker = JSON.parse(env._store.get('entries_conversion'));
  check('the marker records the month once', marker.months, ['2026-10']);
  ok('and keeps a run log for whoever has to ask later', marker.runs.length >= 1);
}

/* ══ 4. WHO IS LEFT OUT ═════════════════════════ */
{
  const env = makeEnv(Object.fromEntries([
    ledger('guest_abc', '2026-10', 99),
    ledger('u1', '2026-10', 5),
    ledger('u2', '2026-10', 0),
  ]));

  await quiet(() => run(env));

  /* A guest id is a throwaway local identity with no account behind it —
     the same rule the draw itself applied to its winners. */
  check('a guest row converts to nothing', (await getSigils(env, 'guest_abc')).balance, 0);
  check('a real account still converts', (await getSigils(env, 'u1')).balance, 5);
  check('a zero-entry row grants nothing', (await getSigils(env, 'u2')).balance, 0);
}

/* ══ 5. A DRY RUN WRITES NOTHING ════════════════ */
{
  const env = makeEnv(Object.fromEntries([ledger('u1', '2026-10', 40)]));

  const i = process.argv.indexOf('--commit');
  process.argv.splice(i, 1);
  await quiet(() => run(env));
  process.argv.push('--commit');

  check('a dry run grants nothing', (await getSigils(env, 'u1')).balance, 0);
  ok('and leaves no marker behind, so the real run still does the work',
    !env._store.has('entries_conversion'));
}

/* ══ 6. NOTHING TO DO ═══════════════════════════ */
{
  const env = makeEnv();
  await quiet(() => run(env));
  ok('an empty ledger is not an error', !env._store.has('entries_conversion'));
}

console.log('');
if (failures.length) {
  console.log(`[entries-conversion] ${passed} passed, ${failures.length} FAILED`);
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`[entries-conversion] ${passed} assertions passed.`);
