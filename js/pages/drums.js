/* ══════════════════════════════════════════════
   THE DRUMS PAGE

   EVERYTHING YOU EDIT IS IN THE FOUR BLOCKS AT THE TOP. They are plain data
   — lists and strings, no code. Nothing below "RENDERING" needs touching to
   change what the page says.

   THE BIO, THE CLIPS AND THE KIT ARE NOT HERE ANY MORE, because none of
   them should need a deploy to change. The bio and the kit are /api/about
   fields, edited in place on the page by the broadcaster
   (js/pages/about.js). The clips are the media gallery, which moderators
   upload to (js/pages/media.js). All three used to be constants in this
   file, which meant the people who actually have the clips, the words and
   the kit could not change any of it.

   What is left here is BOOKING, which is one address and a short list, and
   is the broadcaster's alone to give out.

   A SECTION WITH NO CONTENT HIDES ITSELF rather than rendering a heading over
   nothing: an empty BOOKING hides the booking section outright. So this page
   is presentable the moment it ships, and gets better as content lands,
   without ever looking broken in between. (The gallery brings its own empty
   state, so The playing is covered too.)
   ══════════════════════════════════════════════ */

(function () {
  'use strict';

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
    renderBooking();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
