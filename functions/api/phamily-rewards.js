/* ══════════════════════════════════════════════
   PHAMILY TIME REWARDS — the canonical table.

   THIS FILE EXISTS BECAUSE THE SERVER USED TO TAKE THE CLIENT'S WORD FOR IT.
   handleClaimReward read rewardType, rewardRarity and rewardName straight
   out of the request body and handed them to grantReward, which decides what
   is actually granted:

     - rarity picks the entry count, so a level-2 common giveaway reward
       claimed with rewardRarity:'mythic' paid 50 entries instead of 2
     - type picks the item mapper, so a giveaway reward could be turned into
       a badge, a banner or a dice pack
     - name is read for the words "guaranteed" and "mutant", so any reward
       named "Guaranteed Mutant Egg" produced exactly that

   The only things checked were that the key had not been claimed and that
   the level in the key had been reached. Every reward on the track was
   therefore claimable at mythic by anyone past level 2.

   Definitions are a VERBATIM PORT of the three functions in
   js/pages/phamily-time.js, and server/scripts/test-phamily-rewards.js
   evaluates that file's copies and asserts the two agree, so the pair cannot
   drift apart silently.
   ══════════════════════════════════════════════ */

/* The season month ('YYYY-MM' in the broadcaster's timezone) drives the
   monthly cosmetic THEME below. Shared with the giveaway ledger, the watch
   handler and the seasonal reset, so a themed reward lands in the same month
   as the watch time that earned it.

   THE TABLES ARE A FUNCTION OF THE MONTH, NOT OF WHEN THE MODULE LOADED.
   They used to be built once at import with monthKey() read inside each
   define*(), which broke two ways:
     - a server started in October kept serving October's table into
       November, because nothing ever rebuilt it
     - a grace-period claim of LAST month's reward (claim-prev) looked its key
       up in THIS month's table, so a September key paid October content
   Every lookup now names the month it is asking about (rewardTablesFor(mk)),
   memoised per month. The client mirror in js/pages/phamily-time.js has the
   same per-month builder; test-phamily-rewards.js compares the two for every
   themed month plus an unthemed one. */
import { monthKey } from './season-time.js';
/* What a Sigil reward is WORTH comes from the currency's own table —
   this file used to carry two copies of it, one per reward track. */
import { SIGILS_BY_RARITY } from './sigils.js';

const REWARD_ICONS = {
    giveaway: '🎫',
    egg: '🥚',
    cardback: '🃏',
    emote: '😈',
    bingo: '🎰',
    wildcard: '⭐',
    dice: '🎲',
    cosmetic: '💀',
    badge: '🛡️',
    title: '👑',
    banner: '🏳️',
    nameeffect: '✨',
    room: '🛋️',
};

/* THE TEN MILESTONE LEVELS, written out rather than computed from an
   interval. Halving the pass put them on 7.5-level spacing, which no
   whole-number interval expresses: the ladder is even in intent and
   uneven in integers, so the integers are the honest thing to state. */
const MILESTONE_LEVELS = [8, 15, 23, 30, 38, 45, 53, 60, 68, 75];

/* THE BADGE ART IS STILL NAMED BY THE OLD LEVELS, and deliberately so. The
   files are ms-15 … ms-150 (plus a themed set per month), and a milestone
   badge already granted carries its path in meta.image. Renaming the PNGs
   would 404 every badge anyone has already earned, so instead the art is
   looked up BY RUNG: rung 1 is level 8 now and its art is still ms-15.png.

   The filename is therefore an opaque id for "rung N art", not a level. */
const MILESTONE_ART_IDS = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150];

export function milestoneArtId(level) {
  const i = MILESTONE_LEVELS.indexOf(Number(level));
  return i >= 0 ? MILESTONE_ART_IDS[i] : level;
}

/* Milestone rarity, on the halved scale: the top two rungs are mythic and
   the middle four rare, exactly as 120/60 did on the old one. */
export function milestoneRarity(level) {
  return level >= 60 ? 'mythic' : level >= 30 ? 'rare' : 'uncommon';
}

/* ── SEASONAL THEMES ───────────────────────────────────────────────────
   A month-keyed cosmetic skin over the base table. A reward override touches
   cosmeticId / name / desc ONLY — never level, type, rarity or icon — so every
   reward KEY is identical to a base month and claim-state is unchanged. Slots
   are keyed `${level}_${type}_${rarity}`. Milestone themes replace the ten
   titles, stamp meta.theme on every banner / name-effect bonus (the cosmetics
   resolver yields <theme>-<tier>) and re-skin the bonus dice by level.
   Duplicated verbatim in js/pages/phamily-time.js; the drift guard compares
   both sides for every month named here. A new theme month goes in these
   three maps AND in SEASON_THEMES below. */
const FOLLOWER_THEMES = {
  '2026-10': {
    '43_skull-skin_rare': { cosmeticId:'bonewhite', name:'Bonewhite Skull', desc:'The Bonewhite Skull theme for Skull Clicker' },
    '48_dice_rare':       { cosmeticId:'ash', name:'Ashen Dice', desc:'Ashen-grey dice for Mana Clash' },
  },
  '2026-11': {
    '43_skull-skin_rare': { cosmeticId:'hollowmoon', name:'Hollow Moon Skull', desc:'The Hollow Moon Skull theme for Skull Clicker' },
    '48_dice_rare':       { cosmeticId:'withered', name:'Withered Wheat Dice', desc:'Withered-wheat dice for Mana Clash' },
  },
};
const PHAMILY_THEMES = {
  '2026-10': {
    '24_dice_rare':         { cosmeticId:'slate', name:'Graveslate Dice', desc:'Graveslate dice for Mana Clash' },
    '33_skull-skin_rare':   { cosmeticId:'graveash', name:'Graveash Skull', desc:'The Graveash Skull theme for Skull Clicker' },
    '43_click-effect_rare': { cosmeticId:'wraith', name:'Wraith Wisp', desc:'The Wraith Wisp click effect for Skull Clicker' },
    '48_dice_rare':         { cosmeticId:'pitch', name:'Pitch Black Dice', desc:'Pitch-black dice for Mana Clash' },
    '58_skull-skin_mythic':{ cosmeticId:'reapermoon', name:'Reaper Moon Skull', desc:'The Reaper Moon Skull theme for Skull Clicker' },
    '65_dice_mythic':      { cosmeticId:'ember', name:'Ember Dice', desc:'Ember-lit dice for Mana Clash' },
  },
  '2026-11': {
    '24_dice_rare':         { cosmeticId:'chaff', name:'Chaff & Husk Dice', desc:'Chaff-and-husk dice for Mana Clash' },
    '33_skull-skin_rare':   { cosmeticId:'chaff', name:'Chaff Field Skull', desc:'The Chaff Field Skull theme for Skull Clicker' },
    '43_click-effect_rare': { cosmeticId:'bonesickle', name:'Bone Sickle Slash', desc:'The Bone Sickle Slash click effect for Skull Clicker' },
    '48_dice_rare':         { cosmeticId:'crowfeather', name:'Crowfeather Dice', desc:'Crowfeather dice for Mana Clash' },
    '58_skull-skin_mythic':{ cosmeticId:'crowfeather', name:'Crowfeather Skull', desc:'The Crowfeather Skull theme for Skull Clicker' },
    '65_dice_mythic':      { cosmeticId:'hollow', name:'Hollow Moon Dice', desc:'Hollow-moon dice for Mana Clash' },
  },
};
/* NOTE the bare numeric keys below: these are MILESTONE LEVELS, not the
   quoted `level_type_rarity` reward keys used elsewhere in this file. When
   the pass was halved they had to be mapped by RUNG (60 was rung 4, now 30;
   135 was rung 9, now 68) and a regex over quoted keys sailed straight past
   them, silently dropping two dice back to their unthemed versions. */
const MILESTONE_THEMES = {
  '2026-10': {
    theme: 'halloween',
    titles: ['Trick-or-Treater','Candle Bearer','Grave Tender','Pumpkin Knight','Hex Weaver','Nightstalker','Crypt Keeper','Soul Reaper','Dread Warden','Harbinger of Hallows'],
    dice: { 30: { cosmeticId:'blood', name:'Bloodletter Dice' }, 68: { cosmeticId:'wraith', name:'Wraithsilk Dice' } },
  },
  '2026-11': {
    theme: 'harvest',
    titles: ['Gleaner','Crow Caller','Field Warden','Scarecrow Knight','Harvest Witch','Bone Thresher','Barrow Keeper','Sickle Saint','Hollow Lord','Lord of the Last Harvest'],
    dice: { 30: { cosmeticId:'scythe', name:'Bone Sickle Dice' }, 68: { cosmeticId:'scarecrow', name:'Scarecrow Dice' } },
  },
};

/* ── MY ROOM DRIP, BY MONTH ────────────────────────────────────────────
   Each month drips the next tenth of every set, rounded down, interleaved
   so the sets arrive mixed. Levels (and so reward KEYS) never change —
   only the piece ids advance. This used to be ONE hardcoded list that was
   edited in place on the 1st, so September's table "became" October's:
   a grace claim of a September piece paid October's, and the viewer's
   own October claim of that key then deduped to nothing.
   Each tenth is the next run of that set's pieces in catalog order.
   A month with no entry uses the latest entry at or before it. NOTE: no
   fourth tenth has been authored, so December onward keeps November's
   pieces until a '2026-12' entry is added here (and in the mirror).
   Duplicated in js/pages/phamily-time.js; the drift guard compares every
   month. See docs/ROOM-PLAN.md. */
const FOLLOWER_ROOM_DRIPS = {
  '2026-09': [
    [2,'snacks-r1c1'], [5,'posters-r1c1'], [7,'consoles-r1c1'],
    [11,'keyboards-r1c1'], [13,'led-strips-r1c1'], [16,'monitors-r1c1'],
    [19,'smart-r1c1'], [22,'pc-towers-r1c1'], [24,'snacks-r1c2'],
    [27,'posters-r1c2'], [30,'consoles-r1c2'], [32,'keyboards-r1c2'],
    [35,'led-strips-r1c2'], [38,'monitors-r1c2'], [41,'smart-r1c2'],
    [44,'snacks-r1c3'], [46,'posters-r1c3'], [49,'consoles-r1c3'],
    [52,'led-strips-r1c3'], [55,'snacks-r1c4'], [57,'led-strips-r1c4'],
    [60,'snacks-r1c5'], [62,'led-strips-r1c5'], [66,'snacks-r1c6'],
    [68,'led-strips-r1c6'], [71,'snacks-r1c7'],
  ],
  '2026-10': [
    [2,'snacks-r1c8'], [5,'posters-r1c4'], [7,'consoles-r1c4'],
    [11,'keyboards-r1c3'], [13,'led-strips-r1c7'], [16,'monitors-r1c3'],
    [19,'smart-r1c3'], [22,'pc-towers-r1c2'], [24,'snacks-r1c9'],
    [27,'posters-r1c5'], [30,'consoles-r1c5'], [32,'keyboards-r1c4'],
    [35,'led-strips-r1c8'], [38,'monitors-r1c4'], [41,'smart-r1c4'],
    [44,'snacks-r1c10'], [46,'posters-r1c6'], [49,'consoles-r1c6'],
    [52,'led-strips-r1c9'], [55,'snacks-r1c11'], [57,'led-strips-r2c1'],
    [60,'snacks-r1c12'], [62,'led-strips-r2c2'], [66,'snacks-r1c13'],
    [68,'led-strips-r2c3'], [71,'snacks-r2c1'],
  ],
  '2026-11': [
    [2,'snacks-r2c2'], [5,'posters-r1c7'], [7,'consoles-r1c7'],
    [11,'keyboards-r1c5'], [13,'led-strips-r2c4'], [16,'monitors-r1c5'],
    [19,'smart-r1c5'], [22,'pc-towers-r1c3'], [24,'snacks-r2c3'],
    [27,'posters-r1c8'], [30,'consoles-r2c1'], [32,'keyboards-r1c6'],
    [35,'led-strips-r2c5'], [38,'monitors-r1c6'], [41,'smart-r1c6'],
    [44,'snacks-r2c4'], [46,'posters-r2c1'], [49,'consoles-r2c2'],
    [52,'led-strips-r2c6'], [55,'snacks-r2c5'], [57,'led-strips-r2c7'],
    [60,'snacks-r2c6'], [62,'led-strips-r2c8'], [66,'snacks-r2c7'],
    [68,'led-strips-r2c9'], [71,'snacks-r2c8'],
  ],
};
const PHAMILY_ROOM_DRIPS = {
  '2026-09': [
    [2,'snacks-r1c1'], [4,'posters-r1c1'], [7,'consoles-r1c1'],
    [9,'keyboards-r1c1'], [11,'led-strips-r1c1'], [14,'monitors-r1c1'],
    [16,'smart-r1c1'], [19,'pc-towers-r1c1'], [21,'snacks-r1c2'],
    [23,'posters-r1c2'], [26,'consoles-r1c2'], [27,'keyboards-r1c2'],
    [30,'led-strips-r1c2'], [32,'monitors-r1c2'], [35,'smart-r1c2'],
    [37,'snacks-r1c3'], [40,'posters-r1c3'], [42,'consoles-r1c3'],
    [45,'led-strips-r1c3'], [47,'snacks-r1c4'], [49,'led-strips-r1c4'],
    [52,'snacks-r1c5'], [54,'led-strips-r1c5'], [56,'snacks-r1c6'],
    [59,'led-strips-r1c6'], [61,'snacks-r1c7'],
  ],
  '2026-10': [
    [2,'snacks-r1c8'], [4,'posters-r1c4'], [7,'consoles-r1c4'],
    [9,'keyboards-r1c3'], [11,'led-strips-r1c7'], [14,'monitors-r1c3'],
    [16,'smart-r1c3'], [19,'pc-towers-r1c2'], [21,'snacks-r1c9'],
    [23,'posters-r1c5'], [26,'consoles-r1c5'], [27,'keyboards-r1c4'],
    [30,'led-strips-r1c8'], [32,'monitors-r1c4'], [35,'smart-r1c4'],
    [37,'snacks-r1c10'], [40,'posters-r1c6'], [42,'consoles-r1c6'],
    [45,'led-strips-r1c9'], [47,'snacks-r1c11'], [49,'led-strips-r2c1'],
    [52,'snacks-r1c12'], [54,'led-strips-r2c2'], [56,'snacks-r1c13'],
    [59,'led-strips-r2c3'], [61,'snacks-r2c1'],
  ],
  '2026-11': [
    [2,'snacks-r2c2'], [4,'posters-r1c7'], [7,'consoles-r1c7'],
    [9,'keyboards-r1c5'], [11,'led-strips-r2c4'], [14,'monitors-r1c5'],
    [16,'smart-r1c5'], [19,'pc-towers-r1c3'], [21,'snacks-r2c3'],
    [23,'posters-r1c8'], [26,'consoles-r2c1'], [27,'keyboards-r1c6'],
    [30,'led-strips-r2c5'], [32,'monitors-r1c6'], [35,'smart-r1c6'],
    [37,'snacks-r2c4'], [40,'posters-r2c1'], [42,'consoles-r2c2'],
    [45,'led-strips-r2c6'], [47,'snacks-r2c5'], [49,'led-strips-r2c7'],
    [52,'snacks-r2c6'], [54,'led-strips-r2c8'], [56,'snacks-r2c7'],
    [59,'led-strips-r2c9'], [61,'snacks-r2c8'],
  ],
};
function roomDripFor(drips, mk) {
  const months = Object.keys(drips).sort();
  let pick = months[0];
  for (const m of months) if (m <= String(mk)) pick = m;
  return drips[pick];
}

function defineFollowerRewards(mk) {
  const r = [];
  const giveawayLevels = [
    [1,'common'],[3,'common'],[4,'common'],[6,'common'],[8,'common'],
    [10,'uncommon'],[13,'uncommon'],[15,'uncommon'],[18,'uncommon'],
    [20,'rare'],[25,'rare'],[30,'rare'],[35,'rare'],
    [40,'rare'],[45,'rare'],[50,'rare'],
    [55,'mythic'],[63,'mythic'],[70,'mythic'],
  ];
  const sigils = SIGILS_BY_RARITY;
  for (const [lvl, rarity] of giveawayLevels) {
    r.push({ level:lvl, rarity, type:'giveaway', icon:REWARD_ICONS.giveaway,
      name:`Sigils`, desc:`+${sigils[rarity]} Sigils, spendable on cosmetics` });
  }
  /* These three carried Memory Match card backs and emote packs until the
     game was retired. They pay Sigils at the rarity they already had, so a
     level-55 rare here is worth exactly what every other rare on the pass is
     worth. Neither track's giveawayLevels holds 10, 22 or 55, so no key
     collides. */
  r.push({ level:5, rarity:'common', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.common} Sigils, spendable on cosmetics` });
  r.push({ level:11, rarity:'uncommon', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.uncommon} Sigils, spendable on cosmetics` });
  r.push({ level:28, rarity:'rare', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.rare} Sigils, spendable on cosmetics` });
  r.push({ level:33, rarity:'rare', type:'bingo', icon:REWARD_ICONS.bingo,
    name:'Bonus Bingo Card', desc:'An extra bingo card for Commander Bingo' });
  r.push({ level:43, rarity:'rare', type:'skull-skin', icon:REWARD_ICONS.cosmetic,
    cosmeticId:'blood',
    name:'Skull Skin', desc:'The Blood Skull theme for Skull Clicker' });
  r.push({ level:48, rarity:'rare', type:'dice', icon:REWARD_ICONS.dice,
    cosmeticId:'bone',
    name:'Bone Dice', desc:'Cosmetic bone-themed dice for Mana Clash' });
  /* MY ROOM — one tenth of each set per month, from the month-keyed drip
     maps above (see roomDripFor). A piece is granted as a `room-piece`
     item naming one piece id; the room validator accepts either grain. */
  const ROOM_SETS = { snacks:'Snacks', posters:'Posters', consoles:'Consoles',
    keyboards:'Keyboards', 'led-strips':'LED Strips', monitors:'Monitors',
    smart:'Smart Devices', 'pc-towers':'PC Towers' };
  const ROOM_DRIP = roomDripFor(FOLLOWER_ROOM_DRIPS, mk);
  for (const [lvl, pieceId] of ROOM_DRIP) {
    const label = ROOM_SETS[pieceId.replace(/-r\d+c\d+$/, '')];
    r.push({ level:lvl, rarity: lvl < 25 ? 'common' : lvl < 50 ? 'uncommon' : 'rare',
      type:'room-piece', icon:REWARD_ICONS.room, cosmeticId:pieceId,
      name:`Room: ${label}`, desc:`A ${label} piece for My Room` });
  }
  const theme = FOLLOWER_THEMES[mk];
  if (theme) {
    for (const rw of r) {
      const o = theme[`${rw.level}_${rw.type}_${rw.rarity}`];
      if (!o) continue;
      if (o.cosmeticId !== undefined) rw.cosmeticId = o.cosmeticId;
      if (o.name) rw.name = o.name;
      if (o.desc) rw.desc = o.desc;
      if (o.meta) rw.meta = { ...(rw.meta || {}), ...o.meta };
    }
  }
  return r.sort((a,b) => a.level - b.level);
}

function definePhamilyRewards(mk) {
  const r = [];
  const giveawayLevels = [
    [1,'uncommon'],[3,'uncommon'],[4,'uncommon'],[6,'uncommon'],[8,'uncommon'],
    [10,'rare'],[13,'rare'],[15,'rare'],[18,'rare'],
    [20,'rare'],[25,'rare'],[30,'rare'],[35,'mythic'],
    [40,'mythic'],[45,'mythic'],[50,'mythic'],
    [55,'mythic'],[63,'mythic'],[70,'mythic'],
  ];
  const sigils = SIGILS_BY_RARITY;
  for (const [lvl, rarity] of giveawayLevels) {
    r.push({ level:lvl, rarity, type:'giveaway', icon:REWARD_ICONS.giveaway,
      name:`Sigils`, desc:`+${sigils[rarity]} Sigils, spendable on cosmetics` });
  }
  r.push({ level:3, rarity:'common', type:'egg', icon:REWARD_ICONS.egg,
    name:'Common Egg', desc:'A Dino Park egg — hatch a random common dinosaur' });
  r.push({ level:9, rarity:'uncommon', type:'egg', icon:REWARD_ICONS.egg,
    name:'Uncommon Egg', desc:'A Dino Park egg — hatch a random uncommon dinosaur' });
  /* Retired with Memory Match - see the follower track above. */
  r.push({ level:5, rarity:'uncommon', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.uncommon} Sigils, spendable on cosmetics` });
  r.push({ level:11, rarity:'uncommon', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.uncommon} Sigils, spendable on cosmetics` });
  r.push({ level:14, rarity:'uncommon', type:'bingo', icon:REWARD_ICONS.bingo,
    name:'Bonus Bingo Card', desc:'An extra bingo card for Commander Bingo' });
  r.push({ level:18, rarity:'rare', type:'egg', icon:REWARD_ICONS.egg,
    name:'Guaranteed Rare Egg', desc:'A Dino Park egg — guaranteed rare dinosaur' });
  r.push({ level:21, rarity:'rare', type:'wildcard', icon:REWARD_ICONS.wildcard,
    name:'Wildcard Stamp', desc:'A wildcard stamp for Commander Bingo' });
  r.push({ level:24, rarity:'rare', type:'dice', icon:REWARD_ICONS.dice,
    cosmeticId:'phyrexian',
    name:'Phyrexian Dice', desc:'Phyrexian mana symbols for Mana Clash' });
  r.push({ level:28, rarity:'rare', type:'giveaway', icon:REWARD_ICONS.giveaway,
    name:'Sigils', desc:`+${sigils.rare} Sigils, spendable on cosmetics` });
  r.push({ level:33, rarity:'rare', type:'skull-skin', icon:REWARD_ICONS.cosmetic,
    cosmeticId:'void',
    name:'Dark Altar Skin', desc:'The Void Skull theme for Skull Clicker' });
  r.push({ level:43, rarity:'rare', type:'click-effect', icon:REWARD_ICONS.cosmetic,
    cosmeticId:'void',
    name:'Void Click Effect', desc:'The Void Click effect for Skull Clicker' });
  r.push({ level:48, rarity:'rare', type:'dice', icon:REWARD_ICONS.dice,
    cosmeticId:'phantom',
    name:'Phantom Dice Pack', desc:'Cosmetic phantom-themed dice for Mana Clash' });
  r.push({ level:53, rarity:'mythic', type:'egg', icon:REWARD_ICONS.egg,
    name:'Guaranteed Mutant Egg', desc:'A Dino Park egg — guaranteed mutant dinosaur' });
  r.push({ level:58, rarity:'mythic', type:'skull-skin', icon:REWARD_ICONS.cosmetic,
    cosmeticId:'eternal',
    name:'Eternal Darkness Skin', desc:'The Eternal Darkness theme for Skull Clicker' });
  r.push({ level:65, rarity:'mythic', type:'dice', icon:REWARD_ICONS.dice,
    cosmeticId:'fracture',
    name:'Reality Fracture Dice', desc:'Mythic animated dice for Mana Clash' });
  /* MY ROOM — one tenth of each set per month, from the month-keyed drip
     maps above (see roomDripFor). A piece is granted as a `room-piece`
     item naming one piece id; the room validator accepts either grain. */
  const ROOM_SETS = { snacks:'Snacks', posters:'Posters', consoles:'Consoles',
    keyboards:'Keyboards', 'led-strips':'LED Strips', monitors:'Monitors',
    smart:'Smart Devices', 'pc-towers':'PC Towers' };
  const ROOM_DRIP = roomDripFor(PHAMILY_ROOM_DRIPS, mk);
  for (const [lvl, pieceId] of ROOM_DRIP) {
    const label = ROOM_SETS[pieceId.replace(/-r\d+c\d+$/, '')];
    r.push({ level:lvl, rarity: lvl < 25 ? 'common' : lvl < 50 ? 'uncommon' : 'rare',
      type:'room-piece', icon:REWARD_ICONS.room, cosmeticId:pieceId,
      name:`Room: ${label}`, desc:`A ${label} piece for My Room` });
  }
  const theme = PHAMILY_THEMES[mk];
  if (theme) {
    for (const rw of r) {
      const o = theme[`${rw.level}_${rw.type}_${rw.rarity}`];
      if (!o) continue;
      if (o.cosmeticId !== undefined) rw.cosmeticId = o.cosmeticId;
      if (o.name) rw.name = o.name;
      if (o.desc) rw.desc = o.desc;
      if (o.meta) rw.meta = { ...(rw.meta || {}), ...o.meta };
    }
  }
  return r.sort((a,b) => a.level - b.level);
}

function defineMilestones(mk) {
  const ms = [];
  const followerBundles = [
    ['Initiate','Badge + Title'],
    ['Acolyte','Badge + Title'],
    ['Watcher','Badge + Title'],
    ['Guardian','Badge + Title'],
    ['Sentinel','Badge + Title'],
    ['Phantom','Badge + Title'],
    ['Wraith','Badge + Title'],
    ['Revenant','Badge + Title'],
    ['Specter','Badge + Title'],
    ['Eternal','Badge + Title'],
  ];
  const phamilyBundles = [
    ['Initiate','Badge + Title + Common Egg', [
      { type:'egg', rarity:'common', name:'Common Egg' },
    ]],
    ['Acolyte','Badge + Title + Card Back + Common Egg', [
      { type:'cardback', rarity:'uncommon', name:'Card Back' },
      { type:'egg', rarity:'common', name:'Common Egg' },
    ]],
    ['Watcher','Badge + Title + Profile Banner', [
      { type:'banner', rarity:'rare', name:'Profile Banner' },
    ]],
    ['Guardian','Badge + Title + Uncommon Egg + Dice Pack', [
      { type:'egg', rarity:'uncommon', name:'Uncommon Egg' },
      { type:'dice', rarity:'rare', name:'Crimson Dice', cosmeticId:'crimson' },
    ]],
    ['Sentinel','Badge + Title + Name Effect + Rare Giveaway Entries + a second Room', [
      { type:'nameeffect', rarity:'rare', name:'Name Effect' },
      { type:'giveaway', rarity:'rare', name:'Rare Giveaway Entries' },
      { type:'room-slot', rarity:'rare', name:'Second Room', cosmeticId:'2' },
    ]],
    ['Phantom','Badge + Title + Profile Banner + Rare Egg + the Studio Lights room set', [
      { type:'banner', rarity:'rare', name:'Profile Banner' },
      { type:'egg', rarity:'rare', name:'Rare Egg' },
      { type:'room-set', rarity:'rare', name:'Studio Lights Set', cosmeticId:'studio-lights' },
    ]],
    ['Wraith','Badge + Title + Name Effect + Bingo Wildcard Bundle', [
      { type:'nameeffect', rarity:'mythic', name:'Name Effect' },
      { type:'wildcard', rarity:'rare', name:'Bingo Wildcard Bundle' },
    ]],
    ['Revenant','Badge + Title + Profile Banner + Mutant Egg', [
      { type:'banner', rarity:'mythic', name:'Profile Banner' },
      { type:'egg', rarity:'mythic', name:'Guaranteed Mutant Egg' },
    ]],
    ['Specter','Badge + Title + Mythic Giveaway Entries + Dice Pack', [
      { type:'giveaway', rarity:'mythic', name:'Mythic Giveaway Entries' },
      { type:'dice', rarity:'mythic', name:'Obsidian Dice', cosmeticId:'obsidian' },
    ]],
    ['Eternal','Badge + Title + Exclusive Banner + Exclusive Name Effect + Mythic Giveaway Entries + a third Room', [
      { type:'banner', rarity:'mythic', name:'Exclusive Banner' },
      { type:'nameeffect', rarity:'mythic', name:'Exclusive Name Effect' },
      { type:'giveaway', rarity:'mythic', name:'Mythic Giveaway Entries' },
      { type:'room-slot', rarity:'mythic', name:'Third Room', cosmeticId:'3' },
    ]],
  ];
  for (let i = 0; i < 10; i++) {
    ms.push({
      level: MILESTONE_LEVELS[i],
      title: followerBundles[i][0],
      followerDesc: followerBundles[i][1],
      phamilyDesc: phamilyBundles[i][1],
      bonusItems: phamilyBundles[i][2],
    });
  }
  const mt = MILESTONE_THEMES[mk];
  if (mt) {
    for (let i = 0; i < ms.length; i++) {
      ms[i].title = mt.titles[i];
      for (const b of (ms[i].bonusItems || [])) {
        if (b.type === 'banner' || b.type === 'nameeffect') {
          b.meta = { ...(b.meta || {}), theme:mt.theme };
        } else if (b.type === 'dice' && mt.dice[ms[i].level]) {
          b.cosmeticId = mt.dice[ms[i].level].cosmeticId;
          b.name = mt.dice[ms[i].level].name;
        }
      }
    }
  }
  return ms;
}

export { MILESTONE_LEVELS, MILESTONE_ART_IDS };

/* The seasonal cosmetic theme active for a season month ('YYYY-MM'), or null.
   Names the theme in ONE place so the grant path (e.g. the themed
   milestone-badge art) can branch on it without re-deriving a table. A new
   theme month must be added both here and to the three theme maps above. */
/* Exported because the Sigil Shop's vault is DERIVED from this map: once a
   month here has closed, its themed cosmetics go on sale so someone who
   joined later can still get them. A second hand-kept list of past themes
   would drift from this one the first time a theme month was added. */
export const SEASON_THEMES = { '2026-10': 'halloween', '2026-11': 'harvest' };
export function themeKeyFor(mk = monthKey()) {
  return SEASON_THEMES[String(mk)] || null;
}

/** Every month any theme map names — what the drift guard must cover. */
export const THEMED_MONTHS = [...new Set([
  ...Object.keys(SEASON_THEMES), ...Object.keys(FOLLOWER_THEMES),
  ...Object.keys(PHAMILY_THEMES), ...Object.keys(MILESTONE_THEMES),
])].sort();

/** Every month the room drip maps name — the drift guard covers these too. */
export const ROOM_DRIP_MONTHS = [...new Set([
  ...Object.keys(FOLLOWER_ROOM_DRIPS), ...Object.keys(PHAMILY_ROOM_DRIPS),
])].sort();

/* The key the client sends and the server stores, built the same way on both
   sides: level_track_type_rarity. It is the identity of a reward, so the
   server can look up what was really earned instead of being told. */
export function rewardKeyFor(reward, track) {
  return `${reward.level}_${track}_${reward.type}_${reward.rarity}`;
}

/* ── ONE MONTH'S TABLES, MEMOISED ─────────────────────────────────────
   Built on first use for a month and kept. Bounded so a stray month string
   cannot grow the cache without limit; a rebuild is cheap and deterministic. */
const TABLES = new Map();
const TABLES_MAX = 36;

export function rewardTablesFor(mk = monthKey()) {
  const month = String(mk);
  let t = TABLES.get(month);
  if (t) return t;
  const follower = defineFollowerRewards(month);
  const phamily = definePhamilyRewards(month);
  const milestones = defineMilestones(month);
  const byKey = new Map();
  for (const [track, list] of [['follower', follower], ['phamily', phamily]]) {
    for (const reward of list) byKey.set(rewardKeyFor(reward, track), { ...reward, track });
  }
  t = { month, follower, phamily, milestones, byKey };
  if (TABLES.size >= TABLES_MAX) TABLES.clear();
  TABLES.set(month, t);
  return t;
}

/* ── THE CURRENT MONTH'S TABLES, AS LIVE ARRAYS ───────────────────────
   FOLLOWER_REWARDS / PHAMILY_REWARDS / MILESTONES are still imported by the
   scripts and tests. They used to be snapshots taken at import, which is the
   stale-month bug in miniature, so each is now a read-only view that resolves
   to the current month's table on every access. Anything that needs a
   SPECIFIC month calls rewardTablesFor(mk) instead. */
function currentMonthView(pick) {
  const live = () => pick(rewardTablesFor(monthKey()));
  const refuse = () => false;
  return new Proxy([], {
    /* Methods are NOT bound to the real table: they run with the view as
       `this`, so map/filter/find read through it while push/splice hit the
       refusing traps below instead of editing the memoised month. */
    get: (_t, prop, receiver) => Reflect.get(live(), prop, receiver),
    has: (_t, prop) => Reflect.has(live(), prop),
    ownKeys: () => Reflect.ownKeys(live()),
    getOwnPropertyDescriptor: (_t, prop) => Reflect.getOwnPropertyDescriptor(live(), prop),
    set: refuse,
    defineProperty: refuse,
    deleteProperty: refuse,
  });
}
export const FOLLOWER_REWARDS = currentMonthView(t => t.follower);
export const PHAMILY_REWARDS = currentMonthView(t => t.phamily);
export const MILESTONES = currentMonthView(t => t.milestones);

/**
 * Look up a reward by its key, in the table of the month it was earned in.
 *
 * Returns null for anything not on the track — which is the point. A key the
 * table does not contain cannot be granted, however well-formed it looks.
 *
 * `mk` is the month whose watch time earned the reward: the current month for
 * an ordinary claim, the PREVIOUS month for a grace-period claim. Keys are
 * identical across months; what they pay is not.
 */
export function findReward(key, mk = monthKey()) {
  return rewardTablesFor(mk).byKey.get(String(key)) || null;
}

export function findMilestone(level, mk = monthKey()) {
  const n = Math.floor(Number(level));
  return rewardTablesFor(mk).milestones.find(m => m.level === n) || null;
}

/* ── ITEM IDS FOR COSMETICS THE GAME KNOWS BY NAME ────────────────────
   Memory Match resolves a card back or emote pack by its NAME (see
   getCosmeticId in games/memory-match/index.html), and these used to be
   granted with the reward KEY as their id. The key is identical every month,
   so October's Cobweb Card Back carried the same id as September's Basic
   Card Back and grantItem deduped it into nothing. The id is now the item
   type plus a slug of the name: distinct cosmetics differ, and the same
   cosmetic repeated in a later month dedupes. */
export const NAME_KEYED_ITEM_TYPES = ['cardback', 'emote-pack'];

export function nameKeyedItemId(type, name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${type}-${slug || 'unnamed'}`;
}

/**
 * Which track a viewer is on. Subscribers get the phamily track; everyone
 * else the follower one.
 *
 * Derived from subTier rather than role, for the same reason everything else
 * here is: role is a display ladder on which moderator outranks every sub
 * tier, so a subscribing moderator derives to 0 and silently drops to the
 * lesser track.
 */
export function trackFor(subTier) {
  return (Number(subTier) || 0) > 0 ? 'phamily' : 'follower';
}

/** Rewards on `track` at or below `level`, in level order, for month `mk`. */
export function earnedRewards(track, level, mk = monthKey()) {
  const t = rewardTablesFor(mk);
  const list = track === 'phamily' ? t.phamily : t.follower;
  const lvl = Math.floor(Number(level) || 0);
  return list.filter(r => r.level <= lvl);
}

/** Milestones at or below `level`, for month `mk`. */
export function earnedMilestones(level, mk = monthKey()) {
  const lvl = Math.floor(Number(level) || 0);
  return rewardTablesFor(mk).milestones.filter(m => m.level <= lvl);
}
