#!/usr/bin/env node
/* ══════════════════════════════════════════════
   ANNOUNCING A DRUM REQUEST IN DISCORD

     node server/scripts/test-discord-announce.js

   THE FIVE WAYS THIS GOES WRONG.

     1. IT LEAKS WHAT SOMEBODY PAID. A Discord channel is public,
        searchable and permanent — a worse place for a tip amount than the
        queue page, which at least only shows it to moderators. The post
        carries the song and the name and nothing else.

     2. IT POSTS THE SAME REQUEST TWICE. Announced rows are marked, and
        the mark is checked. But the ORDER matters as much as the mark:
        posting happens before marking, so a crash between them repeats an
        announcement rather than losing one.

     3. IT POSTS NOTHING BECAUSE IT FOUND NO LINK. A song always resolves
        to something, even with no API key and no cache — a search page
        beats a missing link, and that fallback is what lets the whole
        feature run without a Google account.

     4. IT BURNS THE SEARCH ALLOWANCE. The Data API gives about a hundred
        searches a day. A link the tipper pasted, a link pinned to the
        cheaper list, and anything looked up before must all cost nothing.

     5. IT TAKES THE QUEUE DOWN WITH IT. Discord being unreachable, rate
        limiting, or misconfigured must never stop a request somebody paid
        for from being queued and shown.
   ══════════════════════════════════════════════ */

import * as discord from '../../functions/api/discord.js';
import { linksFor, idFromText, watchUrl, searchUrl, YT_CACHE_KEY } from '../../functions/api/youtube.js';
import { onRequestGet, onRequestPost, QUEUE_KEY, CATALOGUE_KEY, normalise } from '../../functions/api/drum-requests.js';
import { TOKENS_KEY, CURSOR_KEY } from '../../functions/api/streamlabs.js';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

const BROADCASTER = '999';
const HOOK = 'https://discord.com/api/webhooks/123456789/abcdefGHIJKL-mnop_qrs';
const realFetch = globalThis.fetch;

function makeEnv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  let chain = Promise.resolve();
  return {
    _store: store,
    TWITCH_BROADCASTER_ID: BROADCASTER,
    DISCORD_WEBHOOK_URL: HOOK,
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

/* Records every outbound call so the Discord body and the YouTube spend
   can both be asserted rather than assumed. */
function stub({ discordStatus = 204, discordBody, youtube } = {}) {
  const calls = { discord: [], youtube: [] };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/api/webhooks/')) {
      calls.discord.push(JSON.parse(opts.body));
      return {
        ok: discordStatus >= 200 && discordStatus < 300,
        status: discordStatus,
        async json() { return discordBody || {}; },
        async text() { return ''; },
      };
    }
    if (u.startsWith('https://www.googleapis.com/youtube/')) {
      calls.youtube.push(u);
      const hit = youtube ? youtube(u, calls.youtube.length) : null;
      return {
        ok: !hit || hit.status === undefined || (hit.status >= 200 && hit.status < 300),
        status: hit && hit.status !== undefined ? hit.status : 200,
        async json() { return hit && hit.body !== undefined ? hit.body : { items: [] }; },
        async text() { return ''; },
      };
    }
    if (u.startsWith('https://streamlabs.com/')) {
      return { ok: true, status: 200, async json() { return { data: [] }; }, async text() { return ''; } };
    }
    throw new Error('unexpected fetch: ' + u);
  };
  return calls;
}

const cookie = (uid, name) => ({
  Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: uid, display_name: name || ('U' + uid) })),
});
async function post(env, uid, body) {
  const request = new Request('https://phantomace.tv/api/drum-requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(uid ? cookie(uid) : {}) },
    body: JSON.stringify(body),
  });
  const res = await onRequestPost({ request, env });
  return { status: res.status, data: await res.json() };
}
async function get(env, uid) {
  const request = new Request('https://phantomace.tv/api/drum-requests', { headers: uid ? cookie(uid) : {} });
  return await (await onRequestGet({ request, env })).json();
}
const queue = (env) => normalise(JSON.parse(env._store.get(QUEUE_KEY) || 'null'));

/* An env with tips ready to become requests. */
function seeded({ catalogue = [], tips = [], key = null } = {}) {
  const env = makeEnv({
    [TOKENS_KEY]: { accessToken: 'at', refreshToken: 'rt' },
    [CURSOR_KEY]: { seen: ['seed'], checkedAt: 1 },
    [CATALOGUE_KEY]: { songs: catalogue.map((c, i) => ({ id: 'cat_' + (i + 1), ...c })), seq: catalogue.length },
  });
  if (key) env.YOUTUBE_API_KEY = key;
  env._tips = tips;
  return env;
}
function tipsReady(env, rows) {
  const c = JSON.parse(env._store.get(CURSOR_KEY));
  env._store.set(CURSOR_KEY, JSON.stringify({ ...c, checkedAt: 1 }));
  env._pending = rows;
}
const donation = (id, name, message, amount = 10) => ({
  donation_id: String(id), created_at: '1700000000', currency: 'USD',
  amount: String(amount), name, message,
});

/* Streamlabs is stubbed per-env so each case controls its own tips. */
function withTips(env, rows, inner) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://streamlabs.com/api/v2.0/donations')) {
      return { ok: true, status: 200, async json() { return { data: rows }; }, async text() { return ''; } };
    }
    return prev(url, opts);
  };
  return inner();
}

/* ══ 1. READING A LINK OUT OF TEXT ══════════════ */
{
  check('a plain watch url', idFromText('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  check('the shortener', idFromText('check https://youtu.be/dQw4w9WgXcQ out'), 'dQw4w9WgXcQ');
  check('a shorts link', idFromText('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  check('tracking parameters do not hide it',
    idFromText('https://www.youtube.com/watch?si=xyz&v=dQw4w9WgXcQ&t=42s'), 'dQw4w9WgXcQ');
  check('no link is no link', idFromText('American Idiot by Green Day'), null);
  check('and neither is another site', idFromText('https://vimeo.com/12345678901'), null);
}

/* ══ 2. A LINK IS ALWAYS FOUND ══════════════════ */
{
  /* NO KEY AT ALL. This is the configuration somebody gets by setting up
     Discord and stopping there, and it has to work. */
  const env = makeEnv();
  stub();
  const links = await linksFor(env, [{ song: 'American Idiot — Green Day', message: '', listedUrl: '' }]);
  const hit = links.get('American Idiot — Green Day');
  check('with no API key it still resolves', hit.how, 'search-page');
  ok('to a youtube search for the song', hit.url.startsWith('https://www.youtube.com/results?'));
  ok('carrying the song', decodeURIComponent(hit.url).includes('American Idiot'));
  globalThis.fetch = realFetch;
}

/* ══ 3. THE ALLOWANCE IS NOT WASTED ═════════════ */
{
  /* The Data API gives about a hundred searches a day, so the three free
     routes must never spend one. */
  const env = makeEnv();
  env.YOUTUBE_API_KEY = 'k';
  const calls = stub();

  await linksFor(env, [{ song: 'A', message: 'play https://youtu.be/dQw4w9WgXcQ', listedUrl: '' }]);
  check('a link the tipper pasted costs no search', calls.youtube.length, 0);

  await linksFor(env, [{ song: 'B', message: '', listedUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' }]);
  check('a link pinned to the list costs no search', calls.youtube.length, 0);

  const tipper = await linksFor(env, [{ song: 'A', message: 'https://youtu.be/dQw4w9WgXcQ', listedUrl: '' }]);
  check('and the tipper’s own link is the one used',
    tipper.get('A').url, watchUrl('dQw4w9WgXcQ'));
  globalThis.fetch = realFetch;
}
{
  /* A real search, then the same song again from cache. */
  const env = makeEnv();
  env.YOUTUBE_API_KEY = 'k';
  const calls = stub({ youtube: () => ({ body: { items: [{ id: { videoId: 'zzzzzzzzzzz' } }] } }) });

  const first = await linksFor(env, [{ song: 'YYZ — Rush', message: '', listedUrl: '' }]);
  check('a search resolves to the video', first.get('YYZ — Rush').url, watchUrl('zzzzzzzzzzz'));
  check('and cost one call', calls.youtube.length, 1);

  const second = await linksFor(env, [{ song: 'yyz   RUSH!', message: '', listedUrl: '' }]);
  check('the same song spelled differently is served from cache',
    second.get('yyz   RUSH!').url, watchUrl('zzzzzzzzzzz'));
  check('costing nothing', calls.youtube.length, 1);
  globalThis.fetch = realFetch;
}
{
  /* A spent allowance must back off, not retry on every poll. */
  const env = makeEnv();
  env.YOUTUBE_API_KEY = 'k';
  const calls = stub({ youtube: () => ({ status: 403, body: { error: { message: 'quota' } } }) });

  const first = await linksFor(env, [{ song: 'One', message: '', listedUrl: '' }]);
  check('a spent allowance still returns a link', first.get('One').how, 'search-page');
  check('having asked once', calls.youtube.length, 1);

  await linksFor(env, [{ song: 'Two', message: '', listedUrl: '' }]);
  check('and does not ask again straight away', calls.youtube.length, 1);
  globalThis.fetch = realFetch;
}

/* ══ 4. WHAT THE MESSAGE SAYS ═══════════════════ */
{
  const one = discord.requestMessage([{ song: 'American Idiot — Green Day', by: 'Nyx', url: 'https://youtu.be/x' }]);
  ok('one request names the song', one.includes('American Idiot — Green Day'));
  ok('and who asked', one.includes('Nyx'));
  ok('and carries the link bare, so Discord unfurls it', one.includes('https://youtu.be/x'));
  ok('the link is not wrapped', !one.includes('<https://youtu.be/x>'));

  const many = discord.requestMessage([
    { song: 'A', by: 'One', url: 'https://youtu.be/a' },
    { song: 'B', by: 'Two', url: 'https://youtu.be/b' },
  ]);
  ok('a batch says how many', many.includes('2 new drum requests'));
  /* Several unfurled players in one message is a wall. */
  ok('and suppresses the players', many.includes('<https://youtu.be/a>'));

  check('nothing to say says nothing', discord.requestMessage([]), '');
}

/* ══ 5. END TO END, AND WHAT NEVER GOES OUT ═════ */
{
  const env = seeded({ catalogue: [{ song: 'American Idiot — Green Day', url: watchUrl('listedaaaaa') }] });
  await post(env, BROADCASTER, { action: 'open' });

  const calls = stub();
  await withTips(env, [
    donation(500, 'Nyx', 'American Idiot by Green Day', 6),
    donation(501, 'Corvus', 'Caprici di Diablo', 10),
  ], () => get(env, BROADCASTER));

  check('one post for the batch, not one each', calls.discord.length, 1);
  const body = calls.discord[0].content;
  ok('it names both songs', body.includes('American Idiot') && body.includes('Caprici di Diablo'));
  ok('and both askers', body.includes('Nyx') && body.includes('Corvus'));

  /* THE LEAK TEST, and the strictest one in the project: a public channel
     is a worse place for this than the queue page. */
  ok('what they paid is not in the message', !/\$|\b6\b|\b10\b|USD/.test(body));
  ok('nor is any id', !body.includes('500') && !body.includes('501'));

  /* The listed song uses PhantomACE's pinned version. */
  ok('a pinned video is the one posted', body.includes('listedaaaaa'));

  /* And nobody gets pinged by a song title. */
  check('pings are disabled', calls.discord[0].allowed_mentions, { parse: [] });

  /* Marked, so the next poll does not post them again. */
  await withTips(env, [], () => get(env, BROADCASTER));
  check('a second pass posts nothing', calls.discord.length, 1);
  ok('every request is marked announced', queue(env).requests.every(r => r.announced === true));

  /* The tip note was kept only to look for a link in, and is dropped once
     the announcement is out. */
  ok('no tip message is kept afterwards', queue(env).requests.every(r => r.tipMessage === undefined));
  globalThis.fetch = realFetch;
}

/* ══ 6. DISCORD FAILING NEVER COSTS A REQUEST ═══ */
{
  for (const [label, opts] of [
    ['unreachable', { discordStatus: 500 }],
    ['rate limited', { discordStatus: 429, discordBody: { retry_after: 2 } }],
  ]) {
    const env = seeded({});
    await post(env, BROADCASTER, { action: 'open' });
    const calls = stub(opts);
    const st = await withTips(env, [donation(600, 'Nyx', 'Painkiller', 10)], () => get(env, BROADCASTER));

    check(label + ': the request is queued anyway', st.requests.length, 1);
    check(label + ': and the queue still renders', st.requests[0].song, 'Painkiller');
    ok(label + ': left unannounced, to retry', queue(env).requests[0].announced === false);
    ok(label + ': and a moderator is told', !!st.discord.error);
    check(label + ': tried once', calls.discord.length, 1);
    globalThis.fetch = realFetch;
  }

  /* A 429 holds off until Discord's own retry_after, rather than any
     number written in this codebase. */
  {
    const env = makeEnv();
    const calls = stub({ discordStatus: 429, discordBody: { retry_after: 30 } });
    await discord.post(env, 'first');
    const second = await discord.post(env, 'second');
    check('a held-off post does not call out again', calls.discord.length, 1);
    check('and says why', second.reason, 'rate-limited');
    ok('for about as long as Discord asked', second.retryAfterMs > 25000);
    globalThis.fetch = realFetch;
  }
}

/* ══ 7. NOT CONFIGURED IS NOT AN ERROR ══════════ */
{
  const env = seeded({});
  delete env.DISCORD_WEBHOOK_URL;
  await post(env, BROADCASTER, { action: 'open' });
  const calls = stub();
  const st = await withTips(env, [donation(700, 'Nyx', 'Painkiller', 10)], () => get(env, BROADCASTER));

  check('with no webhook the request still queues', st.requests.length, 1);
  check('nothing is posted', calls.discord.length, 0);
  check('and it is not reported as a failure', st.discord.error, null);
  check('the panel just says it is not set up', st.discord.configured, false);

  /* A half-filled variable must not send the site's requests elsewhere. */
  check('a non-webhook URL is refused',
    discord.isConfigured({ DISCORD_WEBHOOK_URL: 'https://evil.example/api/webhooks/1/x' }), false);
  check('and so is a bot API url',
    discord.isConfigured({ DISCORD_WEBHOOK_URL: 'https://discord.com/api/v10/channels/1/messages' }), false);
  ok('a real webhook is accepted', discord.isConfigured({ DISCORD_WEBHOOK_URL: HOOK }));
  globalThis.fetch = realFetch;
}

/* ══ 8. A HAND-ADDED SONG IS NOT A REQUEST ══════ */
{
  const env = seeded({});
  await post(env, BROADCASTER, { action: 'open' });
  const calls = stub();
  await post(env, BROADCASTER, { action: 'request', song: 'Something I fancy' });
  await withTips(env, [], () => get(env, BROADCASTER));

  /* The post says a request came in and who asked. A moderator adding a
     song is neither, and announcing it would credit the request to
     whatever name was typed in the box. */
  check('a moderator adding a song announces nothing', calls.discord.length, 0);
  globalThis.fetch = realFetch;
}

/* ══ 9. REGISTRATIONS ═══════════════════════════ */
{
  const { SINGLETONS } = await import('../lib/registry.js');
  ok('yt_link_cache is mapped', !!SINGLETONS[YT_CACHE_KEY]);
  ok('discord_state is mapped', !!SINGLETONS[discord.DISCORD_STATE_KEY]);

  const { NON_ROUTE_MODULES } = await import('../router.js');
  ok('discord.js is declared non-route', NON_ROUTE_MODULES.has('api/discord.js'));
  ok('youtube.js too', NON_ROUTE_MODULES.has('api/youtube.js'));

  /* The webhook URL is the credential. It must not be reachable. */
  ok('discord.js exports no handler',
    !Object.keys(discord).some(k => /^onRequest/.test(k)));
}

if (failures.length) {
  console.log(`\n[discord-announce] ${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log('  FAIL: ' + f);
  process.exit(1);
}
console.log(`[discord-announce] ${passed} assertions passed.`);
