#!/usr/bin/env node
/* ══════════════════════════════════════════════
   INVENTORY EQUIP — test suite

     node server/scripts/test-inventory-equip.js

   - Unequip ('none') succeeds for every caller: the profile page, Memory
     Match's and Skull Clicker's "Default" options. It used to look the item
     up first, so 'none' 404'd everywhere.
   - An item only fits the slot(s) its type belongs to: a badge cannot be
     worn as a banner or name effect. Unknown game/slot → 400.
   - Card backs / emote packs equip by the owned item's real id, persist
     (the GET returns that id and Memory Match's own resolver maps it back to
     its card-back key), and older slug-based calls ('cobweb') still resolve.
   - Skull Clicker ids are per-type ('void' is a skin AND a click effect);
     each slot picks the item of its own type.
   ══════════════════════════════════════════════ */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { onRequestGet, onRequestPost, EQUIP_SLOTS, consumeConsumable, refundConsumable } from '../../functions/api/inventory.js';
import { onRequestPost as redeemPost, createItemCode, activateItemCode } from '../../functions/api/item-codes.js';

const here = dirname(fileURLToPath(import.meta.url));

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), x = JSON.stringify(expected);
  if (a === x) { passed++; return; }
  failures.push(`${label}\n      expected ${x}\n      got      ${a}`);
}

/* mutate() mirrors server/lib/kv.js: one caller per key at a time, the
   mutator sees the row as it is now, undefined = no write. put() exists only
   so a regression back to get-then-put is still observable in `puts`. */
function makeEnv(store) {
  let writes = 0;
  let puts = 0;
  const locks = new Map();
  const tick = () => new Promise(r => setTimeout(r, 0));
  return {
    get writes() { return writes; },
    get puts() { return puts; },
    MARKETPLACE: {
      async get(key) { await tick(); return key in store ? JSON.parse(JSON.stringify(store[key])) : null; },
      async put(key, val) { await tick(); writes++; if (key.startsWith('inv_')) puts++; store[key] = JSON.parse(val); },
      async mutate(key, fn) {
        const prev = locks.get(key) || Promise.resolve();
        let release;
        const mine = new Promise(r => { release = r; });
        locks.set(key, prev.then(() => mine));
        await prev;
        try {
          await tick();
          const cur = key in store ? JSON.parse(JSON.stringify(store[key])) : null;
          const next = await fn(cur);
          await tick();
          if (next === undefined) return cur;
          writes++;
          store[key] = JSON.parse(JSON.stringify(next));
          return next;
        } finally { release(); }
      },
      async listValues({ prefix }) {
        return Object.keys(store).filter(k => k.startsWith(prefix)).map(name => ({ name, value: store[name] }));
      },
    },
  };
}

const cookie = (uid) => 'pham_session=' + encodeURIComponent(JSON.stringify({ user_id: uid, display_name: 'T' }));

async function equip(env, uid, game, slot, itemId) {
  const res = await onRequestPost({ env, request: new Request('http://localhost/api/inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie(uid) },
    body: JSON.stringify({ action: 'equip', game, slot, itemId }),
  }) });
  return { status: res.status, body: await res.json() };
}

async function read(env, uid, game) {
  const res = await onRequestGet({ env, request: new Request(`http://localhost/api/inventory?game=${game}`, {
    headers: { Cookie: cookie(uid) },
  }) });
  return res.json();
}

function freshStore() {
  return {
    inv_1: {
      userId: '1',
      items: [
        { id: 'badge-1', game: 'profile', type: 'badge', name: 'Raid Badge', rarity: 'rare' },
        { id: 'banner-1', game: 'profile', type: 'banner', name: 'Profile Banner', rarity: 'mythic', meta: { theme: 'halloween' } },
        { id: 'fx-1', game: 'profile', type: 'name-effect', name: 'Name Effect', rarity: 'rare' },
        { id: 'title-1', game: 'profile', type: 'title', name: 'Night Owl', rarity: 'common' },
        { id: 'cardback-cobweb-card-back', game: 'memory-match', type: 'cardback', name: 'Cobweb Card Back', rarity: 'common' },
        { id: '10_follower_cardback_common', game: 'memory-match', type: 'cardback', name: 'Crypt Card Back', rarity: 'uncommon' },
        { id: 'emote-pack-haunted-emote-pack', game: 'memory-match', type: 'emote-pack', name: 'Haunted Emote Pack', rarity: 'rare' },
        { id: 'void', game: 'skull-clicker', type: 'skull-skin', name: 'Dark Altar Skull', rarity: 'rare' },
        { id: 'void', game: 'skull-clicker', type: 'click-effect', name: 'Void Click', rarity: 'rare' },
        { id: 'reapermoon', game: 'skull-clicker', type: 'skull-skin', name: 'Reaper Moon Skull', rarity: 'mythic' },
        { id: '40_cosmetic_rare', game: 'skull-clicker', type: 'cosmetic', name: 'Blood Skull Skin', rarity: 'rare' },
        { id: 'crimson', game: 'mana-clash', type: 'dice', name: 'Crimson Dice', rarity: 'rare' },
      ],
      equips: { profile: { badge: 'badge-1', banner: 'banner-1', badgeShowcase: ['badge-1'] } },
    },
  };
}

/* ── Slot map shape ─────────────────────────────────────────────────── */
check('profile slots', Object.keys(EQUIP_SLOTS.profile), ['badge', 'title', 'banner', 'name-effect', 'skull-image']);
check('memory-match slots are gone with the game', EQUIP_SLOTS['memory-match'], undefined);

/* ── 1. Unequip succeeds ────────────────────────────────────────────── */
{
  const store = freshStore();
  const env = makeEnv(store);

  const r = await equip(env, '1', 'profile', 'banner', 'none');
  check('profile unequip → 200', r.status, 200);
  check('profile unequip → success', r.body.success, true);
  check('banner slot cleared', 'banner' in store.inv_1.equips.profile, false);
  check('other slots untouched', store.inv_1.equips.profile.badge, 'badge-1');
  check('showcase untouched', store.inv_1.equips.profile.badgeShowcase, ['badge-1']);

  const again = await equip(env, '1', 'profile', 'banner', 'none');
  check('unequip an empty slot is still fine', again.status, 200);

  /* A slot for a game that no longer exists is refused rather than stored. */
  const gone = await equip(env, '1', 'memory-match', 'card-back', 'none');
  check('a retired game has no slots to equip', gone.status, 400);

  const sc = await equip(env, '1', 'skull-clicker', 'skull-theme', 'none');
  check('Skull Clicker "Default" theme → 200', sc.status, 200);

  const img = await equip(env, '1', 'profile', 'skull-image', 'none');
  check('Skull Clicker "Default" loyalty skull → 200', img.status, 200);

  const bogus = await equip(env, '1', 'profile', 'cape', 'none');
  check('unequip an unknown slot → 400', bogus.status, 400);
}

/* ── Skull Clicker: per-type ids, legacy keys, Mana Clash dice ───────── */
{
  const store = freshStore();
  const env = makeEnv(store);

  const skin = await equip(env, '1', 'skull-clicker', 'skull-theme', 'void');
  check('"void" as skull theme → 200 (the skin, not the click effect)', skin.status, 200);
  const fx = await equip(env, '1', 'skull-clicker', 'click-effect', 'void');
  check('"void" as click effect → 200 (the click effect)', fx.status, 200);

  const moon = await equip(env, '1', 'skull-clicker', 'skull-theme', 'reapermoon');
  check('reapermoon by id → 200', moon.status, 200);

  const legacyCosmetic = await equip(env, '1', 'skull-clicker', 'skull-theme', '40_cosmetic_rare');
  check('legacy type:cosmetic skin by id → 200', legacyCosmetic.status, 200);
  const legacySlug = await equip(env, '1', 'skull-clicker', 'skull-theme', 'blood');
  check('legacy theme key "blood" → its owned item', store.inv_1.equips['skull-clicker']['skull-theme'], '40_cosmetic_rare');
  check('legacy theme key → 200', legacySlug.status, 200);

  const moonAsFx = await equip(env, '1', 'skull-clicker', 'click-effect', 'reapermoon');
  check('skull skin as click effect → 400', moonAsFx.status, 400);

  const dice = await equip(env, '1', 'mana-clash', 'dice', 'crimson');
  check('Mana Clash dice by id → 200', dice.status, 200);
  const diceSlug = await equip(env, '1', 'mana-clash', 'dice', 'nope');
  check('Mana Clash has no slug fallback → 404', diceSlug.status, 404);
}

/* ── Bad bodies ─────────────────────────────────────────────────────── */
{
  const env = makeEnv(freshStore());
  check('missing itemId → 400', (await equip(env, '1', 'profile', 'banner', '')).status, 400);
  check('object itemId → 400', (await equip(env, '1', 'profile', 'banner', { id: 'banner-1' })).status, 400);
  const anon = await onRequestPost({ env, request: new Request('http://localhost/api/inventory', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'equip', game: 'profile', slot: 'banner', itemId: 'none' }),
  }) });
  check('signed out → 401', anon.status, 401);
  check('no writes from refused requests', env.writes, 0);
}

/* ── Races: every inv_ write goes through the row lock ──────────────── */
async function post(env, uid, body, path = '/api/inventory', handler = onRequestPost) {
  const res = await handler({ env, request: new Request('http://localhost' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie(uid) },
    body: JSON.stringify(body),
  }) });
  return { status: res.status, body: await res.json() };
}

/* What a Phamily Time claim-all grant does: add an item under mutate. */
function serverGrant(env, uid, item) {
  return env.MARKETPLACE.mutate(`inv_${uid}`, async (cur) => {
    await new Promise(r => setTimeout(r, 0));
    cur.items.push(item);
    return cur;
  });
}

{
  const store = freshStore();
  const env = makeEnv(store);
  const granted = { id: 'ms_10_badge_2026-10', game: 'profile', type: 'badge', name: 'Fresh Badge', rarity: 'rare' };
  const [eq, sc, us] = await Promise.all([
    equip(env, '1', 'profile', 'title', 'title-1'),
    post(env, '1', { action: 'set-showcase', badgeIds: ['badge-1'] }),
    serverGrant(env, '1', granted),
    equip(env, '1', 'profile', 'name-effect', 'fx-1'),
  ]);
  check('race: equip during a grant → 200', eq.status, 200);
  check('race: set-showcase during a grant → 200', sc.status, 200);
  check('race: granted item survives the concurrent equips', store.inv_1.items.some(i => i.id === granted.id), true);
  check('race: both equips survive', [store.inv_1.equips.profile.title, store.inv_1.equips.profile['name-effect']], ['title-1', 'fx-1']);
  check('race: no unlocked put() of inv_', env.puts, 0);
  void us;
}

{
  /* set-showcase checks ownership against the locked row: a badge granted
     a moment earlier counts, and a duplicate id is folded rather than 400'd. */
  const store = freshStore();
  const env = makeEnv(store);
  const fresh = { id: 'new-badge', game: 'profile', type: 'badge', name: 'New', rarity: 'common' };
  await serverGrant(env, '1', fresh);
  const r = await post(env, '1', { action: 'set-showcase', badgeIds: ['badge-1', 'new-badge', 'badge-1'] });
  check('showcase with a just-granted badge → 200', r.status, 200);
  check('showcase deduped', store.inv_1.equips.profile.badgeShowcase, ['badge-1', 'new-badge']);
  const bad = await post(env, '1', { action: 'set-showcase', badgeIds: ['banner-1'] });
  check('showcase with a non-badge → 400', bad.status, 400);
  check('refused showcase left the old one', store.inv_1.equips.profile.badgeShowcase, ['badge-1', 'new-badge']);
  const tooMany = await post(env, '1', { action: 'set-showcase', badgeIds: ['a', 'b', 'c', 'd', 'e', 'f'] });
  check('showcase over 5 → 400', tooMany.status, 400);
}

{
  /* use: two tabs spending the last consumable — exactly one succeeds. */
  const store = freshStore();
  store.inv_1.items.push({ id: 'egg-1', game: 'dino-park', type: 'egg', name: 'Egg', consumable: true, quantity: 1 });
  store.inv_1.items.push({ id: 'egg-2', game: 'dino-park', type: 'egg', name: 'Egg', consumable: true, quantity: 3 });
  const env = makeEnv(store);
  const [a, b] = await Promise.all([
    post(env, '1', { action: 'use', itemId: 'egg-1' }),
    post(env, '1', { action: 'use', itemId: 'egg-1' }),
  ]);
  check('use race: one success, one 404', [a.status, b.status].sort(), [200, 404]);
  check('use race: the item is gone', store.inv_1.items.some(i => i.id === 'egg-1'), false);
  const s = await post(env, '1', { action: 'use', itemId: 'egg-2' });
  check('use of a stack decrements', [s.status, s.body.remaining], [200, 2]);
  const last = await post(env, '1', { action: 'use', itemId: 'egg-1' });
  check('use of nothing left → 404', last.status, 404);
}

{
  /* consumeConsumable / refundConsumable semantics unchanged. */
  const store = freshStore();
  store.inv_1.items.push({ id: 'wild', game: 'commander-bingo', type: 'wildcard', name: 'Wildcard', consumable: true, quantity: 2 });
  const env = makeEnv(store);
  const r1 = await consumeConsumable(env, '1', { game: 'commander-bingo', type: 'wildcard' });
  check('consumeConsumable spends one', r1, { ok: true, remaining: 1 });
  const [r2, r3] = await Promise.all([
    consumeConsumable(env, '1', { game: 'commander-bingo', type: 'wildcard' }),
    consumeConsumable(env, '1', { game: 'commander-bingo', type: 'wildcard' }),
  ]);
  check('consumeConsumable race: exactly one gets the last', [r2.ok, r3.ok].sort(), [false, true]);
  await refundConsumable(env, '1', { game: 'commander-bingo', type: 'wildcard', name: 'Wildcard' });
  const back = store.inv_1.items.find(i => i.type === 'wildcard');
  check('refundConsumable restores one', [!!back, back && back.quantity], [true, 1]);
}

{
  /* item-codes redeem: grant under the lock, no double-grant, no lost equip. */
  const store = freshStore();
  const env = makeEnv(store);
  const item = { id: 'code-banner', game: 'profile', type: 'banner', name: 'Code Banner', rarity: 'rare' };
  const c1 = await createItemCode(env, item);
  const c2 = await createItemCode(env, item);
  await activateItemCode(env, c1.code, 300);
  await activateItemCode(env, c2.code, 300);
  const [r1, r2, eq] = await Promise.all([
    post(env, '1', { action: 'redeem', code: c1.code }, '/api/item-codes', redeemPost),
    post(env, '1', { action: 'redeem', code: c2.code }, '/api/item-codes', redeemPost),
    equip(env, '1', 'profile', 'title', 'title-1'),
  ]);
  check('redeem race: both codes succeed', [r1.status, r2.status], [200, 200]);
  check('redeem race: the item is granted once', store.inv_1.items.filter(i => i.id === 'code-banner').length, 1);
  check('redeem race: concurrent equip survives', store.inv_1.equips.profile.title, 'title-1');
  const again = await post(env, '1', { action: 'redeem', code: c1.code }, '/api/item-codes', redeemPost);
  check('same code twice → 409', again.status, 409);

  const pot = { id: 'potion', game: 'skull-clicker', type: 'boost', name: 'Potion', rarity: 'common', consumable: true, quantity: 2 };
  const p1 = await createItemCode(env, pot);
  const p2 = await createItemCode(env, pot);
  await activateItemCode(env, p1.code, 300);
  await activateItemCode(env, p2.code, 300);
  await Promise.all([
    post(env, '1', { action: 'redeem', code: p1.code }, '/api/item-codes', redeemPost),
    post(env, '1', { action: 'redeem', code: p2.code }, '/api/item-codes', redeemPost),
  ]);
  const stack = store.inv_1.items.filter(i => i.id === 'potion');
  check('consumable codes stack into one row', [stack.length, stack[0] && stack[0].quantity], [1, 4]);
  check('item-codes made no unlocked put() of inv_', env.puts, 0);
}

if (failures.length) {
  console.error(`\n✗ ${failures.length} failed, ${passed} passed\n`);
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`✓ all ${passed} inventory equip checks passed`);
