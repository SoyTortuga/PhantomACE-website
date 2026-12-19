document.addEventListener('DOMContentLoaded', () => {
  const headerEl = document.getElementById('site-header');
  const footerEl = document.getElementById('site-footer');

  if (headerEl) {
    headerEl.innerHTML = `
      <header class="site-header">
        <div class="header-inner">
          <a href="/" class="header-brand">
            <img src="/assets/images/phantomace-logo.png" alt="PhantomACE" width="36" height="36">
            <span class="header-brand-name">PhantomACE</span>
          </a>

          <nav class="site-nav" id="siteNav">
            <a href="/" data-page="home">Home</a>
            <a href="/drums" data-page="drums">Drums</a>
            <div class="nav-has-sub" data-page="events">
              <a href="/events.html" data-page="events">Events</a>
              <div class="nav-submenu">
                <a href="/events.html">Schedule</a>
                <a href="/sigils">Sigils</a>
                <a href="/redeem.html">Redeem Code</a>
              </div>
            </div>
            <a href="/games.html" data-page="games">Games</a>
            <div class="nav-has-sub" data-page="community">
              <a href="/community.html" data-page="community">Community</a>
              <div class="nav-submenu">
                <a href="/community.html">Forums</a>
                <a href="/members.html">Members</a>
                <a href="/room-crawl.html">Room Crawl</a>
                <a href="/phamily-time.html">Phamily Time</a>
                <a href="/minecraft">Minecraft</a>
                <a href="/enshrouded">Enshrouded</a>
                <a href="/community-leaderboards.html">Leaderboards</a>
              </div>
            </div>
          </nav>

          <div class="header-right">
            <!-- Find a member. Site-wide rather than on the profile page,
                 because looking somebody up is something you do FROM
                 anywhere, not something you do once you are already on
                 somebody's profile. -->
            <div class="member-search" id="memberSearch">
              <input type="search" id="memberSearchInput" class="member-search-input"
                     placeholder="Find a member…" autocomplete="off"
                     aria-label="Search for a member" maxlength="30">
              <ul class="member-results" id="memberResults" hidden></ul>
            </div>
            <div class="header-live-status" id="headerLiveStatus">
              <span class="status-dot"></span>
              <span>Offline</span>
            </div>
            <button class="theme-toggle" id="themeToggle" onclick="toggleTheme()"
                    aria-label="Toggle light and dark theme" title="Toggle theme">☾</button>
            <div class="notif-wrapper" id="notifBell">
              <button class="notif-bell-btn" onclick="toggleNotifPanel()" aria-label="Notifications" title="Notifications">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                <span class="notif-badge" id="notifBadge" style="display:none;"></span>
              </button>
              <div class="notif-panel" id="notifPanel"></div>
            </div>
            <button class="auth-login-btn" id="authLoginBtn" onclick="loginWithTwitch()">Log In</button>
            <div class="auth-user-info" id="authUserInfo">
              <button class="auth-user-trigger" id="authUserTrigger" aria-haspopup="true" aria-expanded="false">
                <img class="auth-user-avatar" id="authUserAvatar" src="" alt="" width="24" height="24">
                <img class="auth-user-badge" id="authUserBadge" src="" alt="" width="16" height="16" hidden>
                <span class="auth-user-name" id="authUserName"></span>
                <span class="auth-user-title" id="authUserTitle" hidden></span>
              </button>
              <div class="account-menu" id="accountMenu">
                <div class="account-menu-header" id="accountMenuName"></div>
                <div class="account-menu-role" id="accountMenuRole">
                  <span class="account-role-badge" id="accountRoleBadge">—</span>
                  <button class="account-role-refresh" id="accountRoleRefresh"
                          onclick="refreshMyRole()" title="Re-check with Twitch">Refresh</button>
                </div>
                <div class="account-role-msg" id="accountRoleMsg"></div>
                <a href="/mod-toolbox.html" class="account-menu-item account-menu-item-staff" id="accountMenuToolbox" hidden>🛠 Admin Dashboard</a>
                <a href="/overlay-dashboard.html" class="account-menu-item account-menu-item-staff" id="accountMenuDashboard" hidden>🖥 Overlay Dashboard</a>
                <a href="/profile" class="account-menu-item" id="accountMenuProfile">Profile</a>
                <a href="/membership/viewer" class="account-menu-item">Phamily</a>
                <a href="/redeem.html" class="account-menu-item">Redeems</a>
                <a href="/shop" class="account-menu-item">Sigil Shop</a>
                <a href="/inventory.html" class="account-menu-item">Inventory</a>
                <a href="/settings" class="account-menu-item" id="accountMenuSettings">Settings</a>
                <button class="account-menu-item account-menu-item-danger" onclick="logout()">Logout</button>
              </div>
            </div>
            <button class="hamburger" id="hamburgerBtn" aria-label="Toggle navigation">
              <span></span>
              <span></span>
              <span></span>
            </button>
          </div>
        </div>
      </header>
      <div class="nav-backdrop" id="navBackdrop"></div>
    `;
    applyThemeGlyph();
  }

  if (footerEl) {
    const year = new Date().getFullYear();
    footerEl.innerHTML = `
      <footer class="site-footer">
        <img src="/assets/images/phantomace-logo.png" alt="" class="skull-watermark">
        <div class="footer-inner">
          <div>
            <div class="footer-brand">PhantomACE</div>
            <div class="footer-tagline">Digital Chaos & Drum Fills</div>
          </div>

          <div class="footer-social">
            <a href="https://twitch.tv/phantomace" target="_blank" rel="noopener">Twitch</a>
            <a href="https://discord.gg/PhantomAce" target="_blank" rel="noopener">Discord</a>
            <a href="https://x.com/PhantomACE" target="_blank" rel="noopener">Twitter/X</a>
            <a href="https://www.youtube.com/@PhantomACE" target="_blank" rel="noopener">YouTube</a>
            <a href="https://www.instagram.com/phantomace_/" target="_blank" rel="noopener">Instagram</a>
            <a href="https://www.tiktok.com/@phantomaceirl" target="_blank" rel="noopener">TikTok</a>
          </div>

          <!-- Mirrors the nav, plus the three pages the nav no longer carries.

               Home is the logo, and Sigils and Redeem Code are both in the
               nav's Events menu, so those three were saying it twice.

               About, Media and Phamily are NOT duplicates — this row is the
               only link to them left on the site. All three are live:
               /api/about serves a bio and stats the broadcaster edits,
               /api/media backs a gallery moderators upload to, and the tier
               pages sell the thing people subscribe for. Drums is meant to
               absorb the first two eventually, but its own bio and clip
               blocks are still placeholders — drop these before that lands
               and the pages are reachable only by typing the URL. -->
          <nav class="footer-links">
            <a href="/drums">Drums</a>
            <a href="/events.html">Events</a>
            <a href="/games.html">Games</a>
            <a href="/community.html">Community</a>
            <a href="/about.html">About</a>
            <a href="/media.html">Media</a>
            <a href="/membership/viewer">Phamily</a>
          </nav>

          <nav class="footer-legal">
            <a href="/guidelines">Community Guidelines</a>
            <a href="/terms">Terms of Service</a>
            <a href="/privacy">Privacy Notice</a>
            <a href="/art">Art &amp; Assets</a>
            <a href="/cookies">Cookies</a>
          </nav>

          <div class="footer-bottom">
            <span>&copy; ${year} PhantomACE. All rights reserved.</span>
          </div>
        </div>
      </footer>
    `;
  }

  /* auth.js's applyRole() runs on this same DOMContentLoaded event, but
     its listener is registered first (its <script> tag comes before this
     one on every page), so it fires before the header/footer above even
     exist — meaning it never finds #authLoginBtn/#authUserInfo to update.
     Call it again now that they're actually in the DOM. */
  if (typeof applyRole === 'function') {
    applyRole();
  }

  initAccountMenu();
});

/* Light/dark theme. Dark is the default (no data-theme attribute); a saved
   'light' choice is applied pre-paint by the inline <head> script on every page.
   Here we handle the toggle and keep the glyph in sync. The overlay never loads
   this and stays dark. */
function applyThemeGlyph() {
  const btn = document.getElementById('themeToggle');
  if (!btn) return;
  const light = document.documentElement.getAttribute('data-theme') === 'light';
  btn.textContent = light ? '☀' : '☾';
  btn.setAttribute('aria-pressed', light ? 'true' : 'false');
}

/* Set it outright, rather than flip it.
   The settings page offers Dark and Gothic light as two named choices, so it
   needs to ASK for one — and it must not carry its own copy of the three
   things a theme change is (the attribute, the stored key, the glyph), or a
   change to one of them would only land in half the site. */
function setTheme(next) {
  const light = next === 'light';
  if (light) document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  try { localStorage.setItem('pham-theme', light ? 'light' : 'dark'); } catch (e) { /* private mode */ }
  applyThemeGlyph();
}

function toggleTheme() {
  setTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
}

function initAccountMenu() {
  const trigger = document.getElementById('authUserTrigger');
  const menu = document.getElementById('accountMenu');
  if (!trigger || !menu) return;

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = menu.classList.toggle('open');
    trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  });

  document.addEventListener('click', (e) => {
    if (menu.classList.contains('open') && !menu.contains(e.target) && e.target !== trigger) {
      menu.classList.remove('open');
      trigger.setAttribute('aria-expanded', 'false');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && menu.classList.contains('open')) {
      menu.classList.remove('open');
      trigger.setAttribute('aria-expanded', 'false');
    }
  });
}
