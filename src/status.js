import { getToken, clearToken } from './config.js';

const API = 'https://discord.com/api/v9/users/@me/settings';
const REQUEST_TIMEOUT_MS = 15_000;

// undefined = nothing synced with Discord yet (state unknown)
let lastText = undefined;      // latest text we want shown (null = clear)
let confirmedText = undefined; // latest text Discord confirmed (null = cleared)
let _onUnauthorized = null;

/** Register a callback to be called when Discord returns 401. */
export function onUnauthorized(cb) {
  _onUnauthorized = cb;
}

// ── Queue ─────────────────────────────────────────────────────────────────────
// Each entry: { token, text, body, label }
// Worker sends one at a time; on 429 it waits then retries.
// Only the newest status matters: older waiting entries are dropped so the
// status never falls behind the music. The entry being sent is never dropped.

const queue = [];
let processing = false;
const idleWaiters = [];

function notifyIdle() {
  while (idleWaiters.length > 0) idleWaiters.shift()();
}

/** Resolves when the queue is empty, or after timeoutMs at the latest. */
export function waitForQueue(timeoutMs = 2000) {
  if (!processing && queue.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    idleWaiters.push(done);
    setTimeout(done, timeoutMs);
  });
}

const SUPER_PROPERTIES = Buffer.from(JSON.stringify({
  os: 'Windows',
  browser: 'Chrome',
  device: '',
  system_locale: 'en-US',
  browser_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  browser_version: '124.0.0.0',
  os_version: '10',
  referrer: '',
  referring_domain: '',
  referrer_current: '',
  referring_domain_current: '',
  release_channel: 'stable',
  client_build_number: 9999,
  client_event_source: null,
})).toString('base64');

async function processQueue() {
  if (processing) return;
  processing = true;

  while (queue.length > 0) {
    const entry = queue[0];

    // Discord already shows this exact state (e.g. a duplicate queued line) — skip.
    if (entry.text === confirmedText) {
      queue.shift();
      continue;
    }

    let ok = false;
    try {
      const res = await fetch(API, {
        method: 'PATCH',
        headers: {
          Authorization: entry.token,
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'X-Super-Properties': SUPER_PROPERTIES,
          'X-Discord-Locale': 'en-US',
          'Origin': 'https://discord.com',
          'Referer': 'https://discord.com/channels/@me',
        },
        body: JSON.stringify(entry.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.status === 429) {
        const data = await res.json().catch(() => ({}));
        const wait = Math.ceil((data.retry_after ?? 1) * 1000);
        console.warn(`[Status] Rate limited — waiting ${wait}ms then retrying…`);
        await new Promise((r) => setTimeout(r, wait));
        if (queue.length > 1) {
          // A newer update arrived — do not spend the retry on an outdated line.
          queue.shift();
        }
        continue; // retry same entry (or the newer one)
      }

      if (res.status === 401) {
        // Verify if the token itself is actually invalid before clearing it.
        // The PATCH settings endpoint can return 401 for reasons unrelated to
        // the token (e.g. missing headers), so we check against /users/@me first.
        const check = await fetch('https://discord.com/api/v9/users/@me', {
          headers: { Authorization: entry.token },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }).catch(() => null);

        if (check?.status === 401) {
          // Token is genuinely expired/invalid
          console.error('[Status] Token hết hạn. Mở lại trang thiết lập…');
          queue.length = 0;
          lastText = undefined;
          confirmedText = undefined;
          clearToken();
          processing = false;
          notifyIdle();
          Promise.resolve()
            .then(() => _onUnauthorized?.())
            .catch((err) => console.error('[Status] Unauthorized handler error:', err.message));
          return;
        }

        // Token is fine — PATCH failed for another reason, just skip this entry
        console.warn('[Status] PATCH settings bị từ chối (401) nhưng token vẫn hợp lệ — bỏ qua.');
      } else if (!res.ok) {
        const text = await res.text().catch(() => '');
        console.error(`[Status] PATCH ${res.status}: ${text}`);
      } else {
        await res.arrayBuffer().catch(() => {}); // free the connection for the next request
        console.log(`[Status] ✓ "${entry.label}"`);
        confirmedText = entry.text;
        ok = true;
      }
    } catch (err) {
      console.error('[Status] Fetch error:', err.message);
    }

    // The update did not go through — go back to the last state Discord confirmed,
    // so the same text can be sent again later (e.g. a repeated chorus line).
    if (!ok && lastText === entry.text) {
      lastText = confirmedText;
    }

    queue.shift(); // done with this entry
  }

  processing = false;
  notifyIdle();
}

// ── Public API ────────────────────────────────────────────────────────────────

function enqueue(entry) {
  // Only the newest status matters. Drop older updates that are still waiting
  // so the status does not fall behind the music (never drop the request that
  // is already being sent).
  const keep = processing ? 1 : 0;
  if (queue.length > keep) queue.length = keep;
  queue.push(entry);
  processQueue();
}

export function setCustomStatus(text, emoji = 'musical_note') {
  const token = getToken();
  if (!token) return;

  const clipped = text.slice(0, 128);
  if (clipped === lastText) return; // exact duplicate — skip

  lastText = clipped;
  enqueue({
    token,
    text: clipped,
    body: { custom_status: { text: clipped, emoji_name: emoji, expires_at: null } },
    label: text,
  });
}

export function clearCustomStatus() {
  const token = getToken();
  if (!token) return;
  if (lastText === null) return;

  lastText = null;
  enqueue({ token, text: null, body: { custom_status: null }, label: '(clear)' });
}

export function isStatusEnabled() {
  return !!getToken();
}
