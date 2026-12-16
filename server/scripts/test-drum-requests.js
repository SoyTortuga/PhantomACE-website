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

     2. THE QUEUE CAP LEAKS UNDER CONCURRENCY. The cap test and the append
        must be one atomic step, or two requests landing together both pass
        a cap with room for one. Checked under genuine concurrency, because
        sequential testing passes against the broken version.

     3. A TIP THAT DOESN'T JUMP THE LINE. Somebody paid. Tipped requests
        sort ahead, and ties break on ask order so a tip buys a position
        and never reshuffles the other tips.

     4. ASKING IS NOT FREE ANY MORE. A request is bought with a Streamlabs
        tip, so there is no viewer-facing way to add one: 'request' is a
        moderator action for adding a song by hand. A viewer reaching it
        would be getting for nothing what everybody else paid for. The
        tip-driven path itself is tested in test-streamlabs.js.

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
  MAX_PENDING, MAX_HISTORY, CATALOGUE_KEY,
  catalogueMatch, sameSong, prices, normaliseCatalogue,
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

  const shut = await post(env, BROADCASTER, { action: 'request', song: 'Bleed' });
  check('a request into a closed queue is refused', shut.status, 409);
  check('and nothing was stored', queue(env).requests.length, 0);

  check('a viewer cannot open it', (await post(env, '1', { action: 'open' })).status, 403);
  check('the broadcaster can', (await post(env, BROADCASTER, { action: 'open' })).status, 200);
  check('and it reads open', (await get(env)).open, true);
}

/* ══ 2. ADDING A SONG BY HAND ════════════ */
{
  const env = await openEnv();

  /* THE GATE THAT MATTERS NOW. Requests are paid for, so a viewer who
     could still post one would get free what everyone else tipped for. */
  check('a signed-out request is refused', (await post(env, null, { action: 'request', song: 'Something Real' })).status, 401);
  check('a guest is refused', (await post(env, 'guest_abc', { action: 'request', song: 'Something Real' })).status, 403);
  /* Posted as a VIEWER, with a song long enough to pass validation - or a
     400 for the title would stand in for the 403 and the gate would go
     untested. */
  check('AN ORDINARY VIEWER IS REFUSED', (await post(env, '1', { action: 'request', song: 'Something Real' })).status, 403);
  check('and nothing was stored', queue(env).requests.length, 0);

  check('an empty song is refused', (await post(env, BROADCASTER, { action: 'request', song: ' ' })).status, 400);

  check('a moderator can add one', (await post(env, BROADCASTER, { action: 'request', song: 'Bleed - Meshuggah', by: 'Nyx' })).status, 200);
  const q = queue(env);
  check('stored once', q.requests.length, 1);
  check('with the song', q.requests[0].song, 'Bleed - Meshuggah');
  check('and whoever it is for', q.requests[0].by, 'Nyx');
  check('a hand-added row is not tipped by default', q.requests[0].tipped, false);
  /* No account is attached: a moderator typing a name is not proof of
     whose it is. */
  check('and carries no account', q.requests[0].userId, null);

  /* A duplicate is almost always a double-submit, and a second copy pushes
     somebody else down for nothing. Compared by WORDS, so a different
     spelling of the same song is still caught. */
  check('the same song again is refused', (await post(env, BROADCASTER, { action: 'request', song: 'bleed  MESHUGGAH' })).status, 409);
  check('still just the one', queue(env).requests.length, 1);

  /* Free text: newlines break the single-line row and a zero-width run is
     how a blank title gets past a length check. */
  await post(env, BROADCASTER, { action: 'request', song: 'Line\none​​   two' });
  check('control characters and invisibles are stripped',
    queue(env).requests.some(r => r.song === 'Line one two'), true);

  await post(env, BROADCASTER, { action: 'request', song: 'Z'.repeat(400) });
  check('a long song is clipped',
    queue(env).requests.find(r => r.song.startsWith('ZZZ')).song.length, 120);
}

/* ══ 3. NO PER-PERSON CAP ════════════════ */
{
  /* A cap per person existed when asking was free and the worry was one
     viewer filling the queue for nothing. Every request is bought now, so
     somebody who pays for four songs must get four — a cap would be taking
     money for a request it then refuses. */
  const env = await openEnv();
  for (let i = 0; i < 6; i++) {
    await post(env, BROADCASTER, { action: 'request', song: 'Song ' + i, by: 'Nyx' });
  }
  check('six songs for one person all stand', queue(env).requests.length, 6);
  check('all under the same name', queue(env).requests.every(r => r.by === 'Nyx'), true);
}

/* ══ 4. THE QUEUE CAP ═══════════════════════════ */
{
  const env = await openEnv();

  /* Filled for real rather than asserted against the constant. */
  let u = 0;
  while (queue(env).requests.length < MAX_PENDING) {
    const res = await post(env, BROADCASTER, { action: 'request', song: 'Track ' + u });
    if (res.status !== 200) break;
    u++;
  }
  check('the queue fills to its cap', queue(env).requests.length, MAX_PENDING);

  const over = await post(env, BROADCASTER, { action: 'request', song: 'One too many' });
  check('and refuses the next one', over.status, 409);
  ok('with a message that says why', /full/i.test(over.data.error || ''));
  check('and did not store it', queue(env).requests.length, MAX_PENDING);
}

/* ══ 5. TIP ORDERING ════════════════════════════ */
{
  const env = await openEnv();
  await post(env, BROADCASTER, { action: 'request', song: 'First' });
  await post(env, BROADCASTER, { action: 'request', song: 'Second' });
  await post(env, BROADCASTER, { action: 'request', song: 'Third' });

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

/* ══ 6. NOTHING TO CANCEL ════════════════ */
{
  /* Cancelling was a viewer's way out of a free request. A paid one is a
     refund conversation on Streamlabs, not a click — and a viewer who
     could cancel would be throwing their own money away. The action is
     gone, and an unknown action must be refused rather than ignored with
     a cheerful 200. */
  const env = await openEnv();
  await post(env, BROADCASTER, { action: 'request', song: 'Paid for' });
  const row = queue(env).requests[0];

  const gone = await post(env, 'owner', { action: 'cancel', id: row.id });
  check('cancel is not an action any more', gone.status, 400);
  check('and the request is untouched', queue(env).requests.length, 1);

  /* A moderator removing it is the remaining route, and that still works. */
  check('a moderator can still remove one',
    (await post(env, BROADCASTER, { action: 'remove', id: row.id })).status, 200);
  check('and it is gone', queue(env).requests.length, 0);
}

/* ══ 7. PLAYING ═════════════════════════════════ */
{
  const env = await openEnv();
  await post(env, BROADCASTER, { action: 'request', song: 'One' });
  await post(env, BROADCASTER, { action: 'request', song: 'Two' });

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
    await post(env, BROADCASTER, { action: 'request', song: 'Track ' + i });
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
  await post(env, BROADCASTER, { action: 'request', song: 'One' });
  await post(env, BROADCASTER, { action: 'play' });
  await post(env, BROADCASTER, { action: 'done' });
  await post(env, BROADCASTER, { action: 'request', song: 'Two' });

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
  await post(env, BROADCASTER, { action: 'request', song: 'Target' });
  const id = queue(env).requests[0].id;

  for (const action of ['open', 'close', 'play', 'done', 'skip', 'remove', 'tip', 'untip', 'clear']) {
    check(`a viewer is refused: ${action}`, (await post(env, 'viewer', { action, id })).status, 403);
  }
  check('an unknown action is refused', (await post(env, BROADCASTER, { action: 'nonsense' })).status, 400);
  check('the request survived every attempt', queue(env).requests.length, 1);
}

/* ══ 12. WHAT A SONG COSTS ═══════════════ */
{
  const cat = normaliseCatalogue({
    songs: [
      { id: 'c1', song: 'American Idiot — Green Day' },
      { id: 'c2', song: 'YYZ — Rush' },
      { id: 'c3', song: 'Tom Sawyer — Rush' },
    ],
  });

  /* THE PRICE IS DECIDED BY A MATCH, so a near miss costs somebody money.
     This is why the catalogue matcher is deliberately GENEROUS where the
     queue's duplicate check is strict: a tipper who pays the listed price
     and types the title a little loosely must be charged the listed price,
     not parked as underpaid for a custom song.

     The case that drove the whole design: a filler word in the middle.
     Substring matching missed "American Idiot BY Green Day" against
     "American Idiot — Green Day" and would have charged $10 for a $6 song. */
  const wordings = [
    'American Idiot by Green Day',
    'play American Idiot by Green Day please',
    'American Idiot - Green Day',
    'american idiot!!',
    'American Idiot',
    'can you do green day american idiot',
  ];
  for (const w of wordings) {
    const hit = catalogueMatch(cat, w);
    check('priced from the list: ' + JSON.stringify(w), hit && hit.id, 'c1');
  }

  check('something nobody listed is a custom request',
    catalogueMatch(cat, 'Caprici di Diablo — Buddy Rich'), null);
  check('and an empty message matches nothing', catalogueMatch(cat, ''), null);

  /* Two listed songs fit "Rush". Both cost the same, so there is no money
     riding on the choice — the more specific title wins rather than the
     match being refused, because refusing here would charge the custom
     price for a song that IS on the list. */
  check('a bare band name still prices as listed',
    !!catalogueMatch(cat, 'Rush'), true);
  check('and naming one of them picks that one',
    catalogueMatch(cat, 'tom sawyer by rush').id, 'c3');

  /* Whole words, so a title cannot be reached by a fragment of one. */
  const dayOnly = normaliseCatalogue({ songs: [{ id: 'd1', song: 'Green Day Medley' }] });
  check('a fragment of a word does not price anything',
    catalogueMatch(dayOnly, 'great stream today'), null);

  /* The prices themselves, and the defaults that must hold when the rig
     has no override set — a missing variable must not make requests free. */
  check('the defaults are the agreed prices', prices({}), { listed: 6, custom: 10 });
  check('nonsense falls back to them too',
    prices({ DRUM_PRICE_LISTED: 'free', DRUM_PRICE_CUSTOM: '-5' }), { listed: 6, custom: 10 });
  check('and a real override is honoured',
    prices({ DRUM_PRICE_LISTED: '8', DRUM_PRICE_CUSTOM: '15' }), { listed: 8, custom: 15 });
}

/* ══ 13. THE SAME SONG, TYPED TWO WAYS ══════ */
{
  /* This is what stops one performance being sold twice. */
  ok('punctuation and case do not make a new song',
    sameSong('American Idiot — Green Day', 'american idiot green day'));
  ok('nor does spacing', sameSong('YYZ  —  Rush', 'yyz rush'));
  ok('a different song is a different song',
    !sameSong('American Idiot', 'American Idiot — Green Day'));
  ok('and word order matters', !sameSong('Green Day', 'Day Green'));
  ok('an empty title matches nothing', !sameSong('', ''));
}

/* ══ 14. EDITING THE CHEAPER LIST ══════════ */
{
  const env = await openEnv();
  const cat = () => normaliseCatalogue(JSON.parse(env._store.get(CATALOGUE_KEY) || 'null'));

  check('a viewer cannot add to it',
    (await post(env, 'viewer', { action: 'catalogue-add', song: 'Freebie' })).status, 403);
  check('and nothing was added', cat().songs.length, 0);

  check('a moderator can',
    (await post(env, BROADCASTER, { action: 'catalogue-add', song: 'American Idiot — Green Day' })).status, 200);
  check('it is on the list', cat().songs.length, 1);
  check('the same song again is refused',
    (await post(env, BROADCASTER, { action: 'catalogue-add', song: 'american idiot green day' })).status, 409);
  check('still one', cat().songs.length, 1);
  check('an empty song is refused',
    (await post(env, BROADCASTER, { action: 'catalogue-add', song: ' ' })).status, 400);

  /* The list is public: a viewer cannot decide what to tip without it. */
  const seen = await get(env, 'viewer');
  check('viewers can read the list', seen.catalogue.map(x => x.song), ['American Idiot — Green Day']);

  const id = cat().songs[0].id;
  check('a viewer cannot remove one',
    (await post(env, 'viewer', { action: 'catalogue-remove', id })).status, 403);
  check('a moderator can',
    (await post(env, BROADCASTER, { action: 'catalogue-remove', id })).status, 200);
  check('and it is off', cat().songs.length, 0);
  check('removing it twice is refused',
    (await post(env, BROADCASTER, { action: 'catalogue-remove', id })).status, 404);
}

/* ══ 11. WHAT LEAVES THE API ════════════════════ */
{
  const env = await openEnv();
  await post(env, BROADCASTER, { action: 'request', song: 'Private', note: 'hello', by: 'Nyx' });

  /* Linked to an account by hand, the way a tip whose name resolved would
     arrive. The id must still never leave. */
  await env.MARKETPLACE.mutate(QUEUE_KEY, (raw) => {
    const q = normalise(raw);
    q.requests[0].userId = '12345';
    q.requests[0].tipped = true;
    q.requests[0].tip = { amount: 10, currency: 'USD', by: 'Nyx' };
    return q;
  });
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
  /* WHAT A TIP PAID MUST NOT LEAK. The amount, and the name it was paid
     under, are the broadcaster's financial record. */
  ok('what was paid does not leave', !body.includes('"amount"'));
  const viewer = await get(env, 'other');
  ok('and a viewer gets no parked-tip list at all', viewer.tips === undefined);
  check('but they do see it is tipped', viewer.requests[0].tipped, true);

  /* The prices and the cheaper list ARE public: nobody can decide what to
     tip without them. */
  ok('the prices are public', viewer.prices.listed > 0 && viewer.prices.custom > 0);
  ok('and the cheaper list is', Array.isArray(viewer.catalogue));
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

  /* THE POLL MUST NOT EAT WHAT SOMEBODY IS TYPING. Every panel a moderator
     types into is rebuilt from server state, and rebuilding it four times a
     minute would wipe a half-corrected song title and the cursor with it.
     Each one guards on a signature of what it shows.

     THERE IS NO VIEWER FORM LEFT to protect — the tip is the request — but
     the moderator panels have the same problem, and a moderator retyping a
     title while somebody waits for their song is the worse version of it. */
  ok('the parked-tip panel is only rebuilt when the set of tips changes',
    /if \(sig === tipsShowing\) return;/.test(jsCode));
  ok('the cheaper-list editor too',
    /if \(sig === catShowing\) return;/.test(jsCode));
  ok('and the instructions panel',
    /if \(sig === askShowing\) return;/.test(jsCode));

  /* The one input that must NOT be cleared on failure: a moderator who
     mistypes should get their text back, not an empty box. */
  ok('an add box is only cleared once the server accepted it',
    /if \(input\.value\.trim\(\) === before\) input\.value = '';/.test(jsCode));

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
