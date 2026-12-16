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
  pollNewTips, markApplied, fetchRecentTips,
  isConnected, TOKENS_KEY, CURSOR_KEY, POLL_MS,
} from '../../functions/api/streamlabs.js';
import {
  onRequestGet, onRequestPost, QUEUE_KEY, CATALOGUE_KEY, normalise,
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

/* An env already connected and past the first-run backlog claim, with the
   $6 list seeded. checkedAt is set to 1 rather than now so the first poll
   is not rate-limited away. */
function seeded({ catalogue = [], prices = {} } = {}) {
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at', refreshToken: 'rt' },
    [CURSOR_KEY]: { seen: ['seed'], checkedAt: 1 },
    [CATALOGUE_KEY]: {
      songs: catalogue.map((song, i) => ({ id: 'cat_' + (i + 1), song, at: 1 })),
      seq: catalogue.length,
    },
  });
  env.DRUM_PRICE_LISTED = String(prices.listed || 6);
  env.DRUM_PRICE_CUSTOM = String(prices.custom || 10);
  return env;
}

/* Put these tips in front of the next poll, and make sure a poll really
   happens — the rate limiter would otherwise skip it and the assertion
   would be measuring a call that never went out. */
async function tipsAre(env, rows) {
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { data: rows }; },
    async text() { return ''; },
  });
  const c = JSON.parse(env._store.get(CURSOR_KEY));
  env._store.set(CURSOR_KEY, JSON.stringify({ ...c, checkedAt: 1 }));
}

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

/* ══ 6. A TIP BECOMES A REQUEST ══════════ */
{
  const env = seeded({ catalogue: ['American Idiot — Green Day', 'YYZ — Rush'] });
  await post(env, BROADCASTER, { action: 'open' });

  /* A listed song at the listed price. */
  await tipsAre(env, [donation(100, 'Nyx', 'American Idiot by Green Day', 6)]);
  let st = await get(env, BROADCASTER);
  check('a listed song at the listed price is queued', st.requests.length, 1);
  /* The catalogue's spelling wins, so the queue reads consistently however
     the tipper typed it. */
  check('under the list\u2019s own spelling', st.requests[0].song, 'American Idiot — Green Day');
  check('credited to the tip name', st.requests[0].by, 'Nyx');
  check('and marked tipped', st.requests[0].tipped, true);
  check('nothing was left for a human', (st.tips || []).length, 0);

  /* An unlisted song needs the custom price. */
  await tipsAre(env, [donation(101, 'Corvus', 'Caprici di Diablo — Buddy Rich', 10)]);
  st = await get(env, BROADCASTER);
  check('an unlisted song at the custom price is queued too', st.requests.length, 2);
  check('spelled as the tipper wrote it',
    st.requests.some(r => r.song === 'Caprici di Diablo — Buddy Rich'), true);

  /* THE LEAK TEST. A viewer must not learn who paid or how much. */
  const viewer = await get(env, '11');
  const body = JSON.stringify(viewer);
  ok('a viewer is not sent the parked-tip list', viewer.tips === undefined);
  ok('nor the streamlabs status', viewer.streamlabs === undefined);
  ok('nor what anybody paid', !body.includes('"amount"'));
  check('but they do see the prices', viewer.prices.listed, 6);
  check('and the cheaper list', viewer.catalogue.length, 2);

  /* Replayed on the next poll, the same tip must not queue a second copy. */
  const before = queue(env).requests.length;
  await tipsAre(env, [donation(100, 'Nyx', 'American Idiot by Green Day', 6)]);
  await get(env, BROADCASTER);
  check('a replayed tip queues nothing twice', queue(env).requests.length, before);
}

/* ══ 7. WHAT CANNOT BE PRICED IS NOT GUESSED ══ */
{
  /* Each of these is somebody's money, so none may be silently dropped and
     none may be turned into a request on a guess. They wait, with a reason
     a moderator can act on. */
  const cases = [
    { why: 'underpaid for an unlisted song',
      tip: donation(200, 'A', 'Caprici di Diablo', 6), reason: 'underpaid', needed: 10 },
    { why: 'underpaid even for a listed one',
      tip: donation(201, 'B', 'YYZ — Rush', 3), reason: 'underpaid', needed: 6 },
    { why: 'no song in the message',
      tip: donation(202, 'C', '', 20), reason: 'no-song' },
    { why: 'a currency this cannot price',
      tip: { ...donation(203, 'D', 'YYZ — Rush', 20), currency: 'EUR' }, reason: 'currency' },
  ];

  for (const c of cases) {
    const env = seeded({ catalogue: ['YYZ — Rush'] });
    await post(env, BROADCASTER, { action: 'open' });
    await tipsAre(env, [c.tip]);
    const st = await get(env, BROADCASTER);
    check(c.why + ': queues nothing', st.requests.length, 0);
    check(c.why + ': waits for a human', (st.tips[0] || {}).reason, c.reason);
    if (c.needed) check(c.why + ': says what it needed', st.tips[0].needed, c.needed);
  }

  /* A song already waiting. Two people have paid for one performance, and
     which of them goes without is not a decision code should make. */
  {
    const env = seeded({ catalogue: [] });
    await post(env, BROADCASTER, { action: 'open' });
    await tipsAre(env, [donation(210, 'First', 'Painkiller', 10)]);
    await get(env, BROADCASTER);
    await tipsAre(env, [donation(211, 'Second', 'painkiller!!', 10)]);
    const st = await get(env, BROADCASTER);
    check('a second tip for a queued song queues nothing', st.requests.length, 1);
    check('and waits, naming the clash', (st.tips[0] || {}).reason, 'duplicate');
    check('with the song it clashed with', st.tips[0].duplicateOf, 'Painkiller');
  }
}

/* ══ 8. PLACING ONE BY HAND ══════════════ */
{
  const env = seeded({ catalogue: [] });
  await post(env, BROADCASTER, { action: 'open' });
  await tipsAre(env, [donation(300, 'Ghost', 'pls play something by rush idk', 10)]);

  let st = await get(env, BROADCASTER);
  check('a vague tip is queued as written', st.requests.length, 1);

  /* A tip with no song at all is the one that needs a human. */
  await tipsAre(env, [donation(301, 'Quiet', '', 10)]);
  st = await get(env, BROADCASTER);
  check('a songless tip waits', st.tips.length, 1);

  check('a viewer cannot place it',
    (await post(env, '21', { action: 'assign-tip', tipId: '301', song: 'Tom Sawyer' })).status, 403);
  check('a moderator can, naming the song',
    (await post(env, BROADCASTER, { action: 'assign-tip', tipId: '301', song: 'Tom Sawyer — Rush' })).status, 200);

  st = await get(env, BROADCASTER);
  check('it is queued under the name the moderator gave',
    st.requests.some(r => r.song === 'Tom Sawyer — Rush'), true);
  check('and off the waiting list', st.tips.length, 0);

  /* Placed onto a song already waiting would charge one performance twice
     over, which is what parked it to begin with. */
  await tipsAre(env, [donation(302, 'Dup', '', 10)]);
  await get(env, BROADCASTER);
  check('placing it onto a queued song is refused',
    (await post(env, BROADCASTER, { action: 'assign-tip', tipId: '302', song: 'tom sawyer rush' })).status, 409);

  /* Dismissed is still APPLIED, so it cannot come back next poll. */
  check('a moderator can dismiss it instead',
    (await post(env, BROADCASTER, { action: 'drop-tip', tipId: '302' })).status, 200);
  await post(env, BROADCASTER, { action: 'refresh-tips' });
  check('a dismissed tip does not come back', (await get(env, BROADCASTER)).tips.length, 0);
}

/* ══ 9. STREAMLABS BEING DOWN ════════════ */
{
  const env = seeded({ catalogue: [] });
  await post(env, BROADCASTER, { action: 'open' });
  await post(env, BROADCASTER, { action: 'request', song: 'Still Here' });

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
