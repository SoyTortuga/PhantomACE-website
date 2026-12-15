#!/usr/bin/env node
/* ══════════════════════════════════════════════
   REWRITE CLAIMED PASS KEYS ONTO THE HALVED LEVEL SCALE

     node server/scripts/migrate-pass-levels.js            (dry run)
     node server/scripts/migrate-pass-levels.js --commit   (for real)

   WHY THIS EXISTS. The Phamily Time pass was halved for the reduced
   schedule: the cap went 150 -> 75 and every reward level was halved with
   it. A reward's identity is its KEY, `level_track_type_rarity`, so halving
   the levels renamed every reward on the pass.

   WITHOUT THIS SCRIPT EVERY REWARD CLAIMED THIS MONTH COULD BE CLAIMED
   AGAIN. A viewer who claimed `85_follower_skull-skin_rare` has that exact
   string in their claimedRewards. The new table calls that same reward
   `43_follower_skull-skin_rare`, which is not in their list, so the pass
   would offer it to them a second time — and the duplicate-cosmetic path
   would pay them Sigils for a skin they already own. The old key, meanwhile,
   matches nothing and sits there for ever.

   So each stored key is rewritten to the name the reward now has. Nothing is
   granted, nothing is revoked: the same rewards stay claimed.

   WHAT IS DELIBERATELY NOT TOUCHED

     WATCH TIME AND LEVEL. `hours` is real watch time and `level` is derived
     from it, and neither is rescaled. That is the whole point of lowering
     the cap: the hours somebody has already watched now reach FURTHER up a
     shorter pass. Halving their progress alongside the pass would move
     everyone back to exactly where they started and make the change
     pointless. Somebody sitting on 120 hours is simply maxed now, which is
     the honest reading of 120 hours against a 75-hour pass.

     A LEVEL ABOVE THE NEW CAP. It needs no repair; the heartbeat clamps
     `level` to MAX_LEVEL on the next beat, and `hours` is meant to exceed it
     — the "Hours Watched" figure must keep telling the truth.

   WHAT IS REWRITTEN

     claimedRewards     the reward keys, level part halved
     claimedMilestones  raw level numbers, mapped onto the new ten-rung
                        ladder BY RUNG. The new ladder is exactly the old one
                        halved, so halving each value happens to give the
                        same answer today — the test asserts that. Position
                        is still the rule used, because it is the one that
                        stays correct if either ladder is ever retuned on its
                        own, and a silently-wrong milestone is invisible: it
                        hands back a badge and a title nobody notices twice.
     bestLevel          the all-time high-water mark, halved and capped, so
                        a past best still reads as a position on the pass
                        people can see rather than a number above its cap.

   NEVER TWICE, AND THE ROW ITSELF SAYS SO. Halving an already-halved key
   moves a claim down the pass again (71 -> 36) and hands back everything in
   between. Nothing about a migrated row makes that detectable by inspection:
   a milestone at 15 is rung 2 of the OLD ladder and rung 1 of the NEW one,
   and a reward key at `15_...` is equally valid before and after. So the
   value cannot guard itself — the row is STAMPED with `passScale: 75` and a
   stamped row is skipped.

   The stamp rather than only a marker key, because a marker is a single
   point of failure for the whole migration: lose it, or run against a
   restored database that predates it, and a second run silently shifts
   every claim down a rung. The stamp travels with the data it describes.
   The month marker is kept as well, so a re-run is cheap and its log says
   what happened, but correctness does not rest on it.
   ══════════════════════════════════════════════ */

import { pathToFileURL } from 'node:url';

import { createPool, waitForDatabase } from '../lib/db.js';
import { createKVStore } from '../lib/kv.js';
import { resolveDatabaseUrl } from '../lib/service-env.js';

export const MARKER_KEY = 'pass_level_migration';

/* The old cap and the new one. The halving rule is theirs, not a constant
   written twice. */
const OLD_MAX = 150;
const NEW_MAX = 75;

/* The two milestone ladders, matched rung for rung. */
const OLD_MILESTONES = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150];
const NEW_MILESTONES = [8, 15, 23, 30, 38, 45, 53, 60, 68, 75];

export function halveLevel(n) {
  return Math.max(1, Math.min(NEW_MAX, Math.round(Number(n) / 2)));
}

/** `85_follower_skull-skin_rare` -> `43_follower_skull-skin_rare`. */
export function halveRewardKey(key) {
  const m = String(key).match(/^(\d+)(_.+)$/);
  if (!m) return key;                       // not a level-keyed reward; leave it
  return halveLevel(m[1]) + m[2];
}

/** A milestone level, mapped by RUNG rather than by halving. */
export function mapMilestone(level) {
  const i = OLD_MILESTONES.indexOf(Number(level));
  return i >= 0 ? NEW_MILESTONES[i] : halveLevel(level);
}

function isCommit() {
  /* Read when run() is called, not when the module loads: a module-load
     constant is captured before a caller (the test, or a wrapper) can set
     argv, which silently turns every committed run into a dry run. */
  return process.argv.includes('--commit');
}

function arg(name, fallback = null) {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return i !== -1 ? true : fallback;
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

/* Exported and separated from main() so the rules above are testable against
   a fake store with no Postgres anywhere near it. See test-pass-levels.js. */
export async function run(env) {
  const COMMIT = isCommit();

  const marker = (await env.MARKETPLACE.get(MARKER_KEY, 'json')) || { months: [], runs: [] };
  const done = new Set(Array.isArray(marker.months) ? marker.months : []);

  /* pt_alltime_ rows share the pt_ prefix, so they come back in this scan
     and are filtered out — they are a different shape and are handled on
     their own pass below. */
  const rows = await env.MARKETPLACE.listValues({ prefix: 'pt_' });
  const monthRows = rows.filter(r => r && r.key && !r.key.startsWith('pt_alltime_'));

  const touchedMonths = new Set();
  let usersChanged = 0;
  let keysRewritten = 0;
  let milestonesRewritten = 0;
  let skippedMonths = 0;
  let alreadyStamped = 0;

  for (const row of monthRows) {
    const m = row.key.match(/^pt_(.+)_(\d{4}-\d{2})$/);
    if (!m) continue;
    const [, userId, mk] = m;

    if (done.has(mk)) { skippedMonths++; continue; }

    const d = row.value;
    if (!d || typeof d !== 'object') continue;

    /* The row says whether it has been done. Checked before the month
       marker so a lost or stale marker cannot cause a double-halve. */
    if (Number(d.passScale) === NEW_MAX) { alreadyStamped++; continue; }

    const oldRewards = Array.isArray(d.claimedRewards) ? d.claimedRewards : [];
    const oldMilestones = Array.isArray(d.claimedMilestones) ? d.claimedMilestones : [];
    /* A row with nothing claimed still gets stamped: it needs no rewrite,
       but leaving it unstamped means re-examining it on every future run
       and, worse, that a claim made between the deploy and the migration
       would look un-migrated. */
    if (!oldRewards.length && !oldMilestones.length) {
      if (COMMIT) {
        await env.MARKETPLACE.mutate(row.key, (cur) => {
          const c = cur && typeof cur === 'object' ? cur : d;
          if (Number(c.passScale) === NEW_MAX) return undefined;
          return { ...c, passScale: NEW_MAX };
        });
      }
      continue;
    }

    /* De-duplicated on the way out: two old levels can halve onto the same
       new level, and if both were claimed the new list would carry the same
       key twice, which countUnclaimed subtracts twice. */
    const newRewards = [...new Set(oldRewards.map(halveRewardKey))];
    const newMilestones = [...new Set(oldMilestones.map(mapMilestone))];

    touchedMonths.add(mk);
    usersChanged++;
    keysRewritten += oldRewards.length;
    milestonesRewritten += oldMilestones.length;

    if (COMMIT) {
      await env.MARKETPLACE.mutate(row.key, (cur) => {
        const c = cur && typeof cur === 'object' ? cur : d;
        /* Re-checked inside the lock: a heartbeat or a claim may have
           rewritten this row since it was read. */
        if (Number(c.passScale) === NEW_MAX) return undefined;
        const rw = Array.isArray(c.claimedRewards) ? c.claimedRewards : [];
        const ms = Array.isArray(c.claimedMilestones) ? c.claimedMilestones : [];
        return {
          ...c,
          claimedRewards: [...new Set(rw.map(halveRewardKey))],
          claimedMilestones: [...new Set(ms.map(mapMilestone))],
          passScale: NEW_MAX,
        };
      });
    } else {
      console.log(`  ${userId} ${mk}: ${oldRewards.length} reward key(s), ${oldMilestones.length} milestone(s)`);
    }
  }

  /* The all-time high-water mark, on its own pass: one row per user, not per
     month, so it is not covered by the month marker. Guarded by the value
     itself — a bestLevel already at or under the new cap has either been
     migrated or never exceeded it, and halving it again would be wrong. */
  let bestLevelsFixed = 0;
  for (const row of rows) {
    if (!row || !row.key || !row.key.startsWith('pt_alltime_')) continue;
    const d = row.value;
    if (!d || typeof d !== 'object') continue;
    const best = Number(d.bestLevel) || 0;
    if (best <= NEW_MAX) continue;

    bestLevelsFixed++;
    if (COMMIT) {
      await env.MARKETPLACE.mutate(row.key, (cur) => {
        const c = cur && typeof cur === 'object' ? cur : d;
        const b = Number(c.bestLevel) || 0;
        if (b <= NEW_MAX) return undefined;        // already done; decline the write
        return { ...c, bestLevel: halveLevel(b) };
      });
    }
  }

  console.log(`\n  users rewritten      ${usersChanged}`);
  console.log(`  reward keys          ${keysRewritten}`);
  console.log(`  milestone levels     ${milestonesRewritten}`);
  console.log(`  bestLevel capped     ${bestLevelsFixed}`);
  console.log(`  rows already stamped ${alreadyStamped}`);
  console.log(`  months skipped       ${skippedMonths} (already migrated)`);
  console.log(`  months touched       ${[...touchedMonths].sort().join(', ') || 'none'}`);

  if (!COMMIT) {
    console.log('\n  DRY RUN — nothing written. Re-run with --commit.');
    return { usersChanged, keysRewritten, milestonesRewritten, bestLevelsFixed, alreadyStamped, committed: false };
  }

  /* Written LAST. A crash before this leaves the months unrecorded, so the
     next run redoes them — the safe direction. Recording them first and then
     crashing would abandon everyone who had not been reached yet. */
  if (touchedMonths.size) {
    await env.MARKETPLACE.mutate(MARKER_KEY, (cur) => {
      const c = (cur && typeof cur === 'object') ? cur : { months: [], runs: [] };
      const months = new Set(Array.isArray(c.months) ? c.months : []);
      for (const mk of touchedMonths) months.add(mk);
      const runs = Array.isArray(c.runs) ? c.runs : [];
      runs.push({ at: new Date().toISOString(), users: usersChanged, keys: keysRewritten });
      /* Bounded: the run log is for reading after the fact, not an archive. */
      return { months: [...months].sort(), runs: runs.slice(-10) };
    });
  }

  console.log('\n  committed.');
  return { usersChanged, keysRewritten, milestonesRewritten, bestLevelsFixed, alreadyStamped, committed: true };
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

export { OLD_MAX, NEW_MAX, OLD_MILESTONES, NEW_MILESTONES };
