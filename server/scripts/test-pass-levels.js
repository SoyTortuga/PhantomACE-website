#!/usr/bin/env node
/* ══════════════════════════════════════════════
   THE HALVED PASS, and the migration that renames what people claimed

     node server/scripts/test-pass-levels.js

   The pass cap went 150 -> 75 and every reward level halved with it. A
   reward's identity is its key, `level_track_type_rarity`, so that renamed
   every reward on the pass. What has to hold:

     1. THE TABLE ITSELF. Nothing above the new cap, no duplicate keys, and
        the ten milestones on the new ladder. A duplicate key is the quiet
        one: the second reward under a repeated key is simply unreachable.

     2. A CLAIM SURVIVES THE RENAME. Without the migration, every reward
        claimed this month reads as unclaimed under its new key and can be
        claimed a second time — and the duplicate-cosmetic path pays Sigils
        for a skin the viewer already owns.

     3. MILESTONES MAP BY RUNG, NOT BY HALVING. The ladders are 15,30..150
        and 8,15..75. Halving is right by luck for the first two rungs and
        wrong above them (105 halves to 53, and 53 is a different rung's
        level). Position is right by construction.

     4. NEVER TWICE. Halving an already-halved key moves the claim down the
        pass again and hands back everything in between.

     5. PROGRESS IS NOT RESCALED. `hours` is real watch time. Halving it
        alongside the pass would put everyone back exactly where they
        started and make the whole change pointless.
   ══════════════════════════════════════════════ */

import {
  run, halveRewardKey, mapMilestone, halveLevel, MARKER_KEY,
  OLD_MILESTONES, NEW_MILESTONES, NEW_MAX,
} from './migrate-pass-levels.js';
import { rewardTablesFor, rewardKeyFor } from '../../functions/api/phamily-rewards.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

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
        return [...store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, v]) => ({ key, value: JSON.parse(v) }));
      },
      mutate(k, fn) {
        const run_ = async () => {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          await null;
          const next = await fn(cur);
          if (next !== undefined) store.set(k, JSON.stringify(next));
          return next === undefined ? cur : next;
        };
        chain = chain.then(run_, run_);
        return chain;
      },
    },
  };
}

const read = (env, k) => JSON.parse(env._store.get(k));
const commit = async (env) => {
  process.argv.push('--commit');
  try { return await run(env); } finally { process.argv = process.argv.filter(a => a !== '--commit'); }
};

/* ══ 1. THE TABLE ═══════════════════════════════ */
{
  const MONTHS = ['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-06'];
  let over = 0, dupes = [];
  for (const mk of MONTHS) {
    const t = rewardTablesFor(mk);
    for (const track of ['follower', 'phamily']) {
      for (const r of t[track]) if (r.level > NEW_MAX) over++;
      const keys = t[track].map(r => rewardKeyFor(r, track));
      dupes.push(...keys.filter((k, i) => keys.indexOf(k) !== i));
    }
    check(`${mk} milestones sit on the new ladder`, t.milestones.map(x => x.level), NEW_MILESTONES);
  }
  check('no reward is above the new cap', over, 0);
  check('no duplicate reward keys on any track', [...new Set(dupes)], []);

  /* The cap the handler enforces and the top of the table must agree, or
     the last rewards are unreachable. */
  const top = Math.max(...rewardTablesFor('2026-12').follower.map(r => r.level));
  ok(`the top follower reward (${top}) is reachable within the cap`, top <= NEW_MAX);
  check('the last milestone is exactly the cap', NEW_MILESTONES[NEW_MILESTONES.length - 1], NEW_MAX);
}

/* ══ 2. THE KEY REWRITE ═════════════════════════ */
{
  check('a reward key halves its level only',
    halveRewardKey('85_follower_skull-skin_rare'), '43_follower_skull-skin_rare');
  check('and .5 rounds up, as Math.round does',
    halveRewardKey('85_phamily_dice_rare'), '43_phamily_dice_rare');
  check('a low level never reaches zero',
    halveRewardKey('1_follower_giveaway_common'), '1_follower_giveaway_common');
  check('a key with no leading level is left alone',
    halveRewardKey('weird_key'), 'weird_key');
  check('a level is clamped to the cap', halveLevel(400), NEW_MAX);

  /* The rewrite must land on keys the NEW table actually contains, which is
     the only thing that makes a claim stay claimed. */
  const t = rewardTablesFor('2026-12');
  const live = new Set(t.follower.map(r => rewardKeyFor(r, 'follower')));
  const oldTop = ['142_follower_room-piece_rare', '85_follower_skull-skin_rare', '95_follower_dice_rare'];
  for (const k of oldTop) {
    const nk = halveRewardKey(k);
    ok(`${k} -> ${nk} exists in the new table`, live.has(nk));
  }
}

/* ══ 3. MILESTONES MAP BY RUNG ══════════════════ */
{
  check('every old rung maps to the matching new rung',
    OLD_MILESTONES.map(mapMilestone), NEW_MILESTONES);

  /* The case that proves it is position and not halving: rung 7. */
  check('rung 7 maps by position (105 -> 53)', mapMilestone(105), 53);
  check('and rung 5 does too (75 -> 38)', mapMilestone(75), 38);
  /* The new ladder is exactly the old one halved, so halving each value
     gives the same answer today. Pinned deliberately: if a future retune
     breaks that agreement, this says so rather than leaving two rules that
     silently disagree. */
  check('halving agrees with position on today\'s ladders',
    OLD_MILESTONES.map(halveLevel), OLD_MILESTONES.map(mapMilestone));

  /* And a value off the ladder still lands somewhere sane. */
  check('an off-ladder level falls back to halving', mapMilestone(50), 25);
}

/* ══ 4. A CLAIM SURVIVES THE RENAME ═════════════ */
{
  const env = makeEnv({
    'pt_1001_2026-12': {
      hours: 120, level: 120,
      claimedRewards: ['85_follower_skull-skin_rare', '142_follower_room-piece_rare'],
      claimedMilestones: [15, 30, 105],
    },
  });

  const dry = await run(env);
  check('a dry run reports the work', dry.usersChanged, 1);
  check('and writes nothing', read(env, 'pt_1001_2026-12').claimedRewards,
    ['85_follower_skull-skin_rare', '142_follower_room-piece_rare']);
  ok('and leaves no marker', !env._store.has(MARKER_KEY));

  await commit(env);
  const d = read(env, 'pt_1001_2026-12');
  check('reward keys are rewritten', d.claimedRewards,
    ['43_follower_skull-skin_rare', '71_follower_room-piece_rare']);
  check('milestones map by rung', d.claimedMilestones, [8, 15, 53]);

  /* The whole point of the change. */
  check('watch time is untouched', d.hours, 120);
  check('and so is the stored level', d.level, 120);
}

/* ══ 5. NEVER TWICE ═════════════════════════════ */
{
  const env = makeEnv({
    'pt_2002_2026-12': {
      hours: 40, claimedRewards: ['85_follower_skull-skin_rare'], claimedMilestones: [30],
    },
  });
  await commit(env);
  const once = read(env, 'pt_2002_2026-12');
  check('halved once', once.claimedRewards, ['43_follower_skull-skin_rare']);

  await commit(env);
  await commit(env);
  check('a second and third run change nothing', read(env, 'pt_2002_2026-12').claimedRewards,
    ['43_follower_skull-skin_rare']);
  check('and the milestone too (30 is rung 2, so it lands on 15)',
    read(env, 'pt_2002_2026-12').claimedMilestones, [15]);

  const marker = read(env, MARKER_KEY);
  check('the month is recorded once', marker.months, ['2026-12']);
  ok('and the run log is bounded', marker.runs.length <= 10);
}

/* ══ 5b. THE STAMP, NOT THE MARKER, IS THE GUARD ═

   A milestone at 15 is rung 2 of the old ladder and rung 1 of the new one,
   so a migrated row is indistinguishable from an unmigrated one by
   inspection. If correctness rested on the marker key, losing it — or
   running against a restored database that predates it — would shift every
   claim down a rung in silence. The row carries its own stamp. */
{
  const env = makeEnv({
    'pt_8008_2026-12': { hours: 50, claimedRewards: ['60_follower_giveaway_rare'], claimedMilestones: [30] },
  });
  await commit(env);
  check('migrated once', read(env, 'pt_8008_2026-12').claimedRewards, ['30_follower_giveaway_rare']);
  check('and the row is stamped', read(env, 'pt_8008_2026-12').passScale, 75);

  /* Now throw the marker away, exactly as a restore would. */
  env._store.delete(MARKER_KEY);
  const again = await commit(env);
  check('with the marker gone it still refuses to re-halve',
    read(env, 'pt_8008_2026-12').claimedRewards, ['30_follower_giveaway_rare']);
  check('and the milestone holds', read(env, 'pt_8008_2026-12').claimedMilestones, [15]);
  check('the row is reported as already stamped', again.alreadyStamped, 1);
  check('and nothing was rewritten', again.usersChanged, 0);
}

/* ══ 6. TWO LEVELS COLLAPSING ONTO ONE ══════════ */
{
  /* 9 and 10 both halve to 5. If both were claimed, the new list must not
     carry the same key twice — countUnclaimed subtracts the length. */
  const env = makeEnv({
    'pt_3003_2026-12': {
      hours: 20,
      claimedRewards: ['9_follower_giveaway_common', '10_follower_giveaway_common'],
      claimedMilestones: [15, 15],
    },
  });
  await commit(env);
  const d = read(env, 'pt_3003_2026-12');
  check('a collapsed pair is stored once', d.claimedRewards, ['5_follower_giveaway_common']);
  check('and so is a repeated milestone', d.claimedMilestones, [8]);
}

/* ══ 7. THE ALL-TIME HIGH-WATER MARK ════════════ */
{
  const env = makeEnv({
    'pt_alltime_4004': { totalHours: 300, bestLevel: 140, monthsActive: 3 },
    'pt_alltime_5005': { totalHours: 20, bestLevel: 20, monthsActive: 1 },
  });
  await commit(env);
  check('a best above the cap is halved', read(env, 'pt_alltime_4004').bestLevel, 70);
  check('one already within it is left alone', read(env, 'pt_alltime_5005').bestLevel, 20);
  check('and the rest of the row survives', read(env, 'pt_alltime_4004').totalHours, 300);

  /* It is guarded by its own value, not the month marker, so a re-run must
     still be safe. */
  await commit(env);
  check('a re-run does not halve it again', read(env, 'pt_alltime_4004').bestLevel, 70);
}

/* ══ 8. THE SCAN PICKS THE RIGHT ROWS ═══════════ */
{
  /* pt_alltime_ shares the pt_ prefix. Treated as a month row it would be
     parsed for a user id and a month and quietly mangled. */
  const env = makeEnv({
    'pt_alltime_6006': { bestLevel: 100 },
    'pt_6006_2026-12': { hours: 10, claimedRewards: ['30_follower_giveaway_uncommon'], claimedMilestones: [] },
    'sig_6006': { balance: 5 },
  });
  await commit(env);
  check('the month row was rewritten', read(env, 'pt_6006_2026-12').claimedRewards,
    ['15_follower_giveaway_uncommon']);
  check('the all-time row kept its shape', Object.keys(read(env, 'pt_alltime_6006')), ['bestLevel']);
  check('and an unrelated key was not touched', read(env, 'sig_6006'), { balance: 5 });
}

/* ══ 9. NOTHING TO DO IS NOT AN ERROR ═══════════ */
{
  const empty = makeEnv();
  const res = await commit(empty);
  check('an empty store migrates nothing', res.usersChanged, 0);
  ok('and records no month', !empty._store.has(MARKER_KEY));

  const noClaims = makeEnv({ 'pt_7007_2026-12': { hours: 3, claimedRewards: [], claimedMilestones: [] } });
  check('a user with no claims is not counted as rewritten', (await commit(noClaims)).usersChanged, 0);
  /* But it IS stamped, or a claim made between the deploy and this run
     would later look un-migrated. */
  check('and is stamped all the same', read(noClaims, 'pt_7007_2026-12').passScale, 75);
}

/* ══ 9b. THE CAP IS WRITTEN IN THREE PLACES ═════

   phamily-time.js clamps the level, quests.js credits watch minutes onto the
   same row, and the page draws the track. All three carry their own copy of
   the number. A stale one does not throw — it quietly disagrees: a quest
   pushing a level past a cap the pass enforces, or a track drawn to a length
   nobody can reach. */
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const rd = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

  const found = {};
  for (const [label, file] of [
    ['phamily-time', 'functions/api/phamily-time.js'],
    ['quests', 'functions/api/quests.js'],
    ['the page', 'js/pages/phamily-time.js'],
  ]) {
    const m = rd(file).match(/MAX_LEVEL\s*=\s*(\d+)/);
    found[label] = m ? Number(m[1]) : null;
  }
  check('all three copies of the cap agree', found, { 'phamily-time': NEW_MAX, quests: NEW_MAX, 'the page': NEW_MAX });

  /* And the table must not out-run whichever one is lowest. */
  const top = Math.max(...rewardTablesFor('2026-12').phamily.map(r => r.level));
  ok(`the tallest reward (${top}) is inside the cap`, top <= NEW_MAX);
}

/* ══ 10. THE MARKER IS MAPPED ═══════════════════ */
{
  const { SINGLETONS } = await import('../lib/registry.js');
  ok('pass_level_migration is in the registry', !!SINGLETONS[MARKER_KEY]);
  check('and never expires', SINGLETONS[MARKER_KEY].expiry, 'none');
}

if (failures.length) {
  console.log(`\n[pass-levels] ${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log('  FAIL: ' + f);
  process.exit(1);
}
console.log(`[pass-levels] ${passed} assertions passed.`);
