/* ══════════════════════════════════════════════
   CONNECT STREAMLABS — the one-time authorisation, broadcaster only

     /api/admin/streamlabs

   Reading the tip list needs an access token, and getting one needs the
   broadcaster to approve this site on Streamlabs. This is that page: a
   status line and an Authorize link, plus the callback that turns the
   returned code into tokens.

   BROADCASTER ONLY, AND CHECKED TWICE. The tokens this stores read the
   channel's donation history — who tipped, how much, and what they wrote.
   That is the broadcaster's financial record, so a moderator cannot grant
   it and cannot see it. The check is repeated in the callback rather than
   only on the page, because hiding a link does not stop anyone walking up
   to the callback URL with a code of their own.

   The state nonce is an HttpOnly cookie scoped to this route, exactly as
   bot-setup.js does it: without it, somebody could send a signed-in
   broadcaster to this callback carrying a code for a STREAMLABS ACCOUNT OF
   THEIR CHOOSING, and the site would store it and start reading a stranger's
   donations.

   NO TOKEN IS EVER RENDERED. Not a prefix, not a length. The page says
   connected or not connected and nothing else — a token in HTML is a token
   in the browser history, in a screenshot, and on stream.
   ══════════════════════════════════════════════ */

import {
  randomNonce, oauthStateCookie, clearOauthStateCookie, oauthStateMatches,
} from '../auth/session-crypto.js';
import { exchangeCode, isConnected, TOKENS_KEY, CURSOR_KEY } from '../streamlabs.js';

const STATE_PATH = '/api/admin/streamlabs';

/* Reading the tip list. `socket.token` is deliberately NOT requested: this
   polls the REST endpoint and an unused scope is just more access than the
   job needs. */
const SCOPES = 'donations.read';

function getSession(request) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/(?:^|;\s*)pham_session=([^;]+)/);
  if (!match) return null;
  try { return JSON.parse(decodeURIComponent(match[1])); } catch { return null; }
}

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function html(body, status = 200, setCookie = null) {
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  if (setCookie) headers['Set-Cookie'] = setCookie;
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Streamlabs | PhantomACE</title>
<link rel="stylesheet" href="/css/variables.css">
<style>
  body { font-family: var(--font-system, system-ui); background: #0a0a0a; color: #fff;
         max-width: 44rem; margin: 0 auto; padding: 2rem 1.25rem; line-height: 1.6; }
  h1 { font-size: 1.4rem; }
  code { background: #1a1a1a; padding: 0.1em 0.35em; }
  a.btn { display: inline-block; background: #E60000; color: #fff; text-decoration: none;
          padding: 0.6rem 1rem; margin: 0.5rem 0; }
  .ok { color: #7ac77a; } .no { color: #E60000; }
  ul { padding-left: 1.2rem; }
</style></head><body>${body}</body></html>`, { status, headers });
}

function callbackUrl(env, url) {
  /* The redirect_uri must be byte-identical to the one registered with
     Streamlabs AND to the one sent on the token exchange, or the exchange
     fails with an opaque error. One source of truth, from config. */
  return env.STREAMLABS_REDIRECT_URI || `${url.origin}${STATE_PATH}`;
}

export async function onRequestGet(context) {
  const { env, request } = context;
  const session = getSession(request);

  const { isBroadcaster } = await import('./moderators.js');
  if (!isBroadcaster(env, session)) {
    return html('<h1>Broadcaster Only</h1><p>Connecting Streamlabs reads the channel\'s tip history, so only the broadcaster\'s own account can do it.</p>', 403);
  }

  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const error = url.searchParams.get('error');
  const code = url.searchParams.get('code');

  if (error) {
    return html(`<h1>Streamlabs refused</h1><p>${escapeHtml(error)}: ${escapeHtml(url.searchParams.get('error_description') || '')}</p>
      <p><a href="${STATE_PATH}">Back</a></p>`, 200, clearOauthStateCookie(STATE_PATH, secure));
  }

  if (code) {
    const clear = clearOauthStateCookie(STATE_PATH, secure);
    const nonce = String(url.searchParams.get('state') || '');
    if (!nonce || !oauthStateMatches(request.headers.get('Cookie'), nonce)) {
      return html(`<h1>Authorization Expired</h1>
        <p>This did not start from this browser's Streamlabs page, or the link is stale. Open the page again and click Authorize from there.</p>
        <p><a href="${STATE_PATH}">Back</a></p>`, 403, clear);
    }

    const res = await exchangeCode(env, code);
    if (!res.ok) {
      return html(`<h1>Could not finish connecting</h1>
        <p>Streamlabs answered <code>${escapeHtml(String(res.status))}</code> to the token exchange.</p>
        <p>The usual cause is a <code>redirect_uri</code> that does not match the one registered on the Streamlabs app exactly, including scheme and trailing slash.</p>
        <p><a href="${STATE_PATH}">Try again</a></p>`, 200, clear);
    }
    return html(`<h1 class="ok">Streamlabs connected</h1>
      <p>Tips will now be read into the drum request queue. Nothing else changes &mdash; the site cannot take, move or refund a payment.</p>
      <p><a href="/drum-requests">Open the request queue</a></p>`, 200, clear);
  }

  /* ── status page ── */
  const connected = await isConnected(env);
  const configured = !!(env.STREAMLABS_CLIENT_ID && env.STREAMLABS_CLIENT_SECRET);
  const redirect = callbackUrl(env, url);

  if (!configured) {
    return html(`<h1>Streamlabs is not configured</h1>
      <p>Set these in <code>server/.env</code> on the rig and restart the service:</p>
      <ul>
        <li><code>STREAMLABS_CLIENT_ID</code></li>
        <li><code>STREAMLABS_CLIENT_SECRET</code></li>
        <li><code>STREAMLABS_REDIRECT_URI</code> &mdash; set it to <code>${escapeHtml(redirect)}</code></li>
        <li><code>STREAMLABS_MIN_TIP</code> &mdash; optional, the smallest tip that bumps a request (default 0, any tip)</li>
      </ul>
      <p>Create the app at <a href="https://streamlabs.com/dashboard#/settings/api-settings" rel="noopener">Streamlabs &rarr; API Settings</a>, and register the same redirect URI there.</p>`);
  }

  const nonce = randomNonce();
  const cookie = oauthStateCookie(nonce, STATE_PATH, secure);
  const authUrl = 'https://streamlabs.com/api/v2.0/authorize'
    + `?response_type=code&client_id=${encodeURIComponent(env.STREAMLABS_CLIENT_ID)}`
    + `&redirect_uri=${encodeURIComponent(redirect)}`
    + `&scope=${encodeURIComponent(SCOPES)}`
    + `&state=${encodeURIComponent(nonce)}`;

  return html(`<h1>Streamlabs</h1>
    <p>Status: ${connected ? '<b class="ok">connected</b>' : '<b class="no">not connected</b>'}</p>
    <p>This reads the tip list so a tipped song jumps the drum request queue. It asks for <code>${escapeHtml(SCOPES)}</code> and nothing more &mdash; it cannot create, move or refund a payment.</p>
    <a class="btn" href="${authUrl}">${connected ? 'Reconnect' : 'Authorize'}</a>
    <p>Redirect URI in use: <code>${escapeHtml(redirect)}</code> &mdash; this must match the Streamlabs app exactly.</p>
    ${connected ? `<form method="POST" action="${STATE_PATH}"><button name="action" value="disconnect">Disconnect</button></form>` : ''}`,
    200, cookie);
}

/* Disconnecting drops the tokens AND the cursor. The cursor goes too
   because a reconnection later would otherwise treat every tip since as
   already applied, silently swallowing them. */
export async function onRequestPost(context) {
  const { env, request } = context;
  const session = getSession(request);

  const { isBroadcaster } = await import('./moderators.js');
  if (!isBroadcaster(env, session)) {
    return html('<h1>Broadcaster Only</h1>', 403);
  }

  await env.MARKETPLACE.delete(TOKENS_KEY);
  await env.MARKETPLACE.delete(CURSOR_KEY);

  return html(`<h1>Disconnected</h1>
    <p>The stored tokens are gone. Tips will no longer be read into the queue.</p>
    <p><a href="${STATE_PATH}">Back</a></p>`);
}
