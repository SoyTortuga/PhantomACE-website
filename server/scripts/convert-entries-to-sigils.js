#!/usr/bin/env node
/* ══════════════════════════════════════════════
   CONVERT OUTSTANDING GIVEAWAY ENTRIES TO SIGILS

     node server/scripts/convert-entries-to-sigils.js            (dry run)
     node server/scripts/convert-entries-to-sigils.js --commit   (for real)

   WHY THIS EXISTS. The monthly giveaway is stood down. People earned those
   entries by clearing dailies, winning bingo, turning up for check-in
   streaks and watching for Phamily Time tiers — and the draw they were
   earned for is never going to happen. Abandoning the rows would quietly
   delete work that real people did, so they convert to Sigils 1:1.

   1:1 IS THE RIGHT RATE, not a judgement call: the two currencies were
   deliberately given the same rarity table when Sigils were introduced
   (common 2 / uncommon 5 / rare 15 / mythic 50), so an entry and a Sigil are
   already worth the same thing. Any other rate would be a silent re-pricing.

   ONLY UNAWARDED MONTHS ARE CONVERTED.

   A month that was actually DRAWN is settled — somebody won it, and the
   entries did their job. Converting those would pay for them twice: once in
   the prize, once in Sigils. So a month is skipped when a winner record
   exists for it (giveaway_monthly_winner_<YYYY-MM>). In practice that leaves
   the months nobody ever drew, which is the whole problem this fixes.

   IDEMPOTENT, because a migration that double-pays when someone runs it
   twice is worse than one that never ran. The months already converted are
   recorded in `entries_conversion`, and a second run skips them. The marker
   stores MONTHS, not users — it stays a fixed small size however many people
   are converted.

   Run it ON THE RIG, where Postgres is reachable, AFTER deploying the code
   that stood the draw down.
   ══════════════════════════════════════════════ */

import { pathToFileURL } from 'node:url';

import { createPool, waitForDatabase } from '../lib/db.js';
import { createKVStore } from '../lib/kv.js';
import { resolveDatabaseUrl } from '../lib/service-env.js';
import { addSigils } from '../../functions/api/sigils.js';

const MARKER_KEY = 'entries_conversion';
const LEDGER_PREFIX = 'gwe_';
const WINNER_PREFIX = 'giveaway_monthly_winner_';
const SOURCE = 'entries-conversion';

/* Read when run() is called, not when the module loads. A module-load
   constant is captured before a caller (the test, or any wrapper) can set
   argv, which silently turned every committed run into a dry run. */
function isCommit() {
  return process.argv.includes('--commit');
}

function arg(name, fallback = null) {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return i !== -1 ? true : fallback;
}

function isGuestId(id) {
  return String(id).startsWith('guest_');
}

async function main() {
  const databaseUrl = resolveDatabaseUrl({ service: arg('service'), fallback: arg('database-url') });
  if (!databaseUrl) {
    console.error('No DATABASE_URL. Use --service phantomace-web.');
    process.exit(2);
  }

  const pool = createPool(databaseUrl);
  const info = await waitForDatabase();
  console.log(`Database: ${info.db}\n`);

  const env = { MARKETPLACE: createKVStore(pool) };
  try {
    await run(env);
  } finally {
    await pool.end().catch(() => {});
  }
}

/* Exported and separated from main() so the rules below — only unawarded
   months, never twice, guests excluded — are testable against a fake store
   without a Postgres anywhere near it. See test-entries-conversion.js. */
export async function run(env) {
  const COMMIT = isCommit();

  const marker = (await env.MARKETPLACE.get(MARKER_KEY, 'json')) || { months: [], runs: [] };
  const done = new Set(Array.isArray(marker.months) ? marker.months : []);

  const rows = await env.MARKETPLACE.listValues({ prefix: LEDGER_PREFIX });
  if (!rows.length) {
    console.log('No gwe_ rows found. Nothing to convert.');
    return;
  }

  /* Group by month so the "was it drawn?" question is asked once per month
     rather than once per person. */
  const byMonth = new Map();
  for (const { value } of rows) {
    if (!value || !value.userId) continue;
    const month = String(value.month || '');
    const n = Math.floor(Number(value.entries) || 0);
    if (!month || n <= 0) continue;
    /* A guest id is a throwaway local identity with no account behind it;
       the same rule the draw itself applied to its winners. */
    if (isGuestId(value.userId)) continue;
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push({ userId: String(value.userId), username: value.username || '', entries: n });
  }

  const months = [...byMonth.keys()].sort();
  console.log(`${COMMIT ? 'CONVERTING' : 'DRY RUN'} — ${months.length} month(s) with entries\n`);

  const converted = [];
  let grandTotal = 0;
  let grandPeople = 0;

  for (const month of months) {
    const people = byMonth.get(month);
    const total = people.reduce((s, p) => s + p.entries, 0);

    if (done.has(month)) {
      console.log(`  ${month}  SKIP — already converted by an earlier run`);
      continue;
    }

    const winner = await env.MARKETPLACE.get(`${WINNER_PREFIX}${month}`, 'json');
    if (winner && winner.username) {
      console.log(`  ${month}  SKIP — drawn already (won by ${winner.username}); converting would pay twice`);
      continue;
    }

    console.log(`  ${month}  ${people.length} people, ${total} entries -> Sigils`);
    if (COMMIT) {
      for (const p of people) {
        await addSigils(env, p.userId, p.username, p.entries, `${SOURCE}:${month}`);
      }
    }
    converted.push(month);
    grandTotal += total;
    grandPeople += people.length;
  }

  console.log('');
  if (!converted.length) {
    console.log('Nothing to do — every month is either drawn or already converted.');
    return;
  }

  console.log(`${COMMIT ? 'Converted' : 'Would convert'} ${grandTotal} entries across ${grandPeople} ledger rows `
    + `in ${converted.length} month(s): ${converted.join(', ')}`);

  if (!COMMIT) {
    console.log('\nNothing was written. Re-run with --commit to apply.');
    return;
  }

  /* The marker is written LAST, on purpose. If the run dies halfway, the
     month is not recorded and a re-run redoes it — which double-pays the
     people already credited, but only within one month, and is visible in
     their history. The alternative (marking first) would silently abandon
     everyone the crash never reached, with nothing to show it happened. */
  await env.MARKETPLACE.put(MARKER_KEY, JSON.stringify({
    months: [...done, ...converted].sort(),
    runs: [...(Array.isArray(marker.runs) ? marker.runs : []), {
      at: Date.now(), months: converted, entries: grandTotal, rows: grandPeople,
    }].slice(-20),
  }));

  console.log(`\nMarker written. A second run will skip: ${[...done, ...converted].sort().join(', ')}`);
  console.log('The gwe_ rows are left in place — nothing is deleted, so this stays auditable.');
}

/* Only when run as a command. Importing this module (the test does) must not
   kick off a migration against whatever database happens to be configured. */
const invokedDirectly = process.argv[1]
  && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
