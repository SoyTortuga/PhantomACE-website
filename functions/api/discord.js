/* ══════════════════════════════════════════════
   POSTING TO A DISCORD CHANNEL

   Library, not a route. Declared in server/router.js NON_ROUTE_MODULES —
   adding a file under functions/ without declaring it fails the boot.

   A WEBHOOK, NOT A BOT, and the difference is the point. A webhook is
   created inside one channel and can only ever post to that channel: it
   cannot read messages, cannot see other channels, cannot be given
   permissions, and cannot be turned into a foothold in the server. A bot
   token could do all of those, and all this needs to do is say "somebody
   asked for this song".

   THE URL IS THE CREDENTIAL. There is no separate token — anyone holding
   the URL can post to that channel, so it lives in server/.env with the
   other secrets, is never logged, never rendered, and never returned by a
   route. The one mercy is that losing it costs a channel full of spam and
   nothing else; deleting the webhook in Discord revokes it instantly.

   RATE LIMITS. Discord does not publish a webhook-specific limit; the
   figures in circulation (five requests per two seconds, thirty a minute)
   come from third parties and disagree with each other. So this does not
   encode any of them. Instead:

     - ONE POST PER BATCH. The caller posts once per poll cycle with every
       new request in it, not once per request. Fifteen seconds apart is
       already far under every figure anyone cites.
     - 429 IS OBEYED, not predicted. Discord says how long to wait in
       `retry_after`; that is the authoritative number and the only one
       worth acting on.

   NOTHING HERE IS ALLOWED TO BREAK THE QUEUE. Discord being down, slow, or
   misconfigured must never stop a request somebody paid for from being
   queued, so every failure is swallowed and reported, never thrown.
   ══════════════════════════════════════════════ */

export const DISCORD_STATE_KEY = 'discord_state';

/* Discord's own cap on a message body. Posts are trimmed to fit rather
   than rejected, because a truncated announcement beats none. */
const MAX_CONTENT = 2000;

/* A webhook URL and nothing else. Checked so a half-filled .env cannot
   send the site's requests to an arbitrary host. */
const WEBHOOK = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export function isConfigured(env) {
  return WEBHOOK.test(String((env && env.DISCORD_WEBHOOK_URL) || ''));
}

/**
 * Post a message to the configured channel.
 *
 * Returns { ok } or { ok: false, reason, retryAfterMs } — never throws.
 * A caller that gets ok:false should leave whatever it was announcing
 * unmarked, so the next pass tries again.
 */
export async function post(env, content) {
  if (!isConfigured(env)) return { ok: false, reason: 'not-configured' };

  const text = String(content || '').slice(0, MAX_CONTENT);
  if (!text.trim()) return { ok: false, reason: 'empty' };

  /* Held off after a 429 until Discord's own retry_after has elapsed. */
  let state = null;
  try { state = await env.MARKETPLACE.get(DISCORD_STATE_KEY, 'json'); } catch { /* not fatal */ }
  const until = state && Number(state.retryAfter);
  if (until && Date.now() < until) {
    return { ok: false, reason: 'rate-limited', retryAfterMs: until - Date.now() };
  }

  let res;
  try {
    res = await fetch(env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: text,
        /* No pings. An announcement that can @everyone is an announcement
           somebody will eventually use to @everyone. */
        allowed_mentions: { parse: [] },
      }),
    });
  } catch {
    return { ok: false, reason: 'unreachable' };
  }

  if (res.status === 429) {
    /* Discord says how long to wait. Trust that over any published figure,
       and over any constant written here. */
    let wait = 5000;
    try {
      const body = await res.json();
      if (body && Number(body.retry_after)) {
        /* Seconds in the webhook response; milliseconds in some others.
           Treating a small number as seconds covers both without guessing
           wrong in the direction that hammers them. */
        const n = Number(body.retry_after);
        wait = n < 1000 ? n * 1000 : n;
      }
    } catch { /* keep the default */ }

    try {
      await env.MARKETPLACE.put(DISCORD_STATE_KEY, JSON.stringify({
        retryAfter: Date.now() + wait,
      }));
    } catch { /* not fatal */ }

    return { ok: false, reason: 'rate-limited', retryAfterMs: wait };
  }

  /* 204 is the usual success for a webhook with no wait=true. */
  if (!res.ok) return { ok: false, reason: `http-${res.status}` };
  return { ok: true };
}

/* ── The drum-request announcement ────────────────────────────────────── */

/* Discord renders a bare URL as a player card. One request gets its link
   bare so the card shows; a batch wraps them in <> to suppress the cards,
   because five unfurled players in one message is a wall. */
export function requestMessage(rows) {
  if (!rows || !rows.length) return '';

  if (rows.length === 1) {
    const r = rows[0];
    return [
      '**New drum request**',
      `${r.song} — asked by ${r.by}`,
      r.url || '',
    ].filter(Boolean).join('\n');
  }

  const lines = rows.map(r => (
    r.url ? `• ${r.song} — ${r.by}  <${r.url}>` : `• ${r.song} — ${r.by}`
  ));
  return [`**${rows.length} new drum requests**`, ...lines].join('\n');
}
