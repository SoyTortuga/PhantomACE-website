/* ══════════════════════════════════════════════
   Sigil Shop — /shop

   One read of /api/sigil-shop for the catalogue, the balance and what the
   viewer already owns, then one POST per purchase.

   THE BALANCE SHOWN HERE IS NEVER THE AUTHORITY. The server re-checks
   affordability and ownership inside the same lock as the debit, so a card
   rendered as affordable is a convenience, not a promise. Every buy therefore
   takes the server's returned balance as the new truth rather than
   subtracting the price locally — a page left open for an hour is reading a
   stale number, and guessing would show the wrong total after a purchase.
   ══════════════════════════════════════════════ */

(function () {
  'use strict';

  var els = {};
  var state = null;
  var busy = false;

  function $(id) { return document.getElementById(id); }
  function show(el, on) { if (el) el.hidden = !on; }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function cacheEls() {
    ['shopPurse', 'shopBalance', 'shopPurseNote', 'shopGuestActions', 'shopLoading',
     'shopSectionBase', 'shopGrid', 'shopSectionVault', 'shopVaultGrid']
      .forEach(function (id) { els[id] = $(id); });
  }

  var TYPE_LABEL = {
    title: 'Title',
    banner: 'Profile banner',
    'name-effect': 'Name effect',
  };

  /* Rarity is the ONE sanctioned colour exception, and only here, as the chip's
     text colour. Read from the stylesheet's own tokens rather than hardcoded,
     so the light theme's rarity values apply too. */
  function rarityColor(rarity) {
    return 'var(--rarity-' + String(rarity || 'common').replace(/[^a-z]/g, '') + ')';
  }

  function cardHtml(item) {
    var owned = !!item.owned;
    var can = !owned && item.affordable && state && state.loggedIn;

    var action = owned
      ? '<span class="shop-item-owned">Owned</span>'
      : '<button class="shop-buy" type="button" data-buy="' + esc(item.id) + '"'
        + (can ? '' : ' disabled') + '>'
        + (state && state.loggedIn ? 'Buy' : 'Log in') + '</button>';

    /* The vault's surcharge is shown as what it is, rather than as a bare
       larger number with no explanation on the card itself. */
    var was = item.vault
      ? '<span class="shop-item-price-was">past season</span>'
      : '';

    return ''
      + '<div class="shop-item' + (owned ? ' is-owned' : '') + '" data-item="' + esc(item.id) + '">'
      +   '<div class="shop-item-head">'
      +     '<span class="shop-item-name">' + esc(item.name) + '</span>'
      +     '<span class="shop-item-rarity" style="color:' + rarityColor(item.rarity) + '">'
      +       esc(item.rarity) + '</span>'
      +   '</div>'
      +   '<div class="shop-item-type">' + esc(TYPE_LABEL[item.type] || item.type) + '</div>'
      +   '<p class="shop-item-blurb">' + esc(item.blurb) + '</p>'
      +   '<div class="shop-item-foot">'
      +     '<span class="shop-item-price">' + Number(item.price).toLocaleString()
      +       '<span class="shop-item-unit">Sigils</span>' + was + '</span>'
      +     action
      +   '</div>'
      +   '<p class="shop-item-status" data-status="' + esc(item.id) + '"></p>'
      + '</div>';
  }

  function render() {
    show(els.shopLoading, false);
    var s = state || {};
    var items = Array.isArray(s.items) ? s.items : [];

    if (els.shopBalance) {
      els.shopBalance.textContent = s.loggedIn ? Number(s.balance || 0).toLocaleString() : '—';
    }
    show(els.shopGuestActions, !s.loggedIn);
    if (els.shopPurseNote && !s.loggedIn) {
      els.shopPurseNote.textContent = 'Log in with Twitch to see what you have saved up.';
    }

    var base = items.filter(function (i) { return !i.vault; });
    var vault = items.filter(function (i) { return i.vault; });

    if (els.shopGrid) els.shopGrid.innerHTML = base.map(cardHtml).join('');
    show(els.shopSectionBase, base.length > 0);

    if (els.shopVaultGrid) els.shopVaultGrid.innerHTML = vault.map(cardHtml).join('');
    /* Hidden entirely when no season has closed yet, rather than showing an
       empty shelf with a paragraph explaining it. */
    show(els.shopSectionVault, vault.length > 0);
  }

  function setStatus(itemId, text) {
    var el = document.querySelector('[data-status="' + itemId + '"]');
    if (el) el.textContent = text || '';
  }

  function buy(itemId) {
    if (busy) return;
    busy = true;

    var btn = document.querySelector('[data-buy="' + itemId + '"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Buying…'; }
    setStatus(itemId, '');

    fetch('/api/sigil-shop', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: itemId }),
    })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (out) {
        busy = false;
        if (out.ok && out.d && out.d.success) {
          /* Re-read rather than patching the card in place: a purchase can
             change the owned state of ANOTHER card too — buying the rare
             Halloween banner from the Vault and owning its identity now
             covers any other entry resolving to the same art. */
          return load();
        }
        if (btn) { btn.disabled = false; btn.textContent = 'Buy'; }
        setStatus(itemId, (out.d && out.d.error) || 'That did not go through.');
        /* The server sends the real balance with a refusal, so a stale page
           corrects itself instead of arguing with the viewer. */
        if (out.d && typeof out.d.balance === 'number' && els.shopBalance) {
          els.shopBalance.textContent = Number(out.d.balance).toLocaleString();
          if (state) state.balance = out.d.balance;
        }
      })
      .catch(function () {
        busy = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Buy'; }
        setStatus(itemId, 'Network error — nothing was spent.');
      });
  }

  function load() {
    return fetch('/api/sigil-shop', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (s) { state = s; render(); })
      .catch(function () {
        show(els.shopLoading, false);
        if (els.shopPurseNote) els.shopPurseNote.textContent = 'Could not reach the shop just now.';
      });
  }

  function init() {
    cacheEls();
    /* Delegated: the grids are rebuilt wholesale on every load, so per-button
       listeners would be re-bound each time and leak. */
    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-buy]') : null;
      if (!btn) return;
      if (!state || !state.loggedIn) { loginWithTwitch(); return; }
      buy(btn.getAttribute('data-buy'));
    });
    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
