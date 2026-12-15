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
  function askMode() {
    if (!state.open) return 'closed';
    if (!state.canRequest) return 'login';
    if (state.counts.pending >= state.counts.max) return 'full';
    if (state.mine.length >= state.counts.perUser) return 'cap:' + state.mine.length;
    return 'form';
  }

  var askShowing = null;

  function renderAsk() {
    var host = $('dqAsk');
    if (!host) return;

    var mode = askMode();
    if (mode === askShowing) return;   /* nothing to change; leave the typing alone */
    askShowing = mode;

    clear(host);

    if (!state.open) {
      host.appendChild(el('h2', 'dq-h2', 'The queue is closed'));
      host.appendChild(el('p', 'dq-muted',
        'Requests open when a drum stream starts. Nothing is lost in the meantime — the list below is what was played last time.'));
      return;
    }

    if (!state.canRequest) {
      host.appendChild(el('h2', 'dq-h2', 'Log in to put a song in'));
      host.appendChild(el('p', 'dq-muted',
        'The queue needs a Twitch account so you can be told when your song is up. Reading it needs nothing.'));
      var login = el('a', 'btn-primary dq-login', 'Log in with Twitch');
      login.href = '/api/auth/twitch';
      host.appendChild(login);
      return;
    }

    var full = state.counts.pending >= state.counts.max;
    var mine = state.mine.length;
    var atOwnCap = mine >= state.counts.perUser;

    host.appendChild(el('h2', 'dq-h2', 'Ask for a song'));

    if (full) {
      host.appendChild(el('p', 'dq-muted', 'The queue is full right now. Try again once a few have been played.'));
      return;
    }
    if (atOwnCap) {
      host.appendChild(el('p', 'dq-muted',
        'You have ' + mine + ' in the queue already — the most anyone can have waiting at once. Cancel one below to swap it out.'));
      return;
    }

    var form = el('form', 'dq-form');

    var songWrap = el('label', 'dq-field');
    songWrap.appendChild(el('span', 'dq-label', 'Song'));
    var song = el('input', 'dq-input');
    song.type = 'text';
    song.id = 'dqSong';
    song.maxLength = 120;
    song.placeholder = 'Song — Artist';
    song.required = true;
    songWrap.appendChild(song);
    form.appendChild(songWrap);

    var noteWrap = el('label', 'dq-field');
    noteWrap.appendChild(el('span', 'dq-label', 'Anything to add (optional)'));
    var note = el('input', 'dq-input');
    note.type = 'text';
    note.id = 'dqNote';
    note.maxLength = 160;
    note.placeholder = 'A bit you want to hear, who it is for, …';
    noteWrap.appendChild(note);
    form.appendChild(noteWrap);

    var submit = el('button', 'btn-primary dq-submit', 'Put it in the queue');
    submit.type = 'submit';
    form.appendChild(submit);

    var msg = el('p', 'dq-msg');
    msg.id = 'dqMsg';
    form.appendChild(msg);

    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      if (busy) return;
      var value = song.value.trim();
      if (value.length < 2) { msg.textContent = 'Give the song a name.'; return; }

      busy = true;
      submit.disabled = true;
      msg.textContent = 'Sending…';

      var res = await api({ action: 'request', song: value, note: note.value.trim() });
      busy = false;
      submit.disabled = false;

      if (!res.ok) { msg.textContent = res.data.error || 'That did not go through.'; return; }
      await refresh();
    });

    host.appendChild(form);
    host.appendChild(el('p', 'dq-muted dq-fine',
      'Up to ' + state.counts.perUser + ' at a time. Tipping on Streamlabs moves a request up the list — say which song in the tip message.'));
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
    var node = el('div', 'dq-row' + (r.tipped ? ' is-tipped' : ''));

    node.appendChild(el('span', 'dq-pos', String(r.position)));

    var mid = el('div', 'dq-row-main');
    mid.appendChild(el('span', 'dq-song', r.song));
    var meta = el('span', 'dq-meta', r.by);
    if (r.tipped) {
      meta.appendChild(document.createTextNode(' · '));
      meta.appendChild(el('span', 'dq-tip-flag', 'tipped'));
    }
    mid.appendChild(meta);
    if (r.note) mid.appendChild(el('span', 'dq-note', r.note));
    node.appendChild(mid);

    var acts = el('div', 'dq-row-acts');

    if (state.mine.indexOf(r.id) >= 0) {
      var cancel = el('button', 'dq-mini', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', function () { act({ action: 'cancel', id: r.id }); });
      acts.appendChild(cancel);
    }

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

  function tipRow(t) {
    var node = el('div', 'dq-tip-row');

    var head = el('div', 'dq-tip-head');
    var amount = (t.currency ? t.currency + ' ' : '') + t.amount;
    head.appendChild(el('span', 'dq-tip-amount', amount));
    head.appendChild(el('span', 'dq-tip-from', t.name || 'Anonymous'));
    node.appendChild(head);

    if (t.message) node.appendChild(el('p', 'dq-tip-msg', t.message));

    /* Pick the song it was for. A select rather than free text: the point
       is to attach it to a request that exists, not to type one in. */
    var row = el('div', 'dq-tip-acts');
    var pick = el('select', 'dq-tip-pick');
    var blank = el('option', null, 'Which song?');
    blank.value = '';
    pick.appendChild(blank);
    state.requests.forEach(function (r) {
      var o = el('option', null, r.position + '. ' + r.song);
      o.value = r.id;
      pick.appendChild(o);
    });
    row.appendChild(pick);

    var place = el('button', 'dq-mini', 'Place it');
    place.type = 'button';
    place.addEventListener('click', function () {
      if (!pick.value) return;
      act({ action: 'assign-tip', tipId: t.id, id: pick.value });
    });
    row.appendChild(place);

    var drop = el('button', 'dq-mini', 'Not a request');
    drop.type = 'button';
    drop.addEventListener('click', function () { act({ action: 'drop-tip', tipId: t.id }); });
    row.appendChild(drop);

    node.appendChild(row);
    return node;
  }

  function renderTips() {
    var wrap = $('dqTipsWrap');
    var host = $('dqTips');
    var lead = $('dqTipsLead');
    if (!wrap || !host) return;

    var tips = state.tips || [];
    wrap.hidden = !state.canModerate || !tips.length;
    if (wrap.hidden) { clear(host); return; }

    if (lead) {
      lead.textContent = tips.length === 1
        ? 'One tip came in that could not be matched to a request on its own.'
        : tips.length + ' tips came in that could not be matched on their own.';
    }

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

  function wireMod() {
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
        renderTips();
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
