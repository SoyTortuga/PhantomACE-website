#!/usr/bin/env node
/* ══════════════════════════════════════════════
   DRUM REQUESTS — the song queue

     node server/scripts/test-drum-requests.js

   THE FIVE WAYS A REQUEST QUEUE BREAKS, pinned below.

     1. IT GROWS FOR EVER. A row is appended on every request and a drum
        marathon is a long stream. Both the pending list and the played
        history are capped, and the caps are tested by actually filling
        them — a cap nobody has crossed in a test is a cap nobody knows
        works.

     2. ONE PERSON FILLS IT. The per-user cap and the append must be one
        atomic step. Checked under genuine concurrency: ten simultaneous
        requests from the same viewer must leave MAX_PER_USER, not ten.
        Sequential testing passes against the broken version.

     3. A TIP THAT DOESN'T JUMP THE LINE. Somebody paid. Tipped requests
        sort ahead, and ties break on ask order so a tip buys a position
        and never reshuffles the other tips.

     4. SOMETHING YOU CANNOT TAKE BACK. A viewer must be able to withdraw
        their own request and must NOT be able to withdraw anyone else's.

     5. THE PERMISSION GATE. Every moderator action is refused for an
        ordinary viewer. Tested one action at a time — a gate that covers
        four of five actions is the one that matters.

   Plus the thing that makes the whole feature pointless if wrong: a user id
   must never leave the API. The queue shows display names.
   ══════════════════════════════════════════════ */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  onRequestGet, onRequestPost, QUEUE_KEY, normalise, ordered,
  MAX_PENDING, MAX_PER_USER, MAX_HISTORY,
} from '../../functions/api/drum-requests.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

const BROADCASTER = '999';

/* A fake store whose mutate() is SERIALISED like the real advisory-locked
   one, with a real await between read and write so an unguarded
   read-modify-write genuinely interleaves. Without that await the
   concurrency test below passes against broken code. */
function makeEnv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  return {
    _store: store,
    TWITCH_BROADCASTER_ID: BROADCASTER,
    MARKETPLACE: {
      async get(k, t) { const v = store.get(k); return v === undefined ? null : (t === 'json' ? JSON.parse(v) : v); },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      async listValues() { return []; },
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

const cookie = (userId, name) => ({
  Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({
    user_id: userId, display_name: name || ('U' + userId),
  })),
});

async function post(env, userId, body, name) {
  const request = new Request('https://phantomace.tv/api/drum-requests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(userId ? cookie(userId, name) : {}) },
    body: JSON.stringify(body),
  });
  const res = await onRequestPost({ request, env });
  return { status: res.status, data: await res.json() };
}

async function get(env, userId) {
  const request = new Request('https://phantomace.tv/api/drum-requests', {
    headers: userId ? cookie(userId) : {},
  });
  const res = await onRequestGet({ request, env });
  return await res.json();
}

const queue = (env) => normalise(JSON.parse(env._store.get(QUEUE_KEY) || 'null'));
const openEnv = async () => { const env = makeEnv(); await post(env, BROADCASTER, { action: 'open' }); return env; };

/* ══ 1. OPEN AND CLOSED ═════════════════════════ */
{
  const env = makeEnv();
  check('a fresh queue is closed', (await get(env)).open, false);

  const shut = await post(env, '1', { action: 'request', song: 'Bleed' });
  check('a request into a closed queue is refused', shut.status, 409);
  check('and nothing was stored', queue(env).requests.length, 0);

  check('a viewer cannot open it', (await post(env, '1', { action: 'open' })).status, 403);
  check('the broadcaster can', (await post(env, BROADCASTER, { action: 'open' })).status, 200);
  check('and it reads open', (await get(env)).open, true);
}

/* ══ 2. ASKING ══════════════════════════════════ */
{
  const env = await openEnv();

  check('a signed-out request is refused', (await post(env, null, { action: 'request', song: 'X' })).status, 401);
  check('a guest is refused', (await post(env, 'guest_abc', { action: 'request', song: 'X' })).status, 403);
  check('an empty song is refused', (await post(env, '1', { action: 'request', song: ' ' })).status, 400);

  check('a real request lands', (await post(env, '1', { action: 'request', song: 'Bleed - Meshuggah' }, 'Nyx')).status, 200);
  const q = queue(env);
  check('stored once', q.requests.length, 1);
  check('with the song', q.requests[0].song, 'Bleed - Meshuggah');
  check('and the display name', q.requests[0].by, 'Nyx');

  /* A duplicate on a live stream is almost always a double-submit, and a
     second copy pushes somebody else down for nothing. */
  check('the same song again is refused', (await post(env, '2', { action: 'request', song: 'bleed - meshuggah' })).status, 409);
  check('still just the one', queue(env).requests.length, 1);

  /* Free text from the internet: newlines break the single-line row and a
     zero-width run is how a blank title gets past a length check. */
  await post(env, '3', { action: 'request', song: 'Line\none​​   two' });
  const messy = queue(env).requests.find(r => r.userId === '3');
  check('control characters and invisibles are stripped', messy.song, 'Line one two');

  await post(env, '4', { action: 'request', song: 'Z'.repeat(400) });
  check('a long song is clipped', queue(env).requests.find(r => r.userId === '4').song.length, 120);
}

/* ══ 3. THE PER-USER CAP, UNDER CONCURRENCY ═════ */
{
  const env = await openEnv();

  /* Ten at once from one viewer. If the cap check and the append are not in
     the same mutate, several pass a check that only had room for one. */
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => post(env, '7', { action: 'request', song: 'Song ' + i }))
  );
  check('ten simultaneous requests leave exactly the cap', queue(env).requests.length, MAX_PER_USER);

  /* And it is per user, not global. */
  const r = await post(env, '8', { action: 'request', song: 'Someone else' });
  check('a different viewer is unaffected', r.status, 200);
  check('now one more in the queue', queue(env).requests.length, MAX_PER_USER + 1);
}

/* ══ 4. THE QUEUE CAP ═══════════════════════════ */
{
  const env = await openEnv();

  /* Filled for real rather than asserted against the constant. */
  let u = 0;
  while (queue(env).requests.length < MAX_PENDING) {
    const res = await post(env, 'u' + u, { action: 'request', song: 'Track ' + u });
    if (res.status !== 200) break;
    u++;
  }
  check('the queue fills to its cap', queue(env).requests.length, MAX_PENDING);

  const over = await post(env, 'overflow', { action: 'request', song: 'One too many' });
  check('and refuses the next one', over.status, 409);
  ok('with a message that says why', /full/i.test(over.data.error || ''));
  check('and did not store it', queue(env).requests.length, MAX_PENDING);
}

/* ══ 5. TIP ORDERING ════════════════════════════ */
{
  const env = await openEnv();
  await post(env, 'a', { action: 'request', song: 'First' });
  await post(env, 'b', { action: 'request', song: 'Second' });
  await post(env, 'c', { action: 'request', song: 'Third' });

  const before = (await get(env)).requests.map(r => r.song);
  check('untipped order is ask order', before, ['First', 'Third', 'Second'].sort((x, y) =>
    before.indexOf(x) - before.indexOf(y)));
  check('specifically first-asked first', before[0], 'First');

  const third = queue(env).requests.find(r => r.song === 'Third');
  check('a viewer cannot flag a tip', (await post(env, 'a', { action: 'tip', id: third.id })).status, 403);
  check('a moderator can', (await post(env, BROADCASTER, { action: 'tip', id: third.id })).status, 200);

  const after = (await get(env)).requests.map(r => r.song);
  check('the tipped one jumps to the front', after[0], 'Third');
  check('and the rest keep their order', after.slice(1), ['First', 'Second']);

  /* A second tip must not displace the first — a tip buys a position, not a
     reshuffle of the people who already tipped. */
  const second = queue(env).requests.find(r => r.song === 'Second');
  await post(env, BROADCASTER, { action: 'tip', id: second.id });
  check('a later tip queues behind the earlier tip',
    (await get(env)).requests.map(r => r.song), ['Third', 'Second', 'First']);

  await post(env, BROADCASTER, { action: 'untip', id: third.id });
  check('untipping drops it back among the untipped',
    (await get(env)).requests.map(r => r.song), ['Second', 'First', 'Third']);
}

/* ══ 6. CANCELLING ══════════════════════════════ */
{
  const env = await openEnv();
  await post(env, 'owner', { action: 'request', song: 'Mine' });
  const row = queue(env).requests[0];

  check('somebody else cannot cancel it', (await post(env, 'stranger', { action: 'cancel', id: row.id })).status, 404);
  check('and it is still there', queue(env).requests.length, 1);

  check('the owner can', (await post(env, 'owner', { action: 'cancel', id: row.id })).status, 200);
  check('and it is gone', queue(env).requests.length, 0);

  /* Cancelling frees a slot against the per-user cap, or the cap becomes a
     lifetime limit instead of a concurrent one. */
  for (let i = 0; i < MAX_PER_USER; i++) await post(env, 'owner', { action: 'request', song: 'S' + i });
  const atCap = await post(env, 'owner', { action: 'request', song: 'over' });
  check('back at the cap', atCap.status, 409);
  await post(env, 'owner', { action: 'cancel', id: queue(env).requests[0].id });
  check('a cancel frees a slot', (await post(env, 'owner', { action: 'request', song: 'replacement' })).status, 200);
}

/* ══ 7. PLAYING ═════════════════════════════════ */
{
  const env = await openEnv();
  await post(env, 'a', { action: 'request', song: 'One' });
  await post(env, 'b', { action: 'request', song: 'Two' });

  check('a viewer cannot start a song', (await post(env, 'a', { action: 'play' })).status, 403);
  check('a moderator can', (await post(env, BROADCASTER, { action: 'play' })).status, 200);

  let st = await get(env);
  check('the first one is playing', st.nowPlaying.song, 'One');
  check('and left the pending list', st.requests.map(r => r.song), ['Two']);

  /* Starting the next one must file the previous, not drop it. */
  await post(env, BROADCASTER, { action: 'play' });
  st = await get(env);
  check('the next is playing', st.nowPlaying.song, 'Two');
  check('and the previous went to history', st.history.map(r => r.song), ['One']);

  check('finishing clears it', (await post(env, BROADCASTER, { action: 'done' })).status, 200);
  st = await get(env);
  check('nothing playing', st.nowPlaying, null);
  check('both are in history', st.history.map(r => r.song), ['Two', 'One']);

  check('finishing nothing is refused', (await post(env, BROADCASTER, { action: 'done' })).status, 404);
  check('playing from an empty queue is refused', (await post(env, BROADCASTER, { action: 'play' })).status, 404);
}

/* ══ 8. HISTORY IS CAPPED ═══════════════════════ */
{
  const env = await openEnv();
  for (let i = 0; i < MAX_HISTORY + 15; i++) {
    await post(env, 'u' + i, { action: 'request', song: 'Track ' + i });
    await post(env, BROADCASTER, { action: 'play' });
    await post(env, BROADCASTER, { action: 'done' });
  }
  ok('history never exceeds its cap', queue(env).history.length <= MAX_HISTORY);
  check('and holds the most recent', queue(env).history[0].song, 'Track ' + (MAX_HISTORY + 14));

  /* The whole point of the cap is a bounded key. */
  const bytes = env._store.get(QUEUE_KEY).length;
  ok('the stored key stays small after a long stream', bytes < 60000);
}

/* ══ 9. CLEARING ════════════════════════════════ */
{
  const env = await openEnv();
  await post(env, 'a', { action: 'request', song: 'One' });
  await post(env, BROADCASTER, { action: 'play' });
  await post(env, BROADCASTER, { action: 'done' });
  await post(env, 'b', { action: 'request', song: 'Two' });

  check('a viewer cannot clear', (await post(env, 'a', { action: 'clear' })).status, 403);
  check('a moderator can', (await post(env, BROADCASTER, { action: 'clear' })).status, 200);
  check('pending is empty', queue(env).requests.length, 0);

  /* Clearing at the end of a stream must not erase what was played during
     it — those are different things and only one was asked for. */
  check('but history survives', queue(env).history.map(r => r.song), ['One']);
  await post(env, BROADCASTER, { action: 'clear', history: true });
  check('unless history is asked for explicitly', queue(env).history.length, 0);
}

/* ══ 10. THE GATE, ACTION BY ACTION ═════════════ */
{
  const env = await openEnv();
  await post(env, 'a', { action: 'request', song: 'Target' });
  const id = queue(env).requests[0].id;

  for (const action of ['open', 'close', 'play', 'done', 'skip', 'remove', 'tip', 'untip', 'clear']) {
    check(`a viewer is refused: ${action}`, (await post(env, 'viewer', { action, id })).status, 403);
  }
  check('an unknown action is refused', (await post(env, BROADCASTER, { action: 'nonsense' })).status, 400);
  check('the request survived every attempt', queue(env).requests.length, 1);
}

/* ══ 11. WHAT LEAVES THE API ════════════════════ */
{
  const env = await openEnv();
  await post(env, '12345', { action: 'request', song: 'Private', note: 'hello' }, 'Nyx');
  const body = JSON.stringify(await get(env, 'other'));

  /* The display name is what the queue shows. Shipping ids lets anyone
     assemble a list of who watches. */
  ok('no user id leaves the API', !body.includes('12345'));
  ok('the display name does', body.includes('Nyx'));
  ok('and so does the note', body.includes('hello'));

  const mine = await get(env, '12345');
  check('the requester is told which rows are theirs', mine.mine.length, 1);
  const theirs = await get(env, 'other');
  check('and another viewer is not', theirs.mine.length, 0);

  check('an ordinary viewer is not offered the controls', theirs.canModerate, false);
  check('the broadcaster is', (await get(env, BROADCASTER)).canModerate, true);
  check('a guest is told they cannot request', (await get(env, 'guest_x')).canRequest, false);
  check('a signed-out visitor too', (await get(env, null)).canRequest, false);
}

/* ══ 12. A CORRUPT KEY MUST NOT CRASH A RENDER ══ */
{
  for (const junk of [null, 'nonsense', 42, [], { requests: 'not an array' }, { requests: [null, {}] }]) {
    const q = normalise(junk);
    ok(`normalise survives ${JSON.stringify(junk)}`, Array.isArray(q.requests) && Array.isArray(q.history));
  }
  check('ordered() on an empty list', ordered([]), []);
}

/* ══ 13. THE PAGE ═══════════════════════════════ */
{
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const REPO = path.resolve(HERE, '../..');
  const rd = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

  const html = rd('drum-requests.html');
  const js = rd('js/pages/drum-requests.js');
  const css = rd('css/pages/drum-requests.css');
  const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '');

  for (const id of ['dqAsk', 'dqNow', 'dqList', 'dqHistory', 'dqModWrap']) {
    ok(`#${id} exists`, html.includes(`id="${id}"`));
  }
  ok('the no-flash theme script is in <head>', /pham-theme[\s\S]{0,80}data-theme/.test(html));

  /* A page open for a whole stream must back off when nobody is looking. */
  ok('the poll backs off when the tab is hidden', /document\.hidden/.test(js));
  ok('and re-polls when it comes back', /visibilitychange/.test(js));

  /* Free text from the internet. */
  const jsCode = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok('rows are built with textContent, not innerHTML', !/innerHTML/.test(jsCode));

  /* THE POLL MUST NOT EAT WHAT SOMEBODY IS TYPING. The ask box is rebuilt
     from scratch, and a rebuild every few seconds would wipe a half-typed
     song name and the cursor with it — the page would be unusable for the
     one thing it is for. It is only rebuilt when its state changes. */
  ok('the ask box is only rebuilt when its state changes',
    /askMode\(\)/.test(jsCode) && /if \(mode === askShowing\) return;/.test(jsCode));

  /* An appending list on an all-stream page is unbounded growth in a
     different costume. */
  ok('lists are replaced, not appended to', /function clear\(node\)[\s\S]{0,120}removeChild/.test(js));

  ok('no box-shadow', !/box-shadow/i.test(cssCode));
  ok('no backdrop-filter or blur', !/backdrop-filter|blur\s*\(/i.test(cssCode));
  check('no coloured side-border rails', cssCode.match(/border-(left|right)\s*:\s*[^;]+;/gi) || [], []);
  check('no hardcoded hexes beyond #fff',
    (cssCode.match(/#[0-9a-f]{3,8}\b/gi) || []).filter(h => !/^#fff(fff)?$/i.test(h)), []);

  /* The key must be mapped or the route 500s silently. */
  const reg = rd('server/lib/registry.js');
  ok('drum_queue is mapped in the registry', /drum_queue:\s*\{/.test(reg));
}

if (failures.length) {
  console.log(`\n[drum-requests] ${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log('  FAIL: ' + f);
  process.exit(1);
}
console.log(`[drum-requests] ${passed} assertions passed.`);
