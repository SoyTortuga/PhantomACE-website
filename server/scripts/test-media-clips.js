#!/usr/bin/env node
/* ══════════════════════════════════════════════
   TWITCH CLIPS ON THE MEDIA WALL

     node server/scripts/test-media-clips.js

   Adding a clip meant downloading it off Twitch and uploading the file.
   A clip is a reference now — slug, title, thumbnail — so nothing is
   stored here and the views stay on the real clip.

   What is pinned, and why each one:

     - THE SLUG IS PARSED, NOT GUESSED. It ends up in an iframe src, and
       people paste every shape of Twitch link there is.
     - THE SLUG IS VERIFIED WITH TWITCH, and a clip belonging to another
       channel is refused. Without that, any clip on Twitch could be put
       on this wall by pasting its link.
     - STAFF ONLY, against the live moderator list.
     - the embed takes its `parent` from the host serving the page.
       Twitch refuses to frame otherwise, so a hardcoded domain works on
       phantomace.tv and nowhere else — including every preview.
     - the same clip twice replaces rather than doubles.
   ══════════════════════════════════════════════ */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { clipSlug, onRequestGet, onRequestPost } from '../../functions/api/media/clip.js';
import { CATEGORIES } from '../../functions/api/media/upload.js';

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

/* ── Every shape of link somebody might paste ────────────────────────── */
{
  const S = 'HungryCovertBeaverDoritosChip';
  check('clips.twitch.tv', clipSlug(`https://clips.twitch.tv/${S}`), S);
  check('the channel page form', clipSlug(`https://www.twitch.tv/phantomace/clip/${S}`), S);
  check('with a query string', clipSlug(`https://www.twitch.tv/phantomace/clip/${S}?filter=clips&range=7d`), S);
  check('mobile', clipSlug(`https://m.twitch.tv/clip/${S}`), S);
  check('no scheme is not a URL, but a bare slug is', clipSlug(S), S);
  check('and surrounding whitespace is forgiven', clipSlug(`  ${S}  `), S);

  check('an empty paste is refused', clipSlug(''), null);
  check('and nothing at all', clipSlug(null), null);
  check('a non-Twitch host is refused', clipSlug('https://evil.example/clip/Abcd'), null);
  /* The check is on the HOST, not on the string containing "twitch.tv" —
     otherwise evil.example/?x=twitch.tv/clip/X would pass. */
  check('a lookalike host is refused', clipSlug('https://twitch.tv.evil.example/clip/Abcd'), null);
  check('a Twitch link that is not a clip is refused', clipSlug('https://www.twitch.tv/phantomace'), null);
  check('a VOD link is refused', clipSlug('https://www.twitch.tv/videos/12345'), null);
  /* Path traversal and quoting, since this lands in an attribute. */
  check('a slug with a slash is refused', clipSlug('foo/bar'), null);
  check('a slug with a quote is refused', clipSlug('Abcd"onerror=1'), null);
  check('a slug with an angle bracket is refused', clipSlug('<script>'), null);
  check('a too-short slug is refused', clipSlug('ab'), null);
}

/* ── The route ───────────────────────────────────────────────────────── */
const BROADCASTER = '555';
const SLUG = 'HungryCovertBeaverDoritosChip';

function makeEnv({ moderators = [], clip = undefined, helixStatus = 200 } = {}) {
  const store = new Map();
  store.set('site_moderators', JSON.stringify({ entries: moderators.map(id => ({ userId: String(id) })) }));
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 't', expires_in: 500000 }), { status: 200 });
    }
    if (u.includes('helix/clips')) {
      if (helixStatus !== 200) return new Response('{}', { status: helixStatus });
      return new Response(JSON.stringify({ data: clip === undefined ? [] : [clip] }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  return {
    TWITCH_CLIENT_ID: 'cid',
    TWITCH_CLIENT_SECRET: 'sec',
    TWITCH_BROADCASTER_ID: BROADCASTER,
    MARKETPLACE: {
      async get(k, t) { if (!store.has(k)) return null; const r = store.get(k); return t === 'json' ? JSON.parse(r) : r; },
      async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
      async delete(k) { store.delete(k); },
      async mutate(k, fn) {
        const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
        const next = await fn(cur);
        if (next === undefined) return cur;
        store.set(k, JSON.stringify(next));
        return next;
      },
      async listValues() { return []; },
    },
    store, calls,
  };
}

const REAL_CLIP = {
  id: SLUG, broadcaster_id: BROADCASTER, broadcaster_name: 'PhantomACE',
  title: 'Clutch at 1 HP', creator_name: 'GraveWalker', duration: 28.5,
  view_count: 412, created_at: '2026-10-09T20:11:00Z',
  url: `https://clips.twitch.tv/${SLUG}`,
  thumbnail_url: 'https://clips-media.twitch.tv/x-preview-%{width}x%{height}.jpg',
};

const as = (id) => ({ Cookie: 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: String(id), display_name: 'Mod' + id })) });

const post = async (env, body, headers) => {
  const res = await onRequestPost({
    env,
    request: new Request('https://phantomace.tv/api/media/clip', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) },
      body: JSON.stringify(body),
    }),
  });
  return { status: res.status, data: await res.json() };
};

const index = (env) => {
  const raw = env.store.get('media_index');
  return raw ? JSON.parse(raw) : [];
};

/* ── Staff only ──────────────────────────────────────────────────────── */
{
  const env = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  check('logged out cannot add a clip', (await post(env, { url: SLUG })).status, 403);
  check('nor an ordinary viewer', (await post(env, { url: SLUG }, as('1'))).status, 403);
  check('nothing was written', index(env), []);
  check('a moderator can', (await post(env, { url: SLUG }, as('9'))).status, 200);
  check('and the broadcaster can', (await post(env, { url: SLUG }, as(BROADCASTER))).status, 200);

  const get = await onRequestGet({
    env, request: new Request('https://phantomace.tv/api/media/clip?recent=1'),
  });
  check('the recent list is staff-only too', get.status, 403);
}

/* ── A real clip lands as a reference, not a file ────────────────────── */
{
  const env = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  const r = await post(env, { url: `https://www.twitch.tv/phantomace/clip/${SLUG}` }, as('9'));
  check('it is accepted', r.status, 200);

  const item = index(env)[0];
  check('one item on the wall', index(env).length, 1);
  check('typed as a twitch clip', item.type, 'twitch-clip');
  check('carrying the slug the embed needs', item.slug, SLUG);
  /* The whole point: nothing of it is stored here. */
  ok('with no file', !item.file);
  ok('and no /cdn url', !String(item.url).startsWith('/cdn/'));
  check('the title comes from Twitch', item.title, 'Clutch at 1 HP');
  check('and the clipper is credited', item.clipCreator, 'GraveWalker');
  /* Twitch's thumbnail is a template; a raw %{width} would 404. */
  ok('the thumbnail has its placeholders filled',
    item.thumbnail.includes('480') && !item.thumbnail.includes('%{'));

  /* A typed title wins over Twitch's. */
  const env2 = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  await post(env2, { url: SLUG, title: 'The one with the crit' }, as('9'));
  check('a typed title is used instead', index(env2)[0].title, 'The one with the crit');
}

/* ── Verified with Twitch, not trusted from the paste ────────────────── */
{
  /* A clip that does not exist. */
  const missing = makeEnv({ moderators: ['9'], clip: undefined });
  const r1 = await post(missing, { url: SLUG }, as('9'));
  check('a slug Twitch does not know is refused', r1.status, 404);
  check('and nothing is written', index(missing), []);

  /* THE IMPORTANT ONE: somebody else's clip. Without this check, any clip
     on Twitch could be put on this wall by pasting its link. */
  const foreign = makeEnv({
    moderators: ['9'],
    clip: { ...REAL_CLIP, broadcaster_id: '999', broadcaster_name: 'SomeoneElse' },
  });
  const r2 = await post(foreign, { url: SLUG }, as('9'));
  check('another channel’s clip is refused', r2.status, 400);
  ok('and the message says whose it is', /SomeoneElse/.test(r2.data.error || ''));
  check('nothing is written', index(foreign), []);

  /* Twitch being down is not the same as the clip being wrong. */
  const down = makeEnv({ moderators: ['9'], helixStatus: 503 });
  const r3 = await post(down, { url: SLUG }, as('9'));
  check('a Twitch outage is reported as one', r3.status, 502);

  const bad = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  const r4 = await post(bad, { url: 'https://evil.example/clip/x' }, as('9'));
  check('a non-Twitch link never reaches Twitch', r4.status, 400);
  check('and no Helix call was made', bad.calls.filter(u => u.includes('helix')).length, 0);
}

/* ── The same clip twice replaces rather than doubles ────────────────── */
{
  const env = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  await post(env, { url: SLUG }, as('9'));
  const again = await post(env, { url: `https://clips.twitch.tv/${SLUG}`, title: 'Renamed' }, as('9'));
  check('the second add succeeds', again.status, 200);
  check('and says it replaced one', again.data.replaced, true);
  check('there is still only one', index(env).length, 1);
  check('with the newer title', index(env)[0].title, 'Renamed');
}

/* ── Category and visibility are validated, not echoed ───────────────── */
{
  const env = makeEnv({ moderators: ['9'], clip: REAL_CLIP });
  await post(env, { url: SLUG, category: 'nonsense', role: 'emperor' }, as('9'));
  const item = index(env)[0];
  ok('an unknown category falls back to one the page can filter',
    CATEGORIES.includes(item.category));
  check('and an unknown role to everyone', item.role, null);

  /* The list is imported from upload.js rather than copied — two media
     lists drifting apart is how a category becomes unfilterable. */
  const src = read('functions/api/media/clip.js');
  ok('the category list is imported, not restated',
    /import \{ CATEGORIES, ROLES \} from '\.\/upload\.js'/.test(src));
  check('and no second copy is declared here',
    (src.match(/const CATEGORIES = \[/g) || []), []);
}

/* ── The client renders a reference, and embeds on open ──────────────── */
{
  const js = read('js/pages/media.js');

  ok('the grid draws the thumbnail, not a player',
    /item\.type === 'twitch-clip'[\s\S]{0,200}item\.thumbnail/.test(js));
  /* An embed per tile would load a Twitch player for every clip on the
     wall; the point of the thumbnail is that it does not. */
  ok('the embed is only in the lightbox', /lightbox-clip/.test(js));

  /* Twitch refuses to frame unless `parent` names the host serving the
     page, so hardcoding the domain works in production and nowhere else. */
  ok('the embed parent comes from the host', /parent=\$\{\s*encodeURIComponent\(location\.hostname\)/.test(js));
  ok('and the slug is encoded into the src', /clip=\$\{\s*\n?\s*encodeURIComponent\(item\.slug\)/.test(js));

  /* CLAUDE.md's sandbox rule is about OUR games. Twitch's player is another
     origin and needs scripts and same-origin for itself; a sandbox
     attribute breaks it. What it must NOT have is popups or top-navigation. */
  const iframe = /<iframe class="lightbox-clip"[\s\S]*?><\/iframe>/.exec(js);
  ok('the embed iframe is found', !!iframe);
  const tag = iframe ? iframe[0] : '';
  check('it does not allow popups', (tag.match(/allow-popups/g) || []), []);
  check('nor top navigation', (tag.match(/allow-top-navigation/g) || []), []);
  ok('it sets a referrer policy', /referrerpolicy=/.test(tag));

  /* EVERY FUNCTION THE CLIP PATH CALLS MUST EXIST. The first version called
     loadMedia(), which this file does not have — so a clip was added
     successfully and the page then reported "loadMedia is not defined",
     telling the moderator the add had failed when it had not. A missing
     global is invisible until the line runs, which is why it is checked. */
  const defined = new Set(
    [...js.matchAll(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm)].map(m => m[1]));
  ok('the file\u2019s own functions parse out', defined.size > 10);

  const bodyOf = (name) => {
    const re = new RegExp('(?:async )?function ' + name + '\\([\\s\\S]*?\\n\\}');
    const m = re.exec(js);
    return m ? m[0] : '';
  };
  /* Comments stripped first: the prose in this codebase is long and full of
     ordinary sentences, and a bare scan finds words like "doubling(" in it. */
  const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  const clipBodies = stripComments(
    bodyOf('handleAddClip') + '\n' + bodyOf('loadRecentClips') + '\n' + bodyOf('setUploadMode'));
  ok('the clip handlers were found', clipBodies.length > 200);

  /* Calls in those bodies, minus built-ins and method calls, which are not
     this file's to define. */
  const BUILTIN = new Set(['fetch', 'JSON', 'String', 'Number', 'Boolean', 'Array', 'Object',
    'setTimeout', 'clearTimeout', 'encodeURIComponent', 'parseInt', 'parseFloat', 'Set', 'Map',
    'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'function', 'await', 'new']);
  const called = [...new Set([...clipBodies.matchAll(/(^|[^.\w$])([a-z][A-Za-z0-9_$]*)\s*\(/g)]
    .map(m => m[2]))];
  const missing = called.filter(n => !defined.has(n) && !BUILTIN.has(n));
  check('every function the clip path calls is defined in this file', missing, []);

  /* And the add must not report a failure for a clip that landed: the
     success is shown before the page catches up, and the refresh is outside
     the try. */
  ok('the success is reported before the page catches up',
    /'Added\.'[\s\S]{0,160}added = data\.item/.test(js));
  ok('and a re-add replaces the tile rather than doubling it',
    /GALLERY_DATA\.findIndex\(i => i && i\.id === added\.id\)/.test(js));

/* The gallery lives on the drums page now: About and Media were folded
   into it and both URLs redirect there. The markup moved verbatim, so
   these checks still mean what they meant — only the file changed. */
  const html = read('drums.html');
  ok('the modal offers both ways in', /id="modeClipBtn"/.test(html) && /id="modeFileBtn"/.test(html));
  ok('with a link field', /id="clipUrl"/.test(html));
  ok('and a recent-clip picker', /id="clipRecent"/.test(html));
  ok('the picker loads on demand, not when the modal opens',
    /onclick="loadRecentClips\(\)"/.test(html));
}

/* ── "Recent clips" is ordered by date, not by views ─────────────────── */
{
  /* Twitch hands this list back in DESCENDING VIEW COUNT and offers no sort
     parameter, so the first version of the picker showed the channel's
     biggest clips of all time under the word "Recent". The fake below
     answers the way Twitch does — view-ordered — so a server that just
     forwarded it would fail here. */
  const day = 86400000;
  const twitchOrder = [
    { id: 'huge',   view_count: 180000, created_at: new Date(Date.now() - 20 * day).toISOString() },
    { id: 'big',    view_count: 9000,   created_at: new Date(Date.now() - 2 * day).toISOString() },
    { id: 'middle', view_count: 900,    created_at: new Date(Date.now() - 25 * day).toISOString() },
    { id: 'small',  view_count: 12,     created_at: new Date(Date.now() - 1 * day).toISOString() },
  ].map(c => ({
    ...c, broadcaster_id: BROADCASTER, broadcaster_name: 'PhantomACE',
    title: c.id, creator_name: 'someone', duration: 30,
    url: 'https://clips.twitch.tv/' + c.id,
    thumbnail_url: 'https://x/%{width}x%{height}.jpg',
  }));

  function recentEnv({ windowed = twitchOrder, all = twitchOrder } = {}) {
    const store = new Map();
    store.set('site_moderators', JSON.stringify({ entries: [{ userId: '9' }] }));
    const urls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 500000 }), { status: 200 });
      }
      if (u.includes('helix/clips')) {
        const data = u.includes('started_at=') ? windowed : all;
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    return {
      TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 's', TWITCH_BROADCASTER_ID: BROADCASTER,
      MARKETPLACE: {
        async get(k, t) { if (!store.has(k)) return null; const r = store.get(k); return t === 'json' ? JSON.parse(r) : r; },
        async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
        async delete(k) { store.delete(k); },
        async mutate(k, fn) {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          const next = await fn(cur);
          if (next === undefined) return cur;
          store.set(k, JSON.stringify(next)); return next;
        },
        async listValues() { return []; },
      },
      urls,
    };
  }

  const recent = async (env) => {
    const res = await onRequestGet({
      env,
      request: new Request('https://phantomace.tv/api/media/clip?recent=1', { headers: as('9') }),
    });
    return { status: res.status, data: await res.json() };
  };

  const env = recentEnv();
  const r = await recent(env);
  check('the list comes back', r.status, 200);

  const order = r.data.clips.map(c => c.slug);
  check('NEWEST FIRST, not biggest first', order, ['small', 'big', 'huge', 'middle']);
  ok('which is not the order Twitch gave',
    JSON.stringify(order) !== JSON.stringify(twitchOrder.map(c => c.id)));

  /* The date window is the only lever Twitch offers, so it has to be used. */
  const clipCalls = env.urls.filter(u => u.includes('helix/clips'));
  ok('the query is windowed by date', clipCalls.some(u => u.includes('started_at=')));
  /* And a full page is requested, or the re-sort only reorders the biggest
     thirty in the window rather than finding the newest. */
  ok('and asks for a full page to re-sort', clipCalls.some(u => /first=100\b/.test(u)));

  check('the window it used is reported', r.data.window, '30d');
  ok('with how far back that is', Number(r.data.days) > 0);
}

/* ── A quiet month falls back rather than showing nothing ────────────── */
{
  const day = 86400000;
  const old = [{
    id: 'ancient', broadcaster_id: BROADCASTER, broadcaster_name: 'PhantomACE',
    title: 'ancient', creator_name: 'x', duration: 10, view_count: 5,
    created_at: new Date(Date.now() - 400 * day).toISOString(),
    url: 'https://clips.twitch.tv/ancient', thumbnail_url: 'https://x/%{width}x%{height}.jpg',
  }];

  const store = new Map();
  store.set('site_moderators', JSON.stringify({ entries: [{ userId: '9' }] }));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 't', expires_in: 500000 }), { status: 200 });
    }
    if (u.includes('helix/clips')) {
      /* Nothing in the window, plenty before it. */
      return new Response(JSON.stringify({ data: u.includes('started_at=') ? [] : old }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const env = {
    TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 's', TWITCH_BROADCASTER_ID: BROADCASTER,
    MARKETPLACE: {
      async get(k, t) { if (!store.has(k)) return null; const r = store.get(k); return t === 'json' ? JSON.parse(r) : r; },
      async put() {}, async delete() {},
      async mutate(k, fn) { const n = await fn(null); return n; },
      async listValues() { return []; },
    },
  };

  const res = await onRequestGet({
    env, request: new Request('https://phantomace.tv/api/media/clip?recent=1', { headers: as('9') }),
  });
  const data = await res.json();
  check('an empty month still returns clips', data.clips.length, 1);
  check('and says it fell back to all-time', data.window, 'all');
}

/* ── The picker shows when, and which window ─────────────────────────── */
{
  const js = read('js/pages/media.js');
  ok('each card shows the clip\u2019s date', /formatDate\(c\.createdAt\)/.test(js));
  ok('and the heading reports the window', /data\.window === 'all'/.test(js));
}

/* ── Every field the page reads survives /api/media ──────────────────── */
{
  /* THIS IS THE ONE THAT SHIPPED. /api/media returns a whitelist — rightly,
     since the stored record also holds the storage filename and the
     uploader's id. But a field the page needs and the whitelist forgets just
     disappears, and only after a RELOAD: the client holds the whole item in
     memory right after adding it, so a clip looked perfect until you
     navigated away and came back to a broken thumbnail and a dead embed.

     Derived from what the renderer actually reads, not a list kept by hand —
     a hand-kept list is what the whitelist already is. */
  const js = read('js/pages/media.js');
  const indexSrc = read('functions/api/media/index.js');

  const readsRaw = [...new Set([...js.matchAll(/\bitem\.([a-zA-Z][A-Za-z0-9_]*)/g)].map(m => m[1]))];
  ok('the page reads a healthy number of fields', readsRaw.length > 5);

  const mapBlock = /\.map\(m => \(\{([\s\S]*?)\}\)\);/.exec(indexSrc);
  ok('the media response shape is found', !!mapBlock);
  const returned = new Set(
    [...(mapBlock ? mapBlock[1] : '').matchAll(/^\s*([a-zA-Z][A-Za-z0-9_]*)\s*:/gm)].map(m => m[1]));
  ok('and lists its fields', returned.size > 5);

  const dropped = readsRaw.filter(f => !returned.has(f));
  check('every field the page reads is returned by the API', dropped, []);

  /* The clip-specific ones by name, because they are the ones that broke and
     a derived check can only catch what the renderer still mentions. */
  for (const f of ['slug', 'thumbnail', 'duration', 'clipCreator']) {
    ok(`${f} survives the API`, returned.has(f));
  }

  /* And the whitelist is still a whitelist: the storage filename and the
     uploader's id must NOT come back. Replacing it with a spread would fix
     the bug above and leak these. */
  for (const f of ['file', 'uploadedById', 'contentType']) {
    ok(`${f} is still withheld`, !returned.has(f));
  }
}

/* ── YouTube links, and Shorts ───────────────────────────────────────── */
{
  const { youtubeRef } = await import('../../functions/api/media/clip.js');
  const ID = 'aqz-KE-bpKQ';

  /* The URL says whether it is a Short. oEmbed's width/height is the size
     you ASKED for, not the video's shape, so it cannot answer this. */
  check('a Shorts link is a Short', youtubeRef(`https://www.youtube.com/shorts/${ID}`), { id: ID, short: true });
  check('mobile Shorts too', youtubeRef(`https://m.youtube.com/shorts/${ID}`), { id: ID, short: true });
  check('a watch link is not', youtubeRef(`https://www.youtube.com/watch?v=${ID}`), { id: ID, short: false });
  check('with extra params', youtubeRef(`https://www.youtube.com/watch?v=${ID}&t=30s`), { id: ID, short: false });
  check('the short domain', youtubeRef(`https://youtu.be/${ID}`), { id: ID, short: false });
  check('and an embed url', youtubeRef(`https://www.youtube.com/embed/${ID}`), { id: ID, short: false });

  check('a lookalike host is refused', youtubeRef(`https://youtube.com.evil.example/shorts/${ID}`), null);
  check('another site is refused', youtubeRef(`https://evil.example/shorts/${ID}`), null);
  check('a channel page is not a video', youtubeRef('https://www.youtube.com/@PhantomACE'), null);
  /* A bare id is NOT taken: eleven characters could equally be a Twitch
     slug, and guessing between them is worse than wanting the link. */
  check('a bare id is not guessed at', youtubeRef(ID), null);
  check('a malformed id is refused', youtubeRef('https://www.youtube.com/shorts/short'), null);

  /* ── through the route ── */
  const OEMBED = {
    title: 'Insane 1v5', author_name: 'PhantomACE',
    author_url: 'https://www.youtube.com/@PhantomACE',
    thumbnail_url: `https://i.ytimg.com/vi/${ID}/hqdefault.jpg`,
  };

  function ytEnv({ oembed = OEMBED, status = 200 } = {}) {
    const store = new Map();
    store.set('site_moderators', JSON.stringify({ entries: [{ userId: '9' }] }));
    globalThis.fetch = async (url) => {
      if (String(url).includes('youtube.com/oembed')) {
        if (status !== 200) return new Response('{}', { status });
        return new Response(JSON.stringify(oembed), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    return {
      TWITCH_CLIENT_ID: 'c', TWITCH_CLIENT_SECRET: 's', TWITCH_BROADCASTER_ID: BROADCASTER,
      MARKETPLACE: {
        async get(k, t) { if (!store.has(k)) return null; const r = store.get(k); return t === 'json' ? JSON.parse(r) : r; },
        async put(k, v) { store.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
        async delete(k) { store.delete(k); },
        async mutate(k, fn) {
          const cur = store.has(k) ? JSON.parse(store.get(k)) : null;
          const next = await fn(cur);
          if (next === undefined) return cur;
          store.set(k, JSON.stringify(next)); return next;
        },
        async listValues() { return []; },
      },
      store,
    };
  }
  const idx = (env) => { const r = env.store.get('media_index'); return r ? JSON.parse(r) : []; };

  {
    const env = ytEnv();
    const r = await post(env, { url: `https://www.youtube.com/shorts/${ID}` }, as('9'));
    check('a Short is accepted', r.status, 200);
    const it = idx(env)[0];
    check('typed as youtube', it.type, 'youtube');
    check('remembering it is vertical', it.short, true);
    check('with the video id the embed needs', it.videoId, ID);
    check('the title comes from YouTube', it.title, 'Insane 1v5');
    check('and the channel is credited', it.clipCreator, 'PhantomACE');
    ok('with a thumbnail', /i\.ytimg\.com/.test(it.thumbnail));
    ok('and no file', !it.file);
  }

  {
    const env = ytEnv();
    await post(env, { url: `https://www.youtube.com/watch?v=${ID}` }, as('9'));
    check('a normal video is not marked short', idx(env)[0].short, false);
  }

  /* Another channel's video, refused by name — the same rule the Twitch
     side applies, and the reason a paste cannot put anyone's video here. */
  {
    const env = ytEnv({ oembed: { ...OEMBED, author_name: 'SomeoneElse',
      author_url: 'https://www.youtube.com/@SomeoneElse' } });
    const r = await post(env, { url: `https://www.youtube.com/shorts/${ID}` }, as('9'));
    check('another channel is refused', r.status, 400);
    ok('naming them', /SomeoneElse/.test(r.data.error || ''));
    check('and nothing is stored', idx(env), []);
  }

  {
    const env = ytEnv({ status: 400 });
    const r = await post(env, { url: `https://www.youtube.com/shorts/${ID}` }, as('9'));
    check('an id YouTube does not have is refused', r.status, 404);
  }
  {
    const env = ytEnv({ status: 500 });
    const r = await post(env, { url: `https://www.youtube.com/shorts/${ID}` }, as('9'));
    check('a YouTube outage is reported as one', r.status, 502);
  }

  /* Staff only, like everything else that writes to the wall. */
  {
    const env = ytEnv();
    check('a viewer cannot add one', (await post(env, { url: `https://youtu.be/${ID}` }, as('1'))).status, 403);
  }

  /* The same video twice replaces rather than doubling. */
  {
    const env = ytEnv();
    await post(env, { url: `https://youtu.be/${ID}` }, as('9'));
    const again = await post(env, { url: `https://www.youtube.com/shorts/${ID}`, title: 'Renamed' }, as('9'));
    check('the second add replaces', again.data.replaced, true);
    check('one item', idx(env).length, 1);
    check('with the new title', idx(env)[0].title, 'Renamed');
  }

  /* ── the client ── */
  const js = read('js/pages/media.js');
  ok('the tile draws the YouTube thumbnail', /item\.type === 'youtube'/.test(js));
  /* The privacy-enhanced domain sets no cookies until somebody presses
     play, which is why it is used rather than youtube.com. */
  ok('the embed uses youtube-nocookie', /youtube-nocookie\.com\/embed\//.test(js));
  ok('and never plain youtube.com/embed', !/[^-]www\.youtube\.com\/embed\//.test(js));
  ok('the video id is encoded into the src', /encodeURIComponent\(item\.videoId\)/.test(js));
  ok('a Short gets a portrait box', /item\.short \? ' is-short'/.test(js));

  const css = read('css/pages/media.css');
  ok('which the stylesheet makes 9:16', /\.lightbox-clip\.is-short[\s\S]{0,200}aspect-ratio: 9 \/ 16/.test(css));

  /* THE WHITELIST, again. /api/media returns named fields; the clip fields
     were forgotten once and every tile broke on reload. */
  const indexSrc = read('functions/api/media/index.js');
  for (const f of ['videoId', 'short']) {
    ok(`${f} survives the API`, new RegExp('^\\s*' + f + ':', 'm').test(indexSrc));
  }

  /* The channel the route checks against must match the one the site links
     to, or every paste is refused — or worse, none is. */
  const route = read('functions/api/media/clip.js');
  const handle = /const YT_CHANNEL = '(@[A-Za-z0-9_.-]+)'/.exec(route);
  ok('the route names a channel', !!handle);
  const components = read('js/components.js');
  ok('and it is the one the site links to',
    !!handle && components.includes('youtube.com/' + handle[1]));
}

/* ── Report ─────────────────────────────────────────────────────────── */
if (failures.length) {
  console.error(`\n✗ ${failures.length} failed, ${passed} passed\n`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`[media-clips] ${passed} assertions passed.`);
