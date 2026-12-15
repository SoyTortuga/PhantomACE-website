/* ══════════════════════════════════════════════
   THE DRUMS PAGE

   EVERYTHING YOU EDIT IS IN THE FOUR BLOCKS AT THE TOP. They are plain data
   — lists and strings, no code. Add a clip by adding a line to CLIPS, swap a
   cymbal by editing GEAR, rewrite the bio by editing BIO. Nothing below
   "RENDERING" needs touching to change what the page says.

   A SECTION WITH NO CONTENT HIDES ITSELF rather than rendering an empty grid
   or a heading over nothing: an empty CLIPS list shows one "nothing here yet"
   card, and an empty BOOKING hides the booking section outright. So this page
   is presentable the moment it ships, and gets better as content lands,
   without ever looking broken in between.
   ══════════════════════════════════════════════ */

(function () {
  'use strict';

  /* ── 1. CLIPS ────────────────────────────────────────────────────────
     Each entry needs `kind` ('twitch' or 'youtube'), the `id`, and a title.

       Twitch clip  → the slug at the end of the clip URL:
                      clips.twitch.tv/SomeCleverSlugHere
                      { kind: 'twitch', id: 'SomeCleverSlugHere', title: '...' }

       Twitch video → the number from twitch.tv/videos/1234567890
                      { kind: 'twitch-video', id: '1234567890', title: '...' }

       YouTube      → the id from youtube.com/watch?v=dQw4w9WgXcQ
                      { kind: 'youtube', id: 'dQw4w9WgXcQ', title: '...' }

     `note` is optional and prints under the title.
     Order is the order they appear. Put the best one first. */
  var CLIPS = [
    // { kind: 'youtube', id: 'REPLACE_ME', title: 'Name of the song', note: 'One line about it' },
  ];

  /* ── 2. GEAR ─────────────────────────────────────────────────────────
     Grouped so the list reads like a kit rather than a shopping receipt.
     Delete a group you do not want; add one the same way. */
  var GEAR = [
    // { group: 'Shells',   items: ['Kick —', 'Snare —', 'Rack toms —', 'Floor —'] },
    // { group: 'Cymbals',  items: ['Hats —', 'Ride —', 'Crashes —'] },
    // { group: 'Hardware', items: ['Pedal —', 'Throne —', 'Stands —'] },
    // { group: 'Capture',  items: ['Mics —', 'Interface —', 'Monitoring —'] },
  ];

  /* ── 3. BIO ──────────────────────────────────────────────────────────
     Each string is its own paragraph. Write it in your own voice — this is
     the one block on the page that should not sound like a website. */
  var BIO = [
    // 'Started on a practice pad in ...',
    // 'These days the kit lives in the same room as the stream, which is why ...',
  ];

  /* ── 4. BOOKING ──────────────────────────────────────────────────────
     Leave `email` empty and the whole booking section stays hidden, so no
     half-finished "get in touch" box goes live. `blurb` lines are optional
     paragraphs; `does` is the list of what you are actually up for. */
  var BOOKING = {
    email: '',
    blurb: [
      // 'Session work, remote tracking, and the occasional in-person fill-in.',
    ],
    does: [
      // 'Remote session tracking — stems delivered',
      // 'Live fill-in, local',
      // 'Lesson / one-off coaching',
    ],
  };

  /* ══════════════════════════════════════════════
     RENDERING — below here is machinery, not content.
     ══════════════════════════════════════════════ */

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* Twitch refuses to frame unless the embedding host is named in `parent`,
     and the host differs between the rig, a dev box and a preview. Read it
     off the page rather than hardcoding phantomace.tv, or every embed breaks
     the moment it is opened anywhere else. */
  function embedSrc(clip) {
    var parent = encodeURIComponent(location.hostname || 'localhost');
    if (clip.kind === 'twitch') {
      return 'https://clips.twitch.tv/embed?clip=' + encodeURIComponent(clip.id) +
        '&parent=' + parent + '&autoplay=false';
    }
    if (clip.kind === 'twitch-video') {
      return 'https://player.twitch.tv/?video=' + encodeURIComponent(clip.id) +
        '&parent=' + parent + '&autoplay=false';
    }
    if (clip.kind === 'youtube') {
      return 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(clip.id);
    }
    return '';
  }

  function renderClips() {
    var grid = $('drumClips');
    var lead = $('drumClipsLead');
    if (!grid) return;

    var usable = CLIPS.filter(function (c) { return c && c.id && embedSrc(c); });

    if (!usable.length) {
      if (lead) lead.textContent = 'Clips are going up here as they get cut.';
      grid.innerHTML = '<div class="card drum-empty">' +
        '<p>Nothing posted yet. The solos happen live on ' +
        '<a href="https://twitch.tv/phantomace" rel="noopener">Twitch</a> in the meantime.</p>' +
        '</div>';
      return;
    }

    if (lead) {
      lead.textContent = usable.length === 1
        ? 'One to start with.'
        : usable.length + ' of them, best first.';
    }

    /* Built as one string and assigned once: a grid of iframes appended one
       at a time would lay out and load on every append. */
    grid.innerHTML = usable.map(function (c) {
      return '<figure class="drum-clip">' +
        '<div class="drum-clip-frame">' +
          '<iframe src="' + esc(embedSrc(c)) + '" title="' + esc(c.title || 'Clip') + '" ' +
            'loading="lazy" allowfullscreen ' +
            'sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"></iframe>' +
        '</div>' +
        '<figcaption class="drum-clip-cap">' +
          '<span class="drum-clip-title">' + esc(c.title || 'Untitled') + '</span>' +
          (c.note ? '<span class="drum-clip-note">' + esc(c.note) + '</span>' : '') +
        '</figcaption>' +
      '</figure>';
    }).join('');
  }

  function renderGear() {
    var host = $('drumGear');
    if (!host) return;

    var usable = GEAR.filter(function (g) { return g && g.group && (g.items || []).length; });
    if (!usable.length) {
      host.innerHTML = '<div class="card drum-empty"><p>The kit rundown is being written up.</p></div>';
      return;
    }

    host.innerHTML = usable.map(function (g) {
      return '<div class="card drum-gear-group">' +
        '<h3 class="drum-h3">' + esc(g.group) + '</h3>' +
        '<ul class="drum-gear-list">' +
          g.items.map(function (i) { return '<li>' + esc(i) + '</li>'; }).join('') +
        '</ul>' +
      '</div>';
    }).join('');
  }

  function renderBio() {
    var host = $('drumBio');
    if (!host) return;
    var paras = BIO.filter(function (p) { return p && String(p).trim(); });
    if (!paras.length) {
      host.innerHTML = '<p class="drum-placeholder">The bio is still being written.</p>';
      return;
    }
    host.innerHTML = paras.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('');
  }

  function renderBooking() {
    var host = $('drumBooking');
    if (!host) return;

    /* No address means no booking section at all, rather than a contact box
       with nothing to contact. */
    if (!BOOKING.email) {
      var section = host.closest('.drum-section');
      if (section) section.hidden = true;
      return;
    }

    var html = (BOOKING.blurb || [])
      .filter(function (p) { return p && String(p).trim(); })
      .map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('');

    var does = (BOOKING.does || []).filter(function (d) { return d && String(d).trim(); });
    if (does.length) {
      html += '<ul class="drum-does">' +
        does.map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') + '</ul>';
    }

    /* mailto rather than a form: a form needs somewhere to post to, and an
       address people can see is one fewer thing that can quietly stop working. */
    html += '<a class="btn-primary drum-cta" href="mailto:' + esc(BOOKING.email) + '">' +
      'Email about a booking</a>';

    host.innerHTML = html;
  }

  function init() {
    renderClips();
    renderGear();
    renderBio();
    renderBooking();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
