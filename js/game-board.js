/* ══════════════════════════════════════════════
   IN-GAME LEADERBOARD — one renderer, shared by the standalone games.

   The boards used to live together on /community-leaderboards.html, a page
   away from the game they describe. They sit on each game's own entry
   screen now, which is where "who is winning" is actually interesting and
   where you land before you join anything.

   Skull Clicker is deliberately NOT a caller: it already has a richer Ranks
   tab of its own with a season/all-time toggle, and replacing that with
   this would be a downgrade. Dino Park has no board on purpose — its
   rewards are decisions, not a ranking.

   Usage, from a game's own script:
       GameBoard.mount('#someEl', { game: 'mtgbbb', title: 'Top Scores' });

   WHY IT ONLY LOADS ONCE. These games sit in a modal iframe that stays open
   for a whole stream, so a board that polled would be a timer running behind
   a game nobody is looking at. It fetches when mounted and when refresh() is
   called after a result — never on an interval.
   ══════════════════════════════════════════════ */
(function (global) {
  'use strict';

  function esc(s) {
    var d = document.createElement('div');
    d.textContent = s == null ? '' : String(s);
    return d.innerHTML;
  }

  /* Rarity and cosmetic variants come from other players' stored items and
     end up in class names and image paths, so both are checked against a
     fixed shape rather than trusted. Carried over unchanged from the page
     these boards used to live on — the data is the same data, so dropping
     the guard when the markup moved would have reopened the hole it closes.
     test-inventory-security.js checks this copy too. */
  var RARITIES = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic', 'exclusive'];
  function safeRarity(r) {
    return RARITIES.indexOf(r) !== -1 ? r : 'common';
  }
  function safeVariant(v) {
    return (typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v)) ? v : null;
  }

  var RARITY_ICON = { mythic: '♦', rare: '◆', uncommon: '▲', common: '●' };

  /* Scores arrive as a number, or as a string for big-number boards
     (Skull Clicker). Keep a string verbatim rather than running it through
     toLocaleString, which would turn "1.79e308" into nonsense. */
  function fmtScore(v) {
    if (typeof v === 'string') return v;
    if (typeof v !== 'number' || !isFinite(v)) return '0';
    return v.toLocaleString();
  }

  function myId() {
    try {
      if (typeof readPhamSession === 'function') {
        var s = readPhamSession();
        if (s && s.user_id) return String(s.user_id);
      }
    } catch (e) { /* a logged-out player simply has no row to highlight */ }
    return null;
  }

  function render(el, rows, opts) {
    var me = myId();
    var html = '<div class="gm-board-title">' + esc(opts.title || 'Leaderboard') + '</div>';

    if (!rows.length) {
      html += '<div class="gm-board-empty">' + esc(opts.empty || 'No scores yet.') + '</div>';
      el.innerHTML = html;
      return;
    }

    for (var i = 0; i < rows.length && i < (opts.limit || 10); i++) {
      var r = rows[i] || {};
      var mine = me && String(r.id) === me ? ' is-you' : '';
      html += '<div class="gm-board-row' + mine + '" data-rank="' + (i + 1) + '">' +
                '<span class="gm-board-rank">' + (i + 1) + '</span>' +
                '<span class="gm-board-name" data-user-id="' + esc(r.id || '') + '">' +
                  '<span class="gm-name-text">' + esc(r.name) + '</span>' +
                '</span>' +
                '<span class="gm-board-score">' + esc(fmtScore(r.score)) + '</span>' +
              '</div>';
    }
    el.innerHTML = html;

    /* Name effects are cosmetics people earned, and they arrive enriched on
       the row already — no extra request. Managed so only in-view names
       animate: these boards sit in a game iframe that can stay open for a
       whole stream. */
    var CV = global.CosmeticVariants;
    if (CV) {
      var names = el.querySelectorAll('.gm-board-name');
      for (var j = 0; j < names.length && j < rows.length; j++) {
        var fx = safeVariant(rows[j] && rows[j].nameEffect);
        CV.applyNameFx(names[j].querySelector('.gm-name-text'), fx, { managed: true });
      }
    }

    loadShowcaseBadges(el);
  }

  /* Second pass, after the scores render: each listed player's chosen badge
     showcase, in one batched public request. Guests have no inventory, so
     they are filtered out rather than asked about. */
  function loadShowcaseBadges(el) {
    var nameEls = el.querySelectorAll('.gm-board-name[data-user-id]');
    var ids = [];
    for (var i = 0; i < nameEls.length; i++) {
      var id = nameEls[i].dataset.userId;
      if (id && id.indexOf('guest_') !== 0 && ids.indexOf(id) === -1) ids.push(id);
    }
    if (!ids.length) return;

    fetch('/api/inventory?action=showcase&userIds=' + encodeURIComponent(ids.join(',')),
          { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (showcases) {
        for (var i = 0; i < nameEls.length; i++) {
          var badges = showcases[nameEls[i].dataset.userId];
          if (!badges || !badges.length) continue;
          var out = '';
          for (var b = 0; b < badges.length; b++) {
            var rarity = safeRarity(badges[b] && badges[b].rarity);
            var icon = RARITY_ICON[rarity] || RARITY_ICON.common;
            out += '<span class="gm-badge gm-badge-' + rarity + '" title="' +
                   esc(badges[b] && badges[b].name) + '">' + icon + '</span>';
          }
          nameEls[i].insertAdjacentHTML('beforeend', '<span class="gm-badge-row">' + out + '</span>');
        }
      })
      .catch(function () { /* badges are decoration; a board without them is fine */ });
  }

  function mount(target, opts) {
    var el = typeof target === 'string' ? document.querySelector(target) : target;
    if (!el || !opts || !opts.game) return null;
    el.classList.add('gm-board');

    function load() {
      return fetch('/api/leaderboards?game=' + encodeURIComponent(opts.game), { cache: 'no-store' })
        .then(function (res) { return res.ok ? res.json() : []; })
        .then(function (data) { render(el, Array.isArray(data) ? data : [], opts); })
        /* A board nobody can reach must not take the game down with it:
           the entry screen still has to let you join. */
        .catch(function () { render(el, [], opts); });
    }

    load();
    return { refresh: load, el: el };
  }

  global.GameBoard = { mount: mount };
})(window);
