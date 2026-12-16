/* ══════════════════════════════════════════════
   DRUM REQUESTS — the queue page

   POLLING. This page is open on a second monitor for a whole drum stream, so
   the poll has to be cheap and it has to STOP when nobody is looking. A tab
   left in the background for four hours at a two-second poll is 7,200
   pointless requests; backing off when hidden is the difference between a
   page that idles and one that hammers the rig all stream. The same
   document.hidden / visibilitychange guard every polling page here uses.

   RENDERING. Rows are rebuilt by replacing children, never appended to — an
   appending list on a page that stays open all stream is the unbounded-growth
   bug in a different costume. Everything a viewer typed goes in as text, not
   markup: a song title is free text from the internet.
   ══════════════════════════════════════════════ */

(function () {
  'use strict';

  var LIVE_MS = 4000;     /* visible and the queue is open */
  var IDLE_MS = 20000;    /* visible but nothing is happening */
  var HIDDEN_MS = 60000;  /* tab in the background — still fresh on return */

  var state = null;
  var timer = null;
  var busy = false;

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;  /* text, never innerHTML */
    return n;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  async function api(body) {
    var r = await fetch('/api/drum-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    var data = {};
    try { data = await r.json(); } catch (e) { /* a non-JSON error still has a status */ }
    return { ok: r.ok, status: r.status, data: data };
  }

  /* ── The ask box ─────────────────────────────────────────────────── */

  /* WHAT THE ASK BOX IS SHOWING, as a short string. The poll fires every few
     seconds and rebuilding the form on each tick would DESTROY whatever the
     viewer is part-way through typing, along with their cursor position — the
     page would be unusable for the one thing it exists for. So the box is
     only rebuilt when the thing it is showing actually changes. */
  /* ── How to request ───────────────────────────────────
     THERE IS NO FORM HERE, deliberately. A request is paid for, and the
     payment form belongs to Streamlabs — so this panel's whole job is to
     say what to write in the tip message and what it costs. A second form
     on this page would only be a way to get the two out of step. */

  function money(n) {
    var cur = state.currency === 'USD' ? '$' : '';
    return cur ? cur + n : state.currency + ' ' + n;
  }

  var askShowing = null;

  function renderAsk() {
    var host = $('dqAsk');
    if (!host) return;

    var p = state.prices || {};
    /* Re-rendered only when something it shows actually changed. Nothing
       here is typed into, but the panel is rebuilt on every poll
       otherwise, and rebuilding a block of text four times a minute is
       work for nothing. */
    var sig = [state.open, p.listed, p.custom, state.currency,
      (state.catalogue || []).length].join('|');
    if (sig === askShowing) return;
    askShowing = sig;

    clear(host);

    if (!state.open) {
      host.appendChild(el('p', 'dq-closed',
        'Requests are closed right now. Nothing is being taken from tips until they open again.'));
      return;
    }

    host.appendChild(el('h2', 'dq-h2', 'How to request a song'));

    var steps = el('ol', 'dq-steps');
    steps.appendChild(el('li', null,
      'Tip on Streamlabs, and put the song in the tip message — ' +
      'just the title, or the title and the band.'));
    steps.appendChild(el('li', null,
      money(p.listed) + ' for a song on the list below, which PhantomACE can already play. ' +
      money(p.custom) + ' for anything else, because it has to be learned first.'));
    steps.appendChild(el('li', null,
      'It shows up here within a few seconds, under the name you tipped with.'));
    host.appendChild(steps);

    var tipLink = el('a', 'btn-primary dq-tip-link', 'Tip and request');
    tipLink.href = 'https://streamlabs.com/phantomace/tip';
    tipLink.target = '_blank';
    tipLink.rel = 'noopener';
    host.appendChild(tipLink);

    host.appendChild(el('p', 'dq-muted dq-fine',
      'Tips are read from Streamlabs; nothing is paid to this site. A tip with no song in ' +
      'the message, in another currency, or below the price is held for PhantomACE to sort ' +
      'out by hand rather than queued — so write the song, and nothing is lost either way.'));
  }

  /* ── The cheaper list ────────────────────────────────── */

  var listedShowing = null;

  function renderListed() {
    var wrap = $('dqListedWrap');
    var host = $('dqListed');
    if (!wrap || !host) return;

    var songs = state.catalogue || [];
    wrap.hidden = !songs.length;
    if (wrap.hidden) { clear(host); listedShowing = null; return; }

    var sig = songs.map(function (x) { return x.id + ':' + (x.url ? 1 : 0); }).join(',') + '|' + (state.prices || {}).listed;
    if (sig === listedShowing) return;
    listedShowing = sig;

    var title = $('dqListedTitle');
    if (title) title.textContent = money((state.prices || {}).listed) + ' songs';
    var lead = $('dqListedLead');
    if (lead) {
      lead.textContent = 'Already in PhantomACE\u2019s hands — name one of these in your tip and it is ' +
        money((state.prices || {}).listed) + ' instead of ' + money((state.prices || {}).custom) + '.';
    }

    clear(host);
    songs.forEach(function (x) {
      var li = el('li', 'dq-listed-song');
      if (x.url) {
        /* rel=noopener because target=_blank without it hands the opened
           page a handle back to this one. */
        var a = el('a', 'dq-listed-link', x.song);
        a.href = x.url;
        a.target = '_blank';
        a.rel = 'noopener';
        li.appendChild(a);
      } else {
        li.textContent = x.song;
      }
      host.appendChild(li);
    });
  }

  /* ── Now playing ─────────────────────────────────────────────────── */

  function renderNow() {
    var host = $('dqNow');
    if (!host) return;

    if (!state.nowPlaying) { host.hidden = true; clear(host); return; }

    clear(host);
    host.hidden = false;
    host.appendChild(el('span', 'dq-now-label', 'Playing now'));
    host.appendChild(el('span', 'dq-now-song', state.nowPlaying.song));
    host.appendChild(el('span', 'dq-now-by', 'asked by ' + state.nowPlaying.by));
    if (state.nowPlaying.note) host.appendChild(el('p', 'dq-now-note', state.nowPlaying.note));
  }

  /* ── The queue ───────────────────────────────────────────────────── */

  function row(r) {
    /* is-free, not is-tipped: a paid request is the normal case now, so the
       row worth marking is one added by hand with nothing behind it. */
    var node = el('div', 'dq-row' + (r.tipped ? '' : ' is-free'));

    node.appendChild(el('span', 'dq-pos', String(r.position)));

    var mid = el('div', 'dq-row-main');
    mid.appendChild(el('span', 'dq-song', r.song));
    var meta = el('span', 'dq-meta', r.by);
    /* No 'tipped' chip: it would be on every row. The chip is kept for the
       opposite case, which a moderator needs to see. */
    if (!r.tipped) {
      meta.appendChild(document.createTextNode(' · '));
      meta.appendChild(el('span', 'dq-free-flag', 'no tip'));
    }
    mid.appendChild(meta);
    if (r.note) mid.appendChild(el('span', 'dq-note', r.note));
    node.appendChild(mid);

    var acts = el('div', 'dq-row-acts');

    /* NO CANCEL BUTTON. A request was paid for, so taking it back is a
       refund conversation on Streamlabs, not a click here — and a viewer
       who cancelled would be throwing their own money away. Their own
       request is marked instead, so they can see it in the list. */
    if (state.mine.indexOf(r.id) >= 0) node.classList.add('is-mine');

    if (state.canModerate) {
      var play = el('button', 'dq-mini', 'Play');
      play.type = 'button';
      play.addEventListener('click', function () { act({ action: 'play', id: r.id }); });
      acts.appendChild(play);

      var tip = el('button', 'dq-mini', r.tipped ? 'Untip' : 'Tipped');
      tip.type = 'button';
      tip.addEventListener('click', function () { act({ action: r.tipped ? 'untip' : 'tip', id: r.id }); });
      acts.appendChild(tip);

      var rm = el('button', 'dq-mini', 'Remove');
      rm.type = 'button';
      rm.addEventListener('click', function () { act({ action: 'remove', id: r.id }); });
      acts.appendChild(rm);
    }

    node.appendChild(acts);
    return node;
  }

  function renderList() {
    var host = $('dqList');
    if (!host) return;
    clear(host);  /* replaced, never appended to */

    if (!state.requests.length) {
      var empty = el('div', 'card dq-empty');
      empty.appendChild(el('p', null, state.open
        ? 'Nothing in the queue. Be the first.'
        : 'Nothing waiting.'));
      host.appendChild(empty);
      return;
    }

    state.requests.forEach(function (r) { host.appendChild(row(r)); });
  }

  function renderHistory() {
    var host = $('dqHistory');
    if (!host) return;
    clear(host);

    if (!state.history.length) {
      var empty = el('div', 'card dq-empty');
      empty.appendChild(el('p', null, 'Nothing played yet.'));
      host.appendChild(empty);
      return;
    }

    state.history.forEach(function (r) {
      var node = el('div', 'dq-hist-row');
      node.appendChild(el('span', 'dq-song', r.song));
      node.appendChild(el('span', 'dq-meta', r.by));
      host.appendChild(node);
    });
  }

  /* ── Tips that could not be placed ───────────────────────────────────
     Shown to moderators only; the server does not send `tips` at all to
     anyone else, so there is nothing here to render for a viewer. */

  /* Why a tip could not be turned into a request on its own. Said plainly,
     because the moderator is deciding what to do about somebody's money. */
  function tipReason(t) {
    if (t.reason === 'no-song') return 'No song in the message.';
    if (t.reason === 'currency') return 'Tipped in ' + (t.currency || '?') + ', which cannot be priced against ' + state.currency + '.';
    if (t.reason === 'duplicate') return 'Already in the queue as \u201c' + (t.duplicateOf || '') + '\u201d.';
    if (t.reason === 'underpaid') {
      return 'Needs ' + money(t.needed) + (t.listed ? ' (on the list)' : ' (not on the list)') + '.';
    }
    if (t.reason === 'queue-full') return 'The queue was full when it arrived.';
    return '';
  }

  function tipRow(t) {
    var node = el('div', 'dq-tip-row');

    var head = el('div', 'dq-tip-head');
    head.appendChild(el('span', 'dq-tip-amount', (t.currency ? t.currency + ' ' : '') + t.amount));
    head.appendChild(el('span', 'dq-tip-from', t.name || 'Anonymous'));
    if (t.reason === 'underpaid') head.appendChild(el('span', 'dq-tip-warn', 'underpaid'));
    node.appendChild(head);

    if (t.message) node.appendChild(el('p', 'dq-tip-msg', t.message));

    var why = tipReason(t);
    if (why) node.appendChild(el('p', 'dq-tip-why', why));

    /* A TEXT FIELD, not a list to pick from. The tip IS the request now, so
       placing it means naming the song it is for — pre-filled with what the
       tipper wrote, which is usually right and sometimes needs a trim. */
    var acts = el('div', 'dq-tip-acts');
    var song = document.createElement('input');
    song.type = 'text';
    song.className = 'dq-input dq-tip-song';
    song.maxLength = 120;
    song.placeholder = 'Song to queue it as';
    song.value = t.message || '';
    song.autocomplete = 'off';
    acts.appendChild(song);

    var place = el('button', 'dq-mini', t.reason === 'underpaid' ? 'Place anyway' : 'Place it');
    place.type = 'button';
    place.addEventListener('click', function () {
      var value = song.value.trim();
      if (value.length < 2) { song.focus(); return; }
      act({ action: 'assign-tip', tipId: t.id, song: value });
    });
    acts.appendChild(place);

    var drop = el('button', 'dq-mini', 'Not a request');
    drop.type = 'button';
    drop.addEventListener('click', function () { act({ action: 'drop-tip', tipId: t.id }); });
    acts.appendChild(drop);

    node.appendChild(acts);
    return node;
  }

  var tipsShowing = null;

  function renderTips() {
    var wrap = $('dqTipsWrap');
    var host = $('dqTips');
    var lead = $('dqTipsLead');
    if (!wrap || !host) return;

    var tips = state.tips || [];
    wrap.hidden = !state.canModerate || !tips.length;
    if (wrap.hidden) { clear(host); tipsShowing = null; return; }

    if (lead) {
      lead.textContent = tips.length === 1
        ? 'One tip came in that could not be matched to a request on its own.'
        : tips.length + ' tips came in that could not be matched on their own.';
    }

    /* Rebuilt only when the SET of parked tips changes. A moderator
       correcting a title should not have it wiped by the next poll - the
       same reason the ask panel guards itself. */
    var sig = tips.map(function (t) { return t.id; }).join(',');
    if (sig === tipsShowing) return;
    tipsShowing = sig;

    clear(host);
    tips.forEach(function (t) { host.appendChild(tipRow(t)); });
  }

  /* The Streamlabs connection itself: only worth saying anything about when
     it is broken, and only to a moderator who can act on it. */
  function renderStreamlabs() {
    var note = $('dqSlNote');
    if (!note || !state.canModerate) return;
    var sl = state.streamlabs;
    if (!sl) return;

    var warn = note.querySelector('.dq-sl-warn');
    if (warn) warn.remove();

    var dc = state.discord;
    if (dc && dc.configured && dc.error && dc.error !== 'rate-limited') {
      note.appendChild(el('span', 'dq-sl-warn',
        ' Discord posts are failing (' + dc.error + '); requests are queued either way.'));
    }

    var msg = null;
    if (!sl.connected) {
      msg = 'Streamlabs is not connected, so tips are not being read. Connect it at /api/admin/streamlabs.';
    } else if (sl.error === 'auth') {
      msg = 'Streamlabs rejected the stored token. Reconnect it at /api/admin/streamlabs.';
    } else if (sl.error) {
      msg = 'Streamlabs could not be reached just now (' + sl.error + '). Tips will catch up by themselves.';
    }
    if (msg) {
      var w = el('span', 'dq-sl-warn', ' ' + msg);
      note.appendChild(w);
    }
  }

  /* ── Moderator bar ───────────────────────────────────────────────── */

  function renderMod() {
    var wrap = $('dqModWrap');
    if (!wrap) return;
    wrap.hidden = !state.canModerate;
    if (!state.canModerate) return;

    var open = $('dqOpenBtn');
    if (open) open.textContent = state.open ? 'Close the queue' : 'Open the queue';

    var playing = !!state.nowPlaying;
    var d = $('dqDoneBtn'), s = $('dqSkipBtn'), p = $('dqPlayBtn');
    if (d) d.disabled = !playing;
    if (s) s.disabled = !playing;
    if (p) p.disabled = !state.requests.length;
  }

  /* ── Editing the cheaper list ──────────────────────────── */

  var catShowing = null;

  function renderCatalogue() {
    var host = $('dqCatList');
    if (!host || !state.canModerate) return;

    var songs = state.catalogue || [];
    var sig = songs.map(function (x) { return x.id + ':' + (x.url ? 1 : 0); }).join(',');
    if (sig === catShowing) return;
    catShowing = sig;

    var title = $('dqCatTitle');
    if (title) title.textContent = 'The ' + money((state.prices || {}).listed) + ' list';

    clear(host);
    if (!songs.length) {
      host.appendChild(el('p', 'dq-muted',
        'Nothing on the list — every request costs ' + money((state.prices || {}).custom) + ' until you add one.'));
      return;
    }
    songs.forEach(function (x) {
      var r = el('div', 'dq-cat-row');
      r.appendChild(el('span', 'dq-cat-song', x.song));
      /* Which songs still need a link, at a glance — without one the
         Discord post falls back to a search page. */
      r.appendChild(el('span', 'dq-cat-url', x.url ? 'linked' : 'no link'));
      var rm = el('button', 'dq-mini', 'Remove');
      rm.type = 'button';
      rm.addEventListener('click', function () { act({ action: 'catalogue-remove', id: x.id }); });
      r.appendChild(rm);
      host.appendChild(r);
    });
  }

  /* A button that reads a text field, clears it on success, and leaves it
     alone on failure so nothing typed is lost to an error. */
  function wireAdd(btnId, inputId, build, alsoClear) {
    var btn = $(btnId);
    var input = $(inputId);
    if (!btn || !input) return;
    var go = async function () {
      var value = input.value.trim();
      if (value.length < 2) { input.focus(); return; }
      var before = value;
      await act(build(value));
      if (input.value.trim() === before) input.value = '';
      if (alsoClear) { var other = $(alsoClear); if (other) other.value = ''; }
    };
    btn.addEventListener('click', go);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); go(); }
    });
  }

  function wireMod() {
    wireAdd('dqCatAddBtn', 'dqCatSong', function (song) {
      var u = $('dqCatUrl');
      return { action: 'catalogue-add', song: song, url: u ? u.value.trim() : '' };
    }, 'dqCatUrl');
    wireAdd('dqAddBtn', 'dqAddSong', function (song) {
      var by = $('dqAddBy');
      return { action: 'request', song: song, by: by ? by.value.trim() : '', tipped: false };
    }, 'dqAddBy');


    var map = {
      dqPlayBtn:  function () { return { action: 'play' }; },
      dqDoneBtn:  function () { return { action: 'done' }; },
      dqSkipBtn:  function () { return { action: 'skip' }; },
      dqOpenBtn:  function () { return { action: state.open ? 'close' : 'open' }; },
      dqClearBtn: function () { return { action: 'clear' }; },
      dqTipPollBtn: function () { return { action: 'refresh-tips' }; },
    };
    Object.keys(map).forEach(function (id) {
      var btn = $(id);
      if (btn) btn.addEventListener('click', function () { act(map[id]()); });
    });
  }

  async function act(body) {
    if (busy) return;
    busy = true;
    var res = await api(body);
    busy = false;
    if (!res.ok && res.data && res.data.error) {
      var msg = $('dqMsg');
      if (msg) msg.textContent = res.data.error;
    }
    await refresh();
  }

  /* ── Poll ────────────────────────────────────────────────────────── */

  function interval() {
    if (document.hidden) return HIDDEN_MS;
    if (state && (state.open || state.nowPlaying)) return LIVE_MS;
    return IDLE_MS;
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, interval());
  }

  async function refresh() {
    try {
      var r = await fetch('/api/drum-requests', { headers: { Accept: 'application/json' } });
      if (r.ok) {
        state = await r.json();
        renderAsk();
        renderNow();
        renderList();
        renderListed();
        renderTips();
        renderCatalogue();
        renderHistory();
        renderMod();
        renderStreamlabs();
      }
    } catch (e) {
      /* A failed poll is left silent on purpose: the stream's wifi dropping
         for one tick should not replace a queue the viewer is reading with
         an error. The next tick picks it back up. */
    }
    schedule();
  }

  function init() {
    wireMod();
    refresh();
    /* Re-poll the moment the tab comes back, rather than making someone who
       just switched to it wait out the slow hidden interval. */
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh(); else schedule();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
