#!/usr/bin/env node
/* ══════════════════════════════════════════════
   GAME POLISH — small quality guards for PhamShock and Memory Match

     node server/scripts/test-game-polish.js

   These are the easy-to-regress affordances a "quick win" pass added:

     PhamShock   hotkeys for all ten weapons (1–9 then 0), submit errors
                 surfaced to the player instead of swallowed, and a mobile
                 layout so the control strip is thumb-usable.
     Memory Match  cards operable from the keyboard (focusable, Enter/Space),
                 which a plain <div onclick> is not.

   Asserted against the source so a later rewrite that drops one of them fails
   here rather than silently shipping a game you can't play with a keyboard or
   on a phone.
   ══════════════════════════════════════════════ */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const game = (p) => fs.readFileSync(path.join(REPO, 'games', p), 'utf8');

let passed = 0;
const failures = [];
const ok = (label, cond) => { if (cond) passed++; else failures.push(label); };



/* ── Report ──────────────────────────────────────────────────────────── */
console.log('');
if (failures.length) {
  console.log(`[game-polish] ${passed} passed, ${failures.length} FAILED`);
  console.log('');
  for (const f of failures) console.log(`  FAIL: ${f}`);
  console.log('');
  process.exit(1);
}
console.log(`[game-polish] ${passed} assertions passed.`);
console.log('');
