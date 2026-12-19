#!/usr/bin/env node
/* ══════════════════════════════════════════════
   DRUMS — the musician page

     node server/scripts/test-drums.js

   THE PAGE IS A SHELL WAITING FOR CONTENT, which is exactly the state that
   usually ships broken. The content lives in four plain-data blocks at the
   top of js/pages/drums.js and every one of them is currently EMPTY, so the
   page that goes live is the empty one. What is pinned here:

     1. EMPTY RENDERS AS A SENTENCE, NOT A HOLE. Each section either has
        content or says so. No heading over a blank strip, and crucially no
        booking box inviting people to contact an address that is not set —
        that section hides itself outright until BOOKING.email is filled in.

     2. THE CONTENT STAYS DATA. The four blocks have to remain editable by
        someone who is not reading the rendering code underneath them. If a
        clip or a gear line ever has to be written as HTML, the page has
        stopped being maintainable by its owner.

     3. A TWITCH EMBED MUST NOT HARDCODE THE HOST. Twitch refuses to frame
        unless `parent` names the embedding host, and the host differs
        between the rig, a dev box and a preview. Hardcoding phantomace.tv
        breaks every embed the moment the page is opened anywhere else —
        including while it is being worked on.

     4. THE DESIGN RULES. No box-shadow, no blur, no coloured side rails,
        no hardcoded hex except #fff on a red fill. Same guards every other
        page carries, because a new page is where they slip.
   ══════════════════════════════════════════════ */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
const failures = [];
function check(label, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { passed++; return; }
  failures.push(`${label}\n      expected ${e}\n      got      ${a}`);
}
const ok = (label, cond) => check(label, !!cond, true);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const rd = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');

const html = rd('drums.html');
const js = rd('js/pages/drums.js');
const css = rd('css/pages/drums.css');

/* The design guards below scan for the things that must not appear. The
   stylesheet's own header comment NAMES those things ("No box-shadow, no
   blur..."), so scanning the raw text flags the documentation as a
   violation. Strip comments first and match only real declarations. */
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '');

/* ── 1. The shell is wired up ──────────────────────────────────────── */
{
  for (const id of ['galleryGrid', 'drumGear', 'aboutBioBody', 'drumBooking']) {
    ok(`#${id} exists for the renderer to fill`, html.includes(`id="${id}"`));
  }
  ok('the page stylesheet is loaded', html.includes('/css/pages/drums.css'));
  ok('the page script is loaded', html.includes('/js/pages/drums.js'));

  /* The bio and the gallery are not this page's own code. Both arrive from
     the pages that were folded into it, and both need their script AND
     their stylesheet or the section renders unstyled or not at all. */
  ok('the bio editor is loaded', html.includes('/js/pages/about.js'));
  ok('and its stylesheet', html.includes('/css/pages/about.css'));
  ok('the gallery is loaded', html.includes('/js/pages/media.js'));
  ok('and its stylesheet', html.includes('/css/pages/media.css'));
  ok('the gallery has its upload modal', html.includes('id="uploadModal"'));
  ok('and its filter bar', html.includes('class="filter-bar"'));
  ok('the no-flash theme script is in <head>', /pham-theme[\s\S]{0,80}data-theme/.test(html));
  ok('it uses the shared page-hero, not a bespoke one', html.includes('class="page-hero"'));
  ok('and goes straight to the title with no eyebrow kicker',
    !/eyebrow|kicker/i.test(html));
}

/* ── 2. Every section has an empty state ───────────────────────────── */
{
  /* Every section brings its own now. The gallery renders its own empty
     state, and the bio and the kit fall back to the markup — /api/about
     omits a field nobody has set and about.js only overwrites what it is
     given, so the HTML is what shows until then. */
  ok('the bio has prose in the markup to fall back to',
    /id="aboutBioBody"[\s\S]{0,400}<p>[^<]{40,}/.test(html));
  ok('and the kit has its sentence in the markup',
    /id="drumGear"[\s\S]{0,300}kit rundown is being written/.test(html));

  /* The important one: no address means no section, rather than a contact
     box with nothing behind it. */
  ok('booking hides its whole section when there is no address',
    /if \(!BOOKING\.email\)[\s\S]{0,200}section\.hidden = true/.test(js));
  ok('and the stylesheet really hides a hidden section',
    /\.drum-section\[hidden\][\s\S]{0,40}display:\s*none/.test(css));
}

/* ── 3. The content blocks are still plain data ────────────────────── */
{
  for (const name of ['BOOKING']) {
    ok(`${name} is declared at the top as data`, new RegExp(`var ${name} = `).test(js));
  }
  ok('the editable blocks come before the rendering machinery',
    js.indexOf('var BOOKING') < js.indexOf('RENDERING \u2014 below here is machinery'));
  ok('and the file says so in as many words', /EVERYTHING YOU EDIT/.test(js));

  /* Booking text is escaped on the way in, so a stray ampersand cannot
     break the page or inject markup. */
  ok('booking lines are escaped', /esc\(/.test(js));

  /* The three blocks that left. Editing any of them was a code edit and a
     deploy, which put all three out of reach of the people who actually
     have the clips, the words and the kit. Re-adding one as a constant
     here would quietly take that back. */
  ok('CLIPS is gone — the gallery owns the clips now', !/var CLIPS = /.test(js));
  ok('BIO is gone — /api/about owns the bio now', !/var BIO = /.test(js));
  ok('GEAR is gone — /api/about owns the kit now', !/var GEAR = /.test(js));
  ok('and the page really reads them from the API',
    /id="aboutBioBody"/.test(html) && /id="drumGear"/.test(html) &&
    html.includes('/js/pages/about.js'));

  /* The kit is a list of GROUPS, so it cannot round-trip through the
     paragraph renderer the bio uses. Its own handler must exist on both
     sides, or editing it once flattens the kit into prose. */
  const aboutJs = rd('js/pages/about.js');
  ok('about.js renders the kit as groups', /drumGear:\s*\{[\s\S]{0,1200}toDom/.test(aboutJs));
  ok('and reads it back the same way', /drumGear:\s*\{[\s\S]{0,1600}fromDom/.test(aboutJs));
  ok('and builds it with textContent, never innerHTML',
    !/drumGear[\s\S]{0,1600}innerHTML/.test(aboutJs));

  /* A field the server does not know about is rejected, so the client
     handler alone is not enough. */
  const aboutApi = rd('functions/api/about.js');
  ok('the server accepts drumGear', /drumGear:\s*\{\s*max:/.test(aboutApi));
}

/* ── 4. Embeds ──────────────────────────────────────────────────
   The clip embeds moved out with the CLIPS block: the gallery frames
   third-party video now, and test-media-clips.js owns those checks. What
   is still this page's business is that the gallery it adopted is
   actually wired in — asserted above — and that nothing here reintroduces
   an unsandboxed frame of its own. */
{
  ok('this page frames nothing itself', !/<iframe/.test(js));
  ok('and never grants top-navigation', !/allow-top-navigation/.test(js));
  ok('and bakes no parent domain into an embed url',
    !/clips\.twitch\.tv[^\n]*phantomace\.tv/.test(js) &&
    !/player\.twitch\.tv[^\n]*phantomace\.tv/.test(js));
}

/* ── 5. Design identity ────────────────────────────────────────────── */
{
  ok('no box-shadow', !/box-shadow/i.test(cssCode));
  ok('no backdrop-filter or blur', !/backdrop-filter|blur\s*\(/i.test(cssCode));

  /* Left/right borders as a colour rail are the banned AI tell. */
  const rails = cssCode.match(/border-(left|right)\s*:\s*[^;]+;/gi) || [];
  check('no coloured side-border rails', rails, []);

  /* Tokens only, so the page flips with the gothic light theme. #fff is the
     one literal allowed, for text sitting on a red fill. */
  const hexes = (cssCode.match(/#[0-9a-f]{3,8}\b/gi) || [])
    .filter(h => !/^#fff$/i.test(h) && !/^#ffffff$/i.test(h));
  check('no hardcoded hexes beyond #fff', hexes, []);

  /* Rarity colours are the one sanctioned exception elsewhere, and this page
     has no rarity to signal — so none of them belong here. */
  const rarity = (cssCode.match(/#(4488ff|ff6600|cc88ff|ffd700|9146ff)\b/gi) || []);
  check('no rarity hexes repurposed as accents', rarity, []);

  ok('headings use the display font token', /var\(--font-display\)/.test(css));
  ok('body copy uses the ui font token', /var\(--font-ui\)/.test(css));
  ok('surfaces come from tokens', /var\(--gray-(mid|lo)\)/.test(css));
}

/* ── 6. The page says specific things ──────────────────────────────── */
{
  /* The Solo Meter section is NOT a placeholder — it describes something
     already built and running on stream, so it must keep describing it
     accurately. These are the facts the overlay actually implements. */
  ok('the solo meter section names the command', /!solo/.test(html));
  ok('and the per-person cooldown that stops one person filling it',
    /cooldown/i.test(html));
  ok('and the four achievement tiers by name',
    /Snare Line/.test(html) && /Tenor Line/.test(html) &&
    /Bass Line/.test(html) && /Drum Major/.test(html));

  /* Drift guard: those tiers are defined server-side. If the thresholds
     move, the copy here is wrong and nobody will notice. */
  const ach = rd('functions/api/achievements.js');
  const tiers = (ach.match(/solo-(?:bronze|silver|gold|diamond)'[\s\S]{0,260}?p\.solos >= (\d+)/g) || [])
    .map(m => m.match(/p\.solos >= (\d+)/)[1]);
  if (tiers.length === 4) {
    check('the copy quotes the real thresholds', tiers, ['3', '10', '25', '50']);
  } else {
    ok('the four solo tiers are still defined server-side', tiers.length === 4);
  }

  ok('no marketing filler', !/seamlessly|unlock your|next-generation|take it to the next level/i.test(html));

  /* The request queue is built now, so the link must be live rather than
     the dimmed placeholder it shipped as. */
  ok('the request queue link points at the real page', /href="\/drum-requests"/.test(html));
  ok('and is no longer dimmed', !/is-pending/.test(html));
  ok('the page it points at exists',
    fs.existsSync(path.join(REPO, 'drum-requests.html')));

  /* The split that keeps money off this site is stated where people read
     it, not only in a source comment. */
  ok('the tip copy says the money stays on Streamlabs', /Streamlabs/.test(html));
}

/* ── 7. Nav ────────────────────────────────────────────────────────── */
{
  const comp = rd('js/components.js');
  const links = (comp.match(/href="\/drums"/g) || []).length;
  check('Drums is in both the desktop and mobile nav', links, 2);
  ok('the active-page marker is set', comp.includes('data-page="drums"'));
  ok('the page declares the matching body marker', html.includes('data-page="drums"'));
}

if (failures.length) {
  console.log(`\n[drums] ${passed} passed, ${failures.length} FAILED\n`);
  for (const f of failures) console.log('  FAIL: ' + f);
  process.exit(1);
}
console.log(`[drums] ${passed} assertions passed.`);
