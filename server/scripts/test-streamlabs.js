#!/usr/bin/env node
/* ══════════════════════════════════════════════
   STREAMLABS — reading tips into the drum request queue

     node server/scripts/test-streamlabs.js

   THE SIX WAYS A TIP INTEGRATION GOES WRONG, pinned below.

     1. IT BUMPS THE WRONG SONG. A wrong match both fails the person who
        paid and pushes somebody else down. Ambiguity must refuse to
        guess, and refusing is cheap because an unmatched tip is still
        shown to a moderator to place by hand.

     2. IT APPLIES THE SAME TIP TWICE. Donations come back newest-first on
        every poll, so the SAME tip is in every response. Without a seen
        list, one tip bumps a song on every single poll.

     3. IT LOSES A TIP SOMEBODY PAID FOR. The queue is written first and
        the tip marked applied second, so a crash between them replays
        rather than swallows.

     4. IT LEAKS THE TIP LIST. Tipper names, notes and amounts are the
        broadcaster's financial record. An ordinary viewer must get
        `tipped: true` and nothing else — no amount, no name, no note.

     5. IT LOCKS ITSELF OUT. Refresh-token rotation is undocumented, so a
        response that omits a new refresh token must not clear the old one,
        and a failed refresh must not wipe stored tokens.

     6. IT STAMPEDES SOMEBODY ELSE'S API. No rate limit is published, and
        every open page polls the queue every few seconds.

   Plus the one that only bites once, on the day it is connected: a fresh
   connection must NOT retro-apply the whole recent tip history to whatever
   happens to be in the queue.
   ══════════════════════════════════════════════ */

import {
  pollNewTips, markApplied, matchTip, norm, fetchRecentTips,
  isConnected, TOKENS_KEY, CURSOR_KEY, POLL_MS,
} from '../../functions/api/streamlabs.js';
import { onRequestGet, onRequestPost, QUEUE_KEY, normalise } from '../../functions/api/drum-requests.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

const BROADCASTER = '999';

function makeEnv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  return {
    _store: store,
    TWITCH_BROADCASTER_ID: BROADCASTER,
    STREAMLABS_CLIENT_ID: 'cid',
    STREAMLABS_CLIENT_SECRET: 'secret',
    STREAMLABS_REDIRECT_URI: 'https://phantomace.tv/api/admin/streamlabs',
    MARKETPLACE: {
      async get(k, t) { const v = store.get(k); return v === undefined ? null : (t === 'json' ? JSON.parse(v) : v); },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      async listValues() { return []; },
      mutate(k, fn) {
        const run = async () => {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          await null;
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

/* A stand-in for Streamlabs. Records what it was asked, so the token and
   rate-limit behaviour can be asserted rather than assumed. */
function stubFetch(plan) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, auth: (opts.headers || {}).Authorization || null, body: opts.body ? String(opts.body) : null });
    const hit = plan(u, opts, calls.length);
    return {
      ok: hit.status >= 200 && hit.status < 300,
      status: hit.status,
      async json() { if (hit.body === undefined) throw new Error('no body'); return hit.body; },
      async text() { return JSON.stringify(hit.body || ''); },
    };
  };
  return calls;
}

const donation = (id, name, message, amount = 10, at = 1700000000) => ({
  donation_id: String(id), created_at: String(at), currency: 'USD',
  amount: String(amount), name, message,
});

const realFetch = globalThis.fetch;
const queue = (env) => normalise(JSON.parse(env._store.get(QUEUE_KEY) || 'null'));

const cookie = (uid, name) => ({
  Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: uid, display_name: name || ('U' + uid) })),
});
async function post(env, uid, body, name) {
  const request = new Request('https://phantomace.tv/api/drum-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? cookie(uid, name) : {}) },
    body: JSON.stringify(body),
  });
  const res = await onRequestPost({ request, env });
  return { status: res.status, data: await res.json() };
}
async function get(env, uid) {
  const request = new Request('https://phantomace.tv/api/drum-requests', { headers: uid ? cookie(uid) : {} });
  return await (await onRequestGet({ request, env })).json();
}

/* ══ 1. MATCHING ════════════════════════════════ */
{
  const reqs = [
    { id: 'r1', song: 'Bleed — Meshuggah', by: 'Nyx' },
    { id: 'r2', song: 'YYZ — Rush', by: 'Corvus' },
    { id: 'r3', song: 'Tom Sawyer — Rush', by: 'Wren' },
  ];

  check('punctuation and case fold away', norm('Bleed — Meshuggah!'), 'bleed meshuggah');
  check('accents fold too', norm('Café Tacvba'), 'cafe tacvba');

  check('a tip naming the song matches it',
    (matchTip({ message: 'please play bleed meshuggah', name: 'x' }, reqs) || {}).request?.id, 'r1');
  check('and reports how', matchTip({ message: 'bleed meshuggah', name: 'x' }, reqs).how, 'message');
  check('a tip whose message IS the song still matches',
    matchTip({ message: 'YYZ Rush', name: 'x' }, reqs).request.id, 'r2');

  /* The one that must refuse. "Rush" is in two queued songs. */
  check('an ambiguous message refuses rather than guessing',
    matchTip({ message: 'rush', name: 'nobody' }, reqs), null);

  check('the tipper name falls back to their request',
    matchTip({ message: '', name: 'Corvus' }, reqs).request.id, 'r2');
  check('and reports that too', matchTip({ message: '', name: 'corvus' }, reqs).how, 'name');

  /* Two requests from one person: which did they pay for? Unknowable. */
  const two = [...reqs, { id: 'r4', song: 'Painkiller', by: 'Corvus' }];
  check('a name with two requests refuses', matchTip({ message: '', name: 'Corvus' }, two), null);

  /* WORD SETS, NOT SUBSTRINGS. The case that drove this: a filler word in
     the middle of an otherwise exact tip. Substring matching missed it and
     fell back to the name check, which only rescues the tipper whose
     Streamlabs name matches their Twitch one — most do not. Every one of
     these must match on the MESSAGE, from a tipper nobody recognises. */
  {
    const idiot = [{ id: 'g1', song: 'American Idiot — Green Day', by: 'Nyx' }];
    const wordings = [
      'American Idiot by Green Day',
      'play American Idiot by Green Day please',
      'American Idiot - Green Day',
      'american idiot!!',
      'American Idiot',
      'Green Day',
      'can you do green day american idiot',
    ];
    for (const w of wordings) {
      const m = matchTip({ message: w, name: 'NobodyKnowsMe' }, idiot);
      check('a stranger tipping ' + JSON.stringify(w) + ' matches on the message',
        m && m.how, 'message');
    }
  }

  /* And the guards that keep word matching from over-reaching. */
  {
    const day = [{ id: 'd1', song: 'Green Day Medley', by: 'Nyx' }];
    check('a whole-word match does not fire on a longer word',
      matchTip({ message: 'great stream today', name: 'Stranger' }, day), null);
    check('thanks is not a song request',
      matchTip({ message: 'thanks for the stream', name: 'Stranger' }, day), null);

    /* Two Green Day songs queued and a tip naming only the band: still
       ambiguous, still refused, word sets or not. */
    const both = [
      { id: 'b1', song: 'American Idiot — Green Day', by: 'A' },
      { id: 'b2', song: 'Basket Case — Green Day', by: 'B' },
    ];
    check('a band name covering two queued songs refuses',
      matchTip({ message: 'green day please', name: 'Stranger' }, both), null);
    check('but naming one of them is unambiguous',
      matchTip({ message: 'basket case by green day', name: 'Stranger' }, both).request.id, 'b2');
  }

  check('an unknown tipper with no message matches nothing',
    matchTip({ message: '', name: 'Stranger' }, reqs), null);
  /* A short message must not substring-match its way across the queue. */
  check('a too-short message matches nothing',
    matchTip({ message: 'ty!', name: 'Stranger' }, reqs), null);
}

/* ══ 2. A FRESH CONNECTION DOES NOT RETRO-APPLY ═ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at', refreshToken: 'rt' },
  });
  stubFetch(() => ({ status: 200, body: { data: [donation(1, 'Nyx', 'bleed meshuggah'), donation(2, 'Corvus', 'yyz rush')] } }));

  const res = await pollNewTips(env);
  check('the first poll yields no tips to act on', res.tips.length, 0);
  check('but claims the backlog', res.primed, 2);

  /* And the second poll, with the same history, still finds nothing new. */
  const again = await pollNewTips(env, { force: true });
  check('a later poll of the same history finds nothing new', again.tips.length, 0);

  globalThis.fetch = realFetch;
}

/* ══ 3. NEW TIPS, ONCE EACH ═════════════════════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at', refreshToken: 'rt' },
    [CURSOR_KEY]: { seen: ['1'], checkedAt: 1 },
  });
  let history = [donation(2, 'Nyx', 'bleed'), donation(1, 'Old', 'old')];
  stubFetch(() => ({ status: 200, body: { data: history } }));

  const first = await pollNewTips(env, { force: true });
  check('only the unseen tip comes back', first.tips.map(t => t.id), ['2']);
  check('the amount is a number', first.tips[0].amount, 10);
  check('and created_at became milliseconds', first.tips[0].at, 1700000000000);

  /* Not yet marked: the caller marks AFTER acting. */
  const beforeMark = await pollNewTips(env, { force: true });
  check('unmarked, it comes back again (a replay, not a loss)', beforeMark.tips.map(t => t.id), ['2']);

  await markApplied(env, ['2']);
  const afterMark = await pollNewTips(env, { force: true });
  check('once marked it never returns', afterMark.tips.length, 0);

  globalThis.fetch = realFetch;
}

/* ══ 4. THE RATE LIMIT ══════════════════════════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at' },
    [CURSOR_KEY]: { seen: ['1'], checkedAt: Date.now() },
  });
  const calls = stubFetch(() => ({ status: 200, body: { data: [] } }));

  for (let i = 0; i < 10; i++) await pollNewTips(env);
  check('ten polls inside the window make no calls at all', calls.length, 0);

  await pollNewTips(env, { force: true });
  check('and force makes exactly one', calls.length, 1);
  ok('the window is long enough to matter', POLL_MS >= 10000);

  globalThis.fetch = realFetch;
}

/* ══ 5. TOKENS ══════════════════════════════════ */
{
  /* A 401 refreshes once and retries. */
  const env = makeEnv({ [TOKENS_KEY]: { accessToken: 'stale', refreshToken: 'rt' } });
  const calls = stubFetch((u, o) => {
    if (u.includes('/token')) return { status: 200, body: { access_token: 'fresh', token_type: 'Bearer', refresh_token: 'rt2' } };
    return (o.headers || {}).Authorization === 'Bearer fresh'
      ? { status: 200, body: { data: [donation(9, 'A', 'b')] } }
      : { status: 401, body: {} };
  });

  const res = await fetchRecentTips(env);
  check('the retry after refresh succeeds', res.ok, true);
  check('and returns the tip', res.tips.map(t => t.id), ['9']);
  const stored = JSON.parse(env._store.get(TOKENS_KEY));
  check('the new access token is stored', stored.accessToken, 'fresh');
  check('and the rotated refresh token with it', stored.refreshToken, 'rt2');
  ok('the refresh posted a form body, not JSON',
    calls.some(c => c.url.includes('/token') && /grant_type=refresh_token/.test(c.body || '')));

  globalThis.fetch = realFetch;
}
{
  /* A refresh response that OMITS a new refresh token must not clear the
     stored one — rotation is undocumented and dropping it locks us out. */
  const env = makeEnv({ [TOKENS_KEY]: { accessToken: 'stale', refreshToken: 'keepme' } });
  stubFetch((u, o) => {
    if (u.includes('/token')) return { status: 200, body: { access_token: 'fresh2', token_type: 'Bearer' } };
    return (o.headers || {}).Authorization === 'Bearer fresh2'
      ? { status: 200, body: { data: [] } } : { status: 401, body: {} };
  });
  await fetchRecentTips(env);
  check('the old refresh token survives a response without one',
    JSON.parse(env._store.get(TOKENS_KEY)).refreshToken, 'keepme');
  globalThis.fetch = realFetch;
}
{
  /* A failed refresh must leave the tokens alone. */
  const env = makeEnv({ [TOKENS_KEY]: { accessToken: 'stale', refreshToken: 'rt' } });
  stubFetch(u => (u.includes('/token') ? { status: 500, body: {} } : { status: 401, body: {} }));
  const res = await fetchRecentTips(env);
  check('a failed refresh reports auth trouble', res.reason, 'auth');
  check('and does NOT wipe the stored tokens',
    JSON.parse(env._store.get(TOKENS_KEY)).refreshToken, 'rt');
  globalThis.fetch = realFetch;
}
{
  const env = makeEnv();
  check('with nothing stored it is simply not connected', await isConnected(env), false);
  const res = await fetchRecentTips(env);
  check('and asking for tips says so', res.reason, 'not-connected');
}

/* ══ 6. END TO END, THROUGH THE QUEUE ═══════════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at', refreshToken: 'rt' },
    [CURSOR_KEY]: { seen: ['0'], checkedAt: 1 },
  });
  stubFetch(() => ({ status: 200, body: { data: [] } }));

  await post(env, BROADCASTER, { action: 'open' });
  await post(env, '11', { action: 'request', song: 'Bleed — Meshuggah' }, 'Nyx');
  await post(env, '12', { action: 'request', song: 'YYZ — Rush' }, 'Corvus');
  await post(env, '13', { action: 'request', song: 'Painkiller — Judas Priest' }, 'Wren');

  let st = await get(env, BROADCASTER);
  check('untipped, the first asked is first', st.requests[0].song, 'Bleed — Meshuggah');

  /* The first get() above consumed the poll window, which is the rate
     limiter working. Wind the clock back so the next look really calls out,
     rather than quietly asserting against a poll that never happened. */
  const windBack = () => {
    const c = JSON.parse(env._store.get(CURSOR_KEY));
    env._store.set(CURSOR_KEY, JSON.stringify({ ...c, checkedAt: Date.now() - POLL_MS - 1 }));
  };
  windBack();

  /* A tip naming the third song. */
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { data: [donation(100, 'SomeoneElse', 'painkiller judas priest please', 20)] }; },
  });
  st = await get(env, BROADCASTER);
  check('the tipped song jumps the queue', st.requests[0].song, 'Painkiller — Judas Priest');
  check('and is flagged', st.requests[0].tipped, true);
  check('nothing was left unplaced', (st.tips || []).length, 0);

  /* THE LEAK TEST. A viewer must not learn who paid or how much. */
  const viewer = await get(env, '11');
  const body = JSON.stringify(viewer);
  ok('a viewer is not sent the tip list', viewer.tips === undefined);
  ok('nor the streamlabs status', viewer.streamlabs === undefined);
  ok('nor the amount', !body.includes('20'));
  ok('nor the tipper', !body.includes('SomeoneElse'));
  check('but they do see it is tipped', viewer.requests[0].tipped, true);

  /* The same tip on the next poll must not bump anything again — and the
     clock is wound back so this is a real second poll, not a skipped one. */
  const before = queue(env).tipSeq;
  windBack();
  await get(env, BROADCASTER);
  check('the same tip does not apply twice', queue(env).tipSeq, before);

  globalThis.fetch = realFetch;
}

/* ══ 7. AN UNPLACEABLE TIP WAITS FOR A HUMAN ════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at' },
    [CURSOR_KEY]: { seen: ['0'], checkedAt: 1 },
  });
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return { data: [] }; } });

  await post(env, BROADCASTER, { action: 'open' });
  await post(env, '21', { action: 'request', song: 'Tom Sawyer — Rush' }, 'A');
  await post(env, '22', { action: 'request', song: 'YYZ — Rush' }, 'B');

  /* "rush" is in both: ambiguous by design. */
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { data: [donation(200, 'Ghost', 'something by rush', 15)] }; },
  });
  let st = await get(env, BROADCASTER);
  check('an ambiguous tip bumps nothing', st.requests.filter(r => r.tipped).length, 0);
  check('and waits to be placed', st.tips.map(t => t.id), ['200']);
  check('with what the tipper wrote', st.tips[0].message, 'something by rush');

  const target = st.requests.find(r => r.song.startsWith('YYZ')).id;
  check('a viewer cannot place it', (await post(env, '21', { action: 'assign-tip', tipId: '200', id: target })).status, 403);
  check('a moderator can', (await post(env, BROADCASTER, { action: 'assign-tip', tipId: '200', id: target })).status, 200);

  st = await get(env, BROADCASTER);
  check('the placed song is now first', st.requests[0].song, 'YYZ — Rush');
  check('and the tip is off the list', (st.tips || []).length, 0);

  globalThis.fetch = realFetch;
}
{
  /* A tip that was never about the queue. */
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at' },
    [CURSOR_KEY]: { seen: ['0'], checkedAt: 1 },
  });
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { data: [donation(300, 'Ghost', 'love the stream', 5)] }; },
  });
  await post(env, BROADCASTER, { action: 'open' });
  await post(env, '31', { action: 'request', song: 'Caprici di Diablo' }, 'A');

  let st = await get(env, BROADCASTER);
  check('a tip about nothing in the queue waits', st.tips.map(t => t.id), ['300']);
  check('a viewer cannot drop it', (await post(env, '31', { action: 'drop-tip', tipId: '300' })).status, 403);
  check('a moderator can', (await post(env, BROADCASTER, { action: 'drop-tip', tipId: '300' })).status, 200);
  st = await get(env, BROADCASTER);
  check('and it is gone', (st.tips || []).length, 0);
  check('having bumped nothing', st.requests.filter(r => r.tipped).length, 0);

  /* Dropped is still APPLIED, so it cannot come back next poll. */
  await post(env, BROADCASTER, { action: 'refresh-tips' });
  check('a dropped tip does not come back', (await get(env, BROADCASTER)).tips.length, 0);

  globalThis.fetch = realFetch;
}

/* ══ 8. THE MINIMUM ═════════════════════════════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at' },
    [CURSOR_KEY]: { seen: ['0'], checkedAt: 1 },
  });
  env.STREAMLABS_MIN_TIP = '5';
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { data: [donation(400, 'Cheap', 'caprici di diablo', 1)] }; },
  });
  await post(env, BROADCASTER, { action: 'open' });
  await post(env, '41', { action: 'request', song: 'Caprici di Diablo' }, 'A');

  const st = await get(env, BROADCASTER);
  check('a tip under the minimum bumps nothing', st.requests.filter(r => r.tipped).length, 0);
  check('and is not left hanging for a human either', (st.tips || []).length, 0);

  globalThis.fetch = realFetch;
}

/* ══ 9. STREAMLABS BEING DOWN ═══════════════════ */
{
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at' },
    [CURSOR_KEY]: { seen: ['0'], checkedAt: 1 },
  });
  await post(env, BROADCASTER, { action: 'open' });
  await post(env, '51', { action: 'request', song: 'Still Here' }, 'A');

  globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
  const st = await get(env, BROADCASTER);
  check('the queue still renders when Streamlabs throws', st.requests.map(r => r.song), ['Still Here']);
  check('and says what went wrong, to a moderator', st.streamlabs.error, 'unreachable');

  globalThis.fetch = async () => ({ ok: false, status: 500, async json() { return {}; } });
  const st2 = await get(env, BROADCASTER);
  check('an HTTP failure is reported too', st2.streamlabs.error, 'http-500');
  check('and the queue is intact', st2.requests.length, 1);

  globalThis.fetch = realFetch;
}

/* ══ 10. REGISTRATIONS ══════════════════════════ */
{
  const { SINGLETONS } = await import('../lib/registry.js');
  ok('streamlabs_tokens is mapped', !!SINGLETONS.streamlabs_tokens);
  ok('streamlabs_cursor is mapped', !!SINGLETONS.streamlabs_cursor);
  check('tokens never expire', SINGLETONS.streamlabs_tokens.expiry, 'none');

  const { NON_ROUTE_MODULES } = await import('../router.js');
  ok('the library is declared non-route', NON_ROUTE_MODULES.has('api/streamlabs.js'));

  /* The connect page must never render a token. */
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const page = fs.readFileSync(path.join(REPO, 'functions/api/admin/streamlabs.js'), 'utf8');
  ok('the connect page never prints a token',
    !/accessToken|refreshToken|access_token/.test(page.replace(/\/\*[\s\S]*?\*\//g, '')));
  ok('and it is broadcaster-gated', /isBroadcaster/.test(page));
  ok('with the state nonce checked on the callback', /oauthStateMatches/.test(page));
}

if (failures.length) {
  console.log(`\n[streamlabs] ${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log('  FAIL: ' + f);
  process.exit(1);
}
console.log(`[streamlabs] ${passed} assertions passed.`);
