#!/usr/bin/env node
/* ══════════════════════════════════════════════
   PHAMILY QUESTS — test suite

     node server/scripts/test-quests.js   (run from the server/ directory)

   The four things that actually matter about a quest are pinned here:

     - it completes ONLY when its goal is actually met (progress is read
       server-side from real signals, never from the request),
     - claiming it pays EXACTLY ONCE — a second claim, or two at the same
       instant, is a no-op, verified against the giveaway ledger and the
       Phamily minutes that must not move twice,
     - a new week (a different weekKey) is a fresh row: nothing stays claimed
       and last week's signals no longer count, and
     - a completed claim WRITES a notice, which the bell announces, and an ack
       clears it.

   No database: the KV shim is faked in memory with the same behaviour the real
   DAL has (serialised mutate() per key, listValues by prefix), and the clock is
   pinned so weekKey/monthKey are deterministic.
   ══════════════════════════════════════════════ */

/* ── A clock the tests control ───────────────────────────────────────────
   Thursday, Oct 15 2026, noon Pacific — mid-week and mid-month, so the ISO
   week (Mon Oct 12 – Sun Oct 18) sits entirely inside October. */
const RealDate = Date;
let FAKE_NOW = RealDate.parse('2026-10-15T19:00:00Z');
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(FAKE_NOW); }
  static now() { return FAKE_NOW; }
};
const setNow = (iso) => { FAKE_NOW = RealDate.parse(iso); };

import * as quests from '../../functions/api/quests.js';
import { weekKey, monthKey } from '../../functions/api/season-time.js';
import { sigilKey } from '../../functions/api/sigils.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

function makeEnv() {
  const store = new Map();
  const chains = new Map();
  return {
    MARKETPLACE: {
      async get(k, t) { if (!store.has(k)) return null; const r = store.get(k); return t === 'json' ? JSON.parse(r) : r; },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      async mutate(k, fn) {
        const prev = chains.get(k) || Promise.resolve();
        const run = prev.then(async () => {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          const next = await fn(cur);
          if (next === undefined) return cur;
          store.set(k, JSON.stringify(next));
          return JSON.parse(store.get(k));
        });
        chains.set(k, run.then(() => {}, () => {}));
        return run;
      },
      async listValues({ prefix }) {
        const out = [];
        for (const [name, raw] of store) if (name.startsWith(prefix)) out.push({ name, value: JSON.parse(raw) });
        return out;
      },
    },
    _store: store,
  };
}

const UID = '42';
const USER = { user_id: UID, display_name: 'Quester' };
const cookie = () => `pham_session=${encodeURIComponent(JSON.stringify(USER))}`;

async function get(env, withSession = true) {
  const headers = {};
  if (withSession) headers.Cookie = cookie();
  const res = await quests.onRequestGet({ env, request: new Request('https://t.local/api/quests', { headers }) });
  return { status: res.status, data: await res.json() };
}
async function post(env, body, withSession = true) {
  const headers = { 'Content-Type': 'application/json' };
  if (withSession) headers.Cookie = cookie();
  const res = await quests.onRequestPost({
    env, request: new Request('https://t.local/api/quests', { method: 'POST', headers, body: JSON.stringify(body) }),
  });
  return { status: res.status, data: await res.json() };
}

/* Seed every signal the W42 quests read, all inside that week. */
function seedAll(env) {
  const streams = [];
  for (let day = 12; day <= 18; day++) streams.push({ streamId: 's' + day, at: Date.UTC(2026, 9, day, 19, 0, 0) });
  env._store.set(`ci_${UID}`, JSON.stringify({ userId: UID, username: 'Quester', streams }));
  env._store.set(`pt_${UID}_2026-10`, JSON.stringify({
    userId: UID, month: '2026-10', hours: 0, level: 0,
    /* Four days inside W42 (Mon Oct 12 - Sun Oct 18) totalling eight hours,
       so both watch-shaped quests are satisfied: Faithful wants 4 separate
       days, Keep the Vigil wants 6 hours. One day of 7 hours covered the
       hours and not the days, which only started to matter when Faithful
       rotated into this week. */
    claimedRewards: [], claimedMilestones: [],
    attendance: { '13': 2, '14': 2, '15': 2, '16': 2 }, lastHeartbeat: 0,
  }));
  env._store.set(`roomvisits_${UID}_2026-W42`, JSON.stringify({ count: 3 }));
  env._store.set('lb_memory_match', JSON.stringify([{ id: UID, name: 'Quester', score: 20, updatedAt: Date.UTC(2026, 9, 15, 19, 0, 0) }]));
  /* Steel Trap and Ten Thousand Hands both read the per-player weekly row,
     not the leaderboard — the board caps at 50, so progress kept there did
     not exist for anyone outside the cap. */
  env._store.set(`mmweek_${UID}_2026-W42`, JSON.stringify({ wk: '2026-W42', games: 6, bestMoves: 20 }));
}
const ledger = (env) => {
  const raw = env._store.get(sigilKey(UID));
  if (!raw) return null;
  const rec = JSON.parse(raw);
  /* The quest tests assert on `entries`; the purse calls it `balance`. */
  return { ...rec, entries: rec.balance };
};
const ptHours = (env, month = monthKey()) => {
  const raw = env._store.get(`pt_${UID}_${month}`);
  return raw ? JSON.parse(raw).hours : null;
};

async function main() {
  const WK = weekKey();
  check('the test week is W42', WK, '2026-W42');
  const active = quests.questsForWeek(WK);
  check('W42 offers four quests', active.length, 4);
  /* Both reward kinds exist in the POOL. Asserting it of one week's window
     made the check break every time the pool grew, which says nothing about
     whether the rewards work. */
  ok('the catalogue pays pass minutes somewhere',
    quests.CATALOG.some(q => q.reward.type === 'minutes'));
  ok('and giveaway entries somewhere',
    quests.CATALOG.some(q => q.reward.type === 'entries'));
  ok('this week pays at least one of them',
    active.some(q => q.reward.type === 'entries' || q.reward.type === 'minutes'));

  /* ── 1. A quest is not complete, and cannot be claimed, until its goal is
     actually met ── */
  {
    const env = makeEnv();
    const g = await get(env);
    check('unmet: GET succeeds', g.status, 200);
    check('unmet: nothing reads complete', g.data.quests.filter(q => q.completed).map(q => q.id), []);
    check('unmet: nothing reads claimed', g.data.quests.filter(q => q.claimed).map(q => q.id), []);

    /* Whichever quest this week actually offers, rather than a hardcoded id:
       the rotation moves when the catalogue grows, and a test that names a
       quest not on offer is testing "No such quest this week" by accident. */
    const claim = await post(env, { action: 'claim', questId: active[0].id });
    check('unmet: claim is refused', claim.status, 400);
    check('unmet: and says why', claim.data.error, 'Quest not complete yet');

    /* And a quest that is NOT on offer is refused for that reason, which is
       a different answer and worth keeping distinct. */
    const offWeek = quests.CATALOG.find(q => !active.some(a => a.id === q.id));
    const off = await post(env, { action: 'claim', questId: offWeek.id });
    check('unmet: a quest not offered this week says so', off.data.error, 'No such quest this week');
    check('unmet: no entries were paid', ledger(env), null);
  }

  /* ── 2. Met goals complete; each claim pays once; a notice is written ── */
  {
    const env = makeEnv();
    seedAll(env);

    const g = await get(env);
    check('met: every active quest reads complete',
      g.data.quests.filter(q => q.completed).map(q => q.id).sort(), active.map(q => q.id).sort());
    check('met: none claimed yet', g.data.quests.filter(q => q.claimed).map(q => q.id), []);

    let expectedEntries = 0;
    let expectedMinutes = 0;
    for (const q of active) {
      const r = await post(env, { action: 'claim', questId: q.id });
      check(`met: claiming ${q.id} succeeds`, r.status, 200);
      if (q.reward.type === 'entries') expectedEntries += q.reward.amount;
      if (q.reward.type === 'minutes') expectedMinutes += q.reward.amount;
      const again = await post(env, { action: 'claim', questId: q.id });
      check(`met: a second claim of ${q.id} is refused`, again.status, 400);
      check(`met: and named already claimed for ${q.id}`, again.data.error, 'Already claimed');
    }

    check('pay-once: the ledger holds the summed entries, not more',
      (ledger(env) || {}).entries, expectedEntries);
    check('pay-once: pass hours rose by the minutes reward exactly once',
      ptHours(env), Math.round((expectedMinutes / 60) * 10) / 10);

    const after = await get(env);
    check('notice: one notice was written per claimed quest', (after.data.notices || []).length, active.length);
    ok('notice: each carries the quest it is for',
      after.data.notices.every(n => n.questId && n.title && n.reward));
    check('after claiming, every quest reads claimed',
      after.data.quests.filter(q => q.claimed).map(q => q.id).sort(), active.map(q => q.id).sort());

    const ack = await post(env, { action: 'ack-notices' });
    check('ack: succeeds', ack.status, 200);
    check('ack: clears the notices the bell has announced', (await get(env)).data.notices, []);
  }

  /* ── 3. Two claims of the same quest at the same instant pay once ── */
  {
    const env = makeEnv();
    seedAll(env);
    const entriesQuest = active.find(q => q.reward.type === 'entries');
    const [a, b] = await Promise.all([
      post(env, { action: 'claim', questId: entriesQuest.id }),
      post(env, { action: 'claim', questId: entriesQuest.id }),
    ]);
    check('race: exactly one claim succeeds', [a.status, b.status].filter(s => s === 200).length, 1);
    check('race: the other is refused as already claimed',
      [a, b].find(r => r.status !== 200).data.error, 'Already claimed');
    check('race: the ledger was paid once', (ledger(env) || {}).entries, entriesQuest.reward.amount);
  }

  /* ── 4. A new week is a fresh row: nothing claimed, last week's signals
     no longer count ── */
  {
    const env = makeEnv();
    seedAll(env);
    for (const q of active) await post(env, { action: 'claim', questId: q.id });
    check('rollover: W42 quests were all claimed first',
      (await get(env)).data.quests.every(q => q.claimed), true);

    setNow('2026-10-22T19:00:00Z');
    const nextWk = weekKey();
    check('the clock has rolled to the next week', nextWk, '2026-W43');
    const g = await get(env);
    check('rollover: a fresh week logs you in', g.data.loggedIn, true);
    check('rollover: nothing is claimed in the new week', g.data.quests.filter(q => q.claimed).map(q => q.id), []);
    check('rollover: last week\'s signals do not carry over',
      g.data.quests.filter(q => q.completed).map(q => q.id), []);
    setNow('2026-10-15T19:00:00Z');
  }

  /* ── 4b. STEEL TRAP IS ACHIEVABLE BY THE PEOPLE IT IS FOR ────────────
     The quest ("clear a 20-pair board in 24 moves or fewer this week") used
     to be decided from `updatedAt`, which memory-match only moves when a run
     IMPROVES the record. Anyone whose best was already 24 or fewer could
     never complete it however many qualifying games they played — it was
     impossible for exactly the players good enough for it. It now reads
     `weekBest`, stamped on every recorded run.

     Played through the REAL memory-match handler, because the bug lived in
     the seam between the two files: a seeded row would have proved nothing
     about what the game actually writes. */
  {
    const { onRequestPost: mmPost } = await import('../../functions/api/memory-match.js');

    /* W41 is one of the weeks steel-trap rotates into; W42 is not. */
    setNow('2026-10-08T19:00:00Z');
    const wk41 = weekKey();
    check('steel-trap: the clock is in W41', wk41, '2026-W41');
    ok('steel-trap: and W41 offers it', quests.questsForWeek(wk41).some(q => q.id === 'steel-trap'));

    const playPerfectly = async (env, misses = 0) => {
      const mm = async (body) => {
        const res = await mmPost({ env, request: new Request('https://t.local/api/memory-match', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie() },
          body: JSON.stringify(body),
        }) });
        return { status: res.status, data: await res.json() };
      };
      const start = await mm({ action: 'start', set: 'default' });
      /* The test can see the deck the client never gets. */
      const deck = JSON.parse(env._store.get('mm_game_' + UID)).deck;
      const byPair = {};
      deck.forEach((p, i) => { (byPair[p] = byPair[p] || []).push(i); });
      const groups = Object.values(byPair);
      let seq = 0;
      const flip = (i) => mm({ action: 'flip', gameId: start.data.gameId, index: i, seq: seq++ });
      for (let m = 0; m < misses; m++) {
        await flip(groups[m][0]);
        await flip(groups[m + 1][0]);
      }
      let last = null;
      for (const [x, y] of groups) {
        await flip(x);
        last = await flip(y);
      }
      return { start, last };
    };

    const env = makeEnv();

    /* The dead state exactly: a standing record of 20 — already better than
       the 24 the quest asks for — set in an earlier week. */
    env._store.set('lb_memory_match', JSON.stringify([
      { id: UID, name: 'Quester', score: 20, updatedAt: RealDate.parse('2026-09-24T19:00:00Z') },
    ]));
    const before = (await get(env)).data.quests.find(q => q.id === 'steel-trap');
    check('steel-trap: a standing record alone does not complete it', before.completed, false);

    /* A perfect 20-pair game: 20 moves, which beats the quest's 24 but does
       NOT beat the stored 20 — the early-return path that never advanced
       `updatedAt`, and the whole reason the quest was unreachable. */
    const { start, last } = await playPerfectly(env);
    check('steel-trap: the game starts on the 20-pair deck', start.data.pairs, 20);
    ok('steel-trap: the board was cleared', last && last.data.done === true);
    check('steel-trap: in 20 moves', last.data.moves, 20);
    check('steel-trap: which did not beat the standing record', last.data.improved, false);

    const row = JSON.parse(env._store.get('lb_memory_match')).find(e => e.id === UID);
    check('steel-trap: the all-time record is untouched', row.score, 20);
    /* The week is recorded in the player's OWN row, which exists whatever
       their rank — the leaderboard caps at 50 and would simply not hold one
       for most players. */
    const week = JSON.parse(env._store.get(`mmweek_${UID}_${wk41}`));
    check('steel-trap: and the week is recorded off the board', [week.games, week.bestMoves], [1, 20]);

    const after = (await get(env)).data.quests.find(q => q.id === 'steel-trap');
    check('steel-trap: the quest now completes', after.completed, true);
    check('steel-trap: and pays out', (await post(env, { action: 'claim', questId: 'steel-trap' })).status, 200);

    /* Next week it is a fresh ask: this week's run must not satisfy it.
       W42, which is the following week and also offers it — the catalogue
       grew to eight quests, so the rotation's weeks are not what they were. */
    setNow('2026-10-15T19:00:00Z');
    check('steel-trap: the clock has rolled to W42', weekKey(), '2026-W42');
    ok('steel-trap: which also offers it', quests.questsForWeek(weekKey()).some(q => q.id === 'steel-trap'));
    check('steel-trap: last week\u2019s run does not carry over',
      (await get(env)).data.quests.find(q => q.id === 'steel-trap').completed, false);

    /* And a run that is genuinely too slow still does not count — the fix
       must not have turned the quest into "play at all". */
    setNow('2026-10-08T19:00:00Z');
    const slow = makeEnv();
    const slowRun = await playPerfectly(slow, 10);
    check('steel-trap: the slow run took more than 24 moves', slowRun.last.data.moves, 30);
    check('steel-trap: so it does not complete the quest',
      (await get(slow)).data.quests.find(q => q.id === 'steel-trap').completed, false);

    setNow('2026-10-15T19:00:00Z');
  }

  /* ── 4c. A PLAYER OFF THE BOARD STILL HAS A WEEK ─────────────────
     lb_memory_match keeps 50 rows. Quest progress was briefly stamped onto
     that row, which meant the 51st-best player had nowhere for it to live and
     the quest was quietly impossible for them -- the same shape as the bug
     that stamp was added to fix, one layer down. The weekly row is the
     player's own and exists whatever their rank, so the test is a player with
     no leaderboard row at all. */
  {
    setNow('2026-10-08T19:00:00Z');
    const wk41 = weekKey();
    const env = makeEnv();

    /* A full board of fifty other people, none of them this player. */
    env._store.set('lb_memory_match', JSON.stringify(
      Array.from({ length: 50 }, (_, i) => ({
        id: String(2000 + i), name: 'Rival' + i, score: 20 + i, updatedAt: 1,
      }))
    ));
    /* Their own week, recorded off the board. */
    env._store.set(`mmweek_${UID}_${wk41}`, JSON.stringify({ wk: wk41, games: 2, bestMoves: 22 }));

    const q = (await get(env)).data.quests.find(x => x.id === 'steel-trap');
    ok('off-board: W41 offers steel-trap', !!q);
    check('off-board: a player with no leaderboard row still completes it', q.completed, true);
    check('off-board: and is paid', (await post(env, { action: 'claim', questId: 'steel-trap' })).status, 200);
    setNow('2026-10-15T19:00:00Z');
  }

  /* ── 4d. Ten Thousand Hands ─────────────────────────────
     Playing rather than playing WELL. Steel Trap rewards a near-perfect run
     and only the best few can reach it; this one asks for five finished games
     and is reachable by anyone who turns up. Counted by the server, which
     deals the deck, so there is nothing to forge. */
  {
    setNow('2026-10-22T19:00:00Z');
    const wk = weekKey();
    ok('hands: W43 offers it', quests.questsForWeek(wk).some(q => q.id === 'ten-thousand-hands'));

    const env = makeEnv();
    const progress = async () => {
      const q = (await get(env)).data.quests.find(x => x.id === 'ten-thousand-hands');
      return [q.progress, q.completed];
    };
    check('hands: nothing played reads zero', await progress(), [0, false]);

    env._store.set(`mmweek_${UID}_${wk}`, JSON.stringify({ wk, games: 4, bestMoves: 30 }));
    check('hands: four games is not five', await progress(), [4, false]);

    env._store.set(`mmweek_${UID}_${wk}`, JSON.stringify({ wk, games: 5, bestMoves: 30 }));
    check('hands: five completes it, however badly they played', await progress(), [5, true]);

    /* Last week's games are last week's. */
    env._store.set(`mmweek_${UID}_2026-W42`, JSON.stringify({ wk: '2026-W42', games: 99, bestMoves: 20 }));
    env._store.delete(`mmweek_${UID}_${wk}`);
    check('hands: last week does not carry over', await progress(), [0, false]);
    setNow('2026-10-15T19:00:00Z');
  }

  /* ── 4e. Loose Tongues ───────────────────────────────
     The forum count comes from SQL, and there is no database here -- getPool
     throws, which must read as zero rather than taking the whole quests page
     down with it. That is the behaviour worth pinning at this level; the
     query itself is exercised against a real Postgres in the forum suites. */
  {
    setNow('2026-11-05T19:00:00Z');
    const wk = weekKey();
    ok('tongues: its week offers it', quests.questsForWeek(wk).some(q => q.id === 'loose-tongues'));

    const env = makeEnv();
    const res = await get(env);
    check('tongues: the page still answers with no database', res.status, 200);
    const q = res.data.quests.find(x => x.id === 'loose-tongues');
    check('tongues: and the signal reads zero rather than throwing', [q.progress, q.completed], [0, false]);
    check('tongues: it cannot be claimed on nothing',
      (await post(env, { action: 'claim', questId: 'loose-tongues' })).status, 400);
    setNow('2026-10-15T19:00:00Z');
  }

  /* ── 5. Logged-out shape: the quests show, progress does not ── */
  {
    const env = makeEnv();
    const g = await get(env, false);
    check('anon: GET still lists the week\'s quests', g.data.quests.length, 4);
    check('anon: not logged in', g.data.loggedIn, false);
    const claim = await post(env, { action: 'claim', questId: 'answer-call' }, false);
    check('anon: a claim is refused with 401', claim.status, 401);
  }

  if (failures.length) {
    console.error(`\n[quests] ${failures.length} FAILED:\n  - ` + failures.join('\n  - '));
    process.exit(1);
  }
  console.log(`[quests] ${passed} assertions passed.`);
}

main().catch((err) => { console.error('[quests]', err); process.exit(1); });
