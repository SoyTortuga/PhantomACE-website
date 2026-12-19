#!/usr/bin/env node
/* ══════════════════════════════════════════════
   LEADERBOARDS — every board a player can earn on is one they can see

     node server/scripts/test-leaderboard-tabs.js

   MTGBBB once had a board on the server and nowhere to show it. Its board
   was written by the game's own end.js from the room's computed scores, it
   was serverOnly, and it settled a monthly prize with all the rest — so
   chat played a whole box crack for points that were recorded, awarded,
   and shown to nobody. Nothing failed; the board was simply invisible.

   That is the invariant this file exists for, and it survives the boards
   moving off /community-leaderboards.html and onto the games themselves.
   Only the second half changed:

     BOARDS in functions/api/leaderboards.js  — what the server keeps
     GameBoard.mount(...) in games/<g>/       — where a player sees it

   A board may legitimately have no mount of its own, but that has to be
   DECLARED, so the next board added to the server is either drawn or
   deliberately not.
   ══════════════════════════════════════════════ */

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

/* ── Boards the server keeps ─────────────────────────────────────────── */
const api = read('functions/api/leaderboards.js');
const serverBlock = /const BOARDS = \{([\s\S]*?)\n\};/.exec(api);
ok('the server declares its boards', !!serverBlock);
const serverBoards = [...serverBlock[1].matchAll(/^\s*'([a-z0-9-]+)':/gm)].map(m => m[1]);
ok('and there are several of them', serverBoards.length > 5);

/* ── Where a player actually sees one ────────────────────────────────── */
const GAME_FILES = [
  'games/commander-bingo/index.html',
  'games/mana-clash/index.html',
  'games/mtgbbb/index.html',
  'games/skull-clicker/index.html',
];

const mounted = [];
for (const f of GAME_FILES) {
  ok(`${f} exists`, existsSync(join(REPO, f)));
  const src = read(f);
  for (const m of src.matchAll(/GameBoard\.mount\(\s*'[^']+'\s*,\s*\{[^}]*?game:\s*'([a-z0-9-]+)'/g)) {
    mounted.push(m[1]);
  }
}
ok('games mount boards of their own', mounted.length >= 4);

/* ── Boards with no mount, and why ───────────────────────────────────── */
const NO_MOUNT_OF_ITS_OWN = {
  'skull-clicker':
    'Skull Clicker has its own richer Ranks tab (season vs all-time) reading ' +
    '/api/skull-clicker directly; the shared board would be a downgrade',
  'phamily-time':
    'a derived view, drawn by the community boards on /community-leaderboards.html',
};

{
  const unseen = serverBoards.filter(g => !mounted.includes(g) && !(g in NO_MOUNT_OF_ITS_OWN));
  check('every board the server keeps is shown somewhere, or says why not', unseen, []);

  const stale = Object.keys(NO_MOUNT_OF_ITS_OWN).filter(g => !serverBoards.includes(g));
  check('and nothing is excused that the server no longer keeps', stale, []);

  check('and nothing is mounted that the server does not keep',
    mounted.filter(g => !serverBoards.includes(g)), []);
}

/* ── A mount needs an element to render into ─────────────────────────── */
{
  for (const f of GAME_FILES) {
    const src = read(f);
    for (const m of src.matchAll(/GameBoard\.mount\(\s*'#([A-Za-z0-9_-]+)'/g)) {
      ok(`${f}: #${m[1]} exists to mount into`,
        new RegExp(`id="${m[1]}"`).test(src));
    }
    if (/GameBoard\.mount\(/.test(src)) {
      ok(`${f}: loads game-board.js`, /src="\/js\/game-board\.js"/.test(src));
      /* The board applies earned name effects, which need the variants helper. */
      ok(`${f}: loads cosmetic-variants.js`, /src="\/js\/cosmetic-variants\.js"/.test(src));
    }
  }
}

/* ── The claim the exemptions make must be true ──────────────────────── */
{
  const sc = read('games/skull-clicker/index.html');
  ok('Skull Clicker really does have its own board',
    /api\/skull-clicker\?board=/.test(sc));
  ok('and it is not also mounting the shared one',
    !/GameBoard\.mount/.test(sc));
}

/* ── MTGBBB specifically, since it is the one that was missing ───────── */
{
  ok('MTGBBB is kept by the server', serverBoards.includes('mtgbbb'));
  ok('and a player can see it', mounted.includes('mtgbbb'));
  const mb = read('games/mtgbbb/index.html');
  /* Points, not Bingos: mtgbbb-scoring pays for rare and mythic pulls as
     well as for lines, so a score is not a count of bingos. */
  ok('and it is labelled Points', /title:\s*'Top Scores'/.test(mb) || /Points/.test(mb));
}

/* ── The central page no longer claims to draw them ──────────────────── */
{
  const html = read('community-leaderboards.html');
  check('no game tabs are left behind',
    [...html.matchAll(/data-board="([a-z0-9-]+)"/g)].map(m => m[1]), []);
  ok('but the community boards are still there', /id="communityBoards"/.test(html));
  ok('and it says where the game boards went', /games\.html/.test(html));
}

/* ── Report ─────────────────────────────────────────────────────────── */
if (failures.length) {
  console.error(`\n✗ ${failures.length} failed, ${passed} passed\n`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`[leaderboard-tabs] ${passed} assertions passed.`);
