/* ══════════════════════════════════════════════
   Sigils — /sigils

   The purse: what you have, where it came from, and the codes claimable
   right now. Spending happens at /shop; this page never debits.

   TWO ENDPOINTS, DELIBERATELY. /api/sigils is the private purse and changes
   only when the viewer does something; /api/giveaway-entries is the public
   drop feed and changes every few seconds. Polling one does not mean
   re-reading the other, so only the drops poll.
   ══════════════════════════════════════════════ */

(function () {
  'use strict';

  var els = {};
  var purse = null;
  var dropState = null;
  var pollTimer = null;
  var claiming = false;

  /* Slow enough not to hammer the rig from a tab somebody left open, quick
     enough that a five-minute code is worth showing. */
  var DROP_POLL_MS = 20000;

  function $(id) { return document.getElementById(id); }
  function show(el, on) { if (el) el.hidden = !on; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function num(n) { return Number(n || 0).toLocaleString(); }

  function cacheEls() {
    ['sigBalance', 'sigEarned', 'sigSpent', 'sigActions', 'sigGuestActions',
     'sigClaim', 'sigClaimLogin', 'sigCodeInput', 'sigClaimBtn', 'sigClaimMsg',
     'sigPrize', 'sigDrops', 'sigDropsLead', 'sigHistory', 'sigHistoryLead']
      .forEach(function (id) { els[id] = $(id); });
  }

  /* WHERE A SIGIL CAME FROM, in words.
     Every server-written `source` string must have a case here, or the row
     reads as a bare "Sigils" and the whole point of the list is lost.
     server/scripts/test-giveaway-entry-labels.js lifts this function out of
     the page and asserts it covers every source the server actually writes,
     so adding a payout without adding a label fails the suite. */
  function entrySourceLabel(src) {
      if (src.startsWith('drop:')) return src.slice(5).replace(/^./, function (c) { return c.toUpperCase(); }) + ' drop';
      if (src.startsWith('shop-refund:')) return 'Refund';
      if (src.startsWith('shop:')) return 'Spent in the shop';
      if (src.startsWith('phamily-dupe:')) return 'Duplicate → Sigils';
      if (src.startsWith('phamily:')) return 'Phamily Time';
      if (src.startsWith('bingo:')) return 'Commander Bingo';
      if (src.startsWith('maze:')) return 'Chat maze';
      if (src.startsWith('checkin:')) return 'Stream check-in';
      if (src.startsWith('mtgbbb:')) return 'MTGBBB';
      /* The chat-played layers. Spelled out separately from their site
         counterparts because "where did this come from" is the whole question
         this list answers — and "MTGBBB" would not distinguish winning a
         prize from calling a rare in chat. mtgbbb-guess uses a hyphen, so it
         never matched the colon prefix above and read as a bare fallback. */
      if (src.startsWith('mtgbbb-guess:')) return 'Called the rare';
      if (src === 'bingo-chat') return "Chat's bingo card";
      if (src === 'chat-vote') return 'Chat vote';
      if (src.startsWith('quest:')) return 'Weekly quest';
      if (src === 'chat-scramble') return 'Chat scramble';
      /* THE DAILY CHALLENGES ARE GONE, and these three stay anyway. They
         name Sigils people already earned, and a ledger row that cannot
         name its own source reads as a raw slug in somebody's history.
         Nothing grants them any more; these are here to keep the past
         legible. */
      if (src === 'daily-clear') return 'Daily clear';
      if (src === 'daily-rite') return 'The Daily Rite';
      if (src === 'daily-sss') return 'Soup, Salad, or Sandwich';
      /* The migration stamps the month it converted (`entries-conversion:2026-10`),
         so this must match the PREFIX. Matching the bare string let the largest
         row in a converted viewer's history read as a nameless 'Sigils'. */
      if (src.startsWith('entries-conversion')) return 'Converted giveaway entries';
      return 'Sigils';
  }

  function when(ts) {
    var d = Number(ts) || 0;
    if (!d) return '';
    var mins = Math.floor((Date.now() - d) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return Math.floor(hrs / 24) + 'd ago';
  }

  /* ── The purse ─────────────────────────────── */
  function renderPurse() {
    var p = purse || {};
    show(els.sigGuestActions, !p.loggedIn);
    show(els.sigActions, !!p.loggedIn);
    show(els.sigClaim, !!p.loggedIn);
    show(els.sigClaimLogin, !p.loggedIn);

    if (els.sigBalance) els.sigBalance.textContent = p.loggedIn ? num(p.balance) : '—';
    if (els.sigEarned) els.sigEarned.textContent = p.loggedIn ? num(p.earned) : '—';
    if (els.sigSpent) els.sigSpent.textContent = p.loggedIn ? num(p.spent) : '—';

    var hist = (p.loggedIn && Array.isArray(p.history)) ? p.history : [];
    if (els.sigHistoryLead) {
      els.sigHistoryLead.textContent = !p.loggedIn
        ? 'Log in to see where yours came from.'
        : (hist.length ? 'Your most recent Sigils, newest first.'
                       : "Nothing yet. Grab a code when one drops, or clear today's dailies.");
    }
    if (els.sigHistory) {
      els.sigHistory.innerHTML = hist.map(function (h) {
        var n = Number(h.sigils) || 0;
        var sign = n < 0 ? '−' : '+';
        return '<li class="sig-history-row' + (n < 0 ? ' is-spend' : '') + '">'
          + '<span class="sig-history-what">' + esc(entrySourceLabel(String(h.source || ''))) + '</span>'
          + '<span class="sig-history-when">' + esc(when(h.at)) + '</span>'
          + '<span class="sig-history-n">' + sign + num(Math.abs(n)) + '</span>'
          + '</li>';
      }).join('');
    }
  }

  /* ── Live drops + your prize ───────────────── */
  function renderDrops() {
    var d = dropState || {};
    var drops = Array.isArray(d.drops) ? d.drops : [];

    if (els.sigDropsLead) {
      els.sigDropsLead.textContent = drops.length
        ? 'Claimable now — paste the code into the box.'
        : "Nothing's dropped recently. They show up here the moment they do.";
    }
    if (els.sigDrops) {
      els.sigDrops.innerHTML = drops.map(function (x) {
        var worth = x.entries ? (num(x.entries) + ' Sigils') : esc(x.itemName || 'Item');
        return '<li class="sig-drop">'
          + '<span class="sig-drop-code">' + esc(x.code) + '</span>'
          + '<span class="sig-drop-worth">' + worth + '</span>'
          + '</li>';
      }).join('');
    }

    var prize = d.prize;
    if (prize && prize.code && !prize.claimed) {
      if (els.sigPrize) {
        els.sigPrize.innerHTML = '<p class="sig-prize-title">You won something</p>'
          + '<p class="sig-lead">This code is yours alone &mdash; nobody else can claim it.</p>'
          + '<p class="sig-prize-code">' + esc(prize.code) + '</p>';
      }
      show(els.sigPrize, true);
    } else {
      show(els.sigPrize, false);
    }
  }

  /* ── Claiming ──────────────────────────────── */
  function claim() {
    if (claiming) return;
    var input = els.sigCodeInput;
    var code = input ? String(input.value || '').trim().toUpperCase() : '';
    if (!code) { setMsg('Type the code first.', false); return; }

    claiming = true;
    if (els.sigClaimBtn) { els.sigClaimBtn.disabled = true; els.sigClaimBtn.textContent = 'Claiming…'; }
    setMsg('', false);

    fetch('/api/giveaway-entries', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (out) {
        claiming = false;
        if (els.sigClaimBtn) { els.sigClaimBtn.disabled = false; els.sigClaimBtn.textContent = 'Claim'; }

        if (out.ok && out.d && out.d.success) {
          if (input) input.value = '';
          setMsg('+' + num(out.d.sigils) + ' Sigils.', true);
          /* The server returned the authoritative balance, so take it rather
             than adding locally — another tab may have spent since load. */
          if (purse && typeof out.d.balance === 'number') {
            purse.balance = out.d.balance;
          }
          /* Re-read for the history row and the refreshed earned total. */
          return loadPurse().then(loadDrops);
        }
        setMsg((out.d && out.d.error) || 'That did not work.', false);
      })
      .catch(function () {
        claiming = false;
        if (els.sigClaimBtn) { els.sigClaimBtn.disabled = false; els.sigClaimBtn.textContent = 'Claim'; }
        setMsg('Network error — nothing was claimed.', false);
      });
  }

  function setMsg(text, good) {
    if (!els.sigClaimMsg) return;
    els.sigClaimMsg.textContent = text || '';
    els.sigClaimMsg.className = 'sig-claim-msg' + (text ? (good ? ' is-good' : ' is-bad') : '');
  }

  /* ── Loading ───────────────────────────────── */
  function loadPurse() {
    return fetch('/api/sigils', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (p) { purse = p; renderPurse(); })
      .catch(function () { /* leave the dashes */ });
  }

  function loadDrops() {
    return fetch('/api/giveaway-entries', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (d) { dropState = d; renderDrops(); })
      .catch(function () { /* leave the empty state */ });
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      /* Nothing runs while the tab is hidden — a backgrounded page polling
         the rig every 20s for a feed nobody is looking at is pure load. The
         visibilitychange handler catches it up on return. */
      if (document.hidden) return;
      loadDrops();
    }, DROP_POLL_MS);
  }

  function init() {
    cacheEls();
    if (els.sigClaimBtn) els.sigClaimBtn.addEventListener('click', claim);
    if (els.sigCodeInput) {
      els.sigCodeInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') claim();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) loadDrops();
    });

    loadPurse();
    loadDrops();
    startPolling();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
