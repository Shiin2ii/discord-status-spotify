import { getToken, clearToken, getBrowserIdentity } from './config.js';
import { getDiscordHeaders, invalidateDiscordSession } from './identity.js';

const API = 'https://discord.com/api/v9/users/@me/settings';
const USERS_ME_API = 'https://discord.com/api/v9/users/@me';
const REQUEST_TIMEOUT_MS = 15_000;

// undefined = nothing synced with Discord yet (state unknown)
let lastKey = undefined;             // latest state we want shown
let confirmedKey = undefined;        // latest state Discord confirmed
let lastConfirmedStatus = undefined; // custom_status object Discord last showed from us
let lastConfirmedWasLyric = false;   // true when lastConfirmedStatus is a lyric we set
let savedStatus = null;              // user's own status — restored when lyrics stop
let savedStatusLoaded = false;
let _onUnauthorized = null;

/** Register a callback to be called when Discord returns 401. */
export function onUnauthorized(cb) {
  _onUnauthorized = cb;
}

// ── Custom status helpers ─────────────────────────────────────────────────────

/** Keep only the fields Discord uses for a custom status, or null if empty. */
function normalizeCustomStatus(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const text = typeof raw.text === 'string' ? raw.text : '';
  let emojiId = raw.emoji_id != null && raw.emoji_id !== '' ? String(raw.emoji_id) : null;
  let emojiName = typeof raw.emoji_name === 'string' && raw.emoji_name ? raw.emoji_name : null;
  const expiresAt = typeof raw.expires_at === 'string' && raw.expires_at ? raw.expires_at : null;

  if (expiresAt) {
    const expiry = Date.parse(expiresAt);
    if (Number.isFinite(expiry) && expiry <= Date.now()) return null;
  }
  if (emojiId) emojiName = null;
  if (!text && !emojiId && !emojiName) return null;

  return { text, emoji_id: emojiId, emoji_name: emojiName, expires_at: expiresAt };
}

function sameStatus(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    (a.text ?? '') === (b.text ?? '') &&
    (a.emoji_id ?? null) === (b.emoji_id ?? null) &&
    (a.emoji_name ?? null) === (b.emoji_name ?? null) &&
    (a.expires_at ?? null) === (b.expires_at ?? null)
  );
}

function describeStatus(status) {
  if (!status) return '';
  const emoji = status.emoji_name || (status.emoji_id ? '[emoji]' : '');
  return [emoji, status.text].filter(Boolean).join(' ').trim();
}

function restoreKey(status) {
  return `restore:${JSON.stringify(status ?? null)}`;
}

function lyricKey(text, emoji) {
  return `lyric:${emoji}:${text}`;
}

function restoreLabel(status) {
  const description = describeStatus(status);
  return description ? `(restore) ${description}` : '(restore)';
}

/** PATCH body that puts the user's status back (or clears it if none/expired). */
function restoreBody() {
  return { custom_status: normalizeCustomStatus(savedStatus) };
}

// ── Queue ─────────────────────────────────────────────────────────────────────
// Each entry: { token, kind, key, body, label, authRetried }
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

function handleInvalidToken(message) {
  console.error(message);
  queue.length = 0;
  lastKey = undefined;
  confirmedKey = undefined;
  clearToken();
  processing = false;
  notifyIdle();
  Promise.resolve()
    .then(() => _onUnauthorized?.())
    .catch((err) => console.error('[Status] Unauthorized handler error:', err.message));
}

/** Use the live status as the new saved status and mark this restore as done. */
function adoptRestoreKey(entry) {
  const oldKey = entry.key;
  entry.key = restoreKey(savedStatus);
  entry.label = restoreLabel(savedStatus);
  if (lastKey === oldKey) lastKey = entry.key;
  confirmedKey = entry.key;
}

async function processQueue() {
  if (processing) return;
  processing = true;

  while (queue.length > 0) {
    const entry = queue[0];

    // Discord already shows this exact state (e.g. a duplicate queued line) — skip.
    if (entry.kind === 'lyric' && entry.key === confirmedKey) {
      queue.shift();
      continue;
    }

    const identity = getBrowserIdentity();
    if (!identity) {
      handleInvalidToken('[Status] Missing browser identity. Re-running setup…');
      return;
    }

    let ok = false;
    try {
      const headers = await getDiscordHeaders(identity, entry.token);
      let body = entry.body;
      let skipPatch = false;

      if (entry.kind === 'restore') {
        // Read the live status first. If the user changed it themselves,
        // keep that new status as the one to restore later.
        let current;
        try {
          const res = await fetch(API, {
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (res.ok) {
            const data = await res.json();
            current = normalizeCustomStatus(data?.custom_status);
          } else {
            await res.arrayBuffer().catch(() => {});
          }
        } catch (err) {
          console.warn(`[Status] Could not read current status: ${err.message}`);
        }

        if (current === undefined) {
          // Could not read it — restore the last status we know.
          body = restoreBody();
        } else if (sameStatus(current, savedStatus)) {
          // Discord already shows the user's own status.
          adoptRestoreKey(entry);
          lastConfirmedStatus = savedStatus;
          lastConfirmedWasLyric = false;
          skipPatch = true;
          ok = true;
        } else if (
          lastConfirmedWasLyric &&
          lastConfirmedStatus != null &&
          current !== null &&
          (current.text ?? '') === (lastConfirmedStatus.text ?? '')
        ) {
          // Current status is the lyric we set — put the user's status back.
          body = restoreBody();
        } else {
          // The user set a new status themselves — keep it and remember it.
          savedStatus = current;
          savedStatusLoaded = true;
          adoptRestoreKey(entry);
          lastConfirmedStatus = savedStatus;
          lastConfirmedWasLyric = false;
          skipPatch = true;
          ok = true;
          console.log(
            savedStatus
              ? `[Status] Saved your current status to restore later: "${describeStatus(savedStatus)}"`
              : '[Status] Your current status is empty.'
          );
        }
      }

      if (!skipPatch) {
        headers['Content-Type'] = 'application/json';
        const res = await fetch(API, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(body),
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
          if (!entry.authRetried) {
            // The build number, cookies or heartbeat id may be stale.
            // Refresh them and retry this update once.
            entry.authRetried = true;
            invalidateDiscordSession();
            continue;
          }

          // Verify with the same browser-matching headers before clearing the token.
          const checkHeaders = await getDiscordHeaders(identity, entry.token);
          const check = await fetch(USERS_ME_API, {
            headers: checkHeaders,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          }).catch(() => null);

          if (check?.status === 401) {
            // Token is genuinely expired/invalid (or was created in another browser)
            return handleInvalidToken('[Status] Token hết hạn. Mở lại trang thiết lập…');
          }

          // Token is fine — PATCH failed for another reason, just skip this entry
          console.warn('[Status] PATCH settings bị từ chối (401) nhưng token vẫn hợp lệ — bỏ qua.');
        } else if (!res.ok) {
          const text = await res.text().catch(() => '');
          console.error(`[Status] PATCH ${res.status}: ${text}`);
        } else {
          await res.arrayBuffer().catch(() => {}); // free the connection for the next request
          confirmedKey = entry.key;
          lastConfirmedStatus = normalizeCustomStatus(body.custom_status);
          lastConfirmedWasLyric = entry.kind === 'lyric';
          ok = true;

          if (entry.kind === 'restore') {
            const restored = normalizeCustomStatus(body.custom_status);
            console.log(
              restored
                ? `[Status] ✓ Restored your status: "${describeStatus(restored)}"`
                : '[Status] ✓ Status cleared (no saved status)'
            );
          } else {
            console.log(`[Status] ✓ "${entry.label}"`);
          }
        }
      }
    } catch (err) {
      console.error('[Status] Fetch error:', err.message);
    }

    // The update did not go through — go back to the last state Discord confirmed,
    // so the same text can be sent again later (e.g. a repeated chorus line).
    if (!ok && lastKey === entry.key) {
      lastKey = confirmedKey;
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

/**
 * Read the user's current custom status from Discord so it can be restored
 * when lyrics stop. Safe to call more than once; it only loads once.
 */
export async function loadSavedStatus() {
  if (savedStatusLoaded) return;

  const token = getToken();
  const identity = getBrowserIdentity();
  if (!token || !identity) return;

  try {
    const headers = await getDiscordHeaders(identity, token);
    const res = await fetch(API, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      console.warn(`[Status] Could not read your current status (HTTP ${res.status}).`);
      return;
    }

    const data = await res.json();
    if (savedStatusLoaded) return;

    savedStatus = normalizeCustomStatus(data?.custom_status);
    savedStatusLoaded = true;
    lastConfirmedStatus = savedStatus;
    lastConfirmedWasLyric = false;
    console.log(
      savedStatus
        ? `[Status] Will restore your status later: "${describeStatus(savedStatus)}"`
        : '[Status] You have no custom status. Lyrics will be cleared when they stop.'
    );
  } catch (err) {
    console.warn(`[Status] Could not read your current status: ${err.message}`);
  }
}

export function setCustomStatus(text, emoji = 'musical_note') {
  const token = getToken();
  if (!token) return;

  const clipped = text.slice(0, 128);
  const key = lyricKey(clipped, emoji);
  if (key === lastKey) return; // exact duplicate — skip

  lastKey = key;
  enqueue({
    token,
    kind: 'lyric',
    key,
    body: { custom_status: { text: clipped, emoji_name: emoji, expires_at: null } },
    label: text,
  });
}

/**
 * Stop showing lyrics and restore the user's own custom status.
 * Pass { refresh: true } when playback starts or stops so a status the user
 * changed while idle is picked up too.
 */
export function clearCustomStatus({ refresh = false } = {}) {
  const token = getToken();
  if (!token) return;

  const key = restoreKey(savedStatus);
  const showingLyrics = lastKey !== key;
  lastKey = key;

  // Already showing the user's status and no refresh was asked for — nothing to do.
  if (!showingLyrics && !refresh) return;

  enqueue({
    token,
    kind: 'restore',
    key,
    label: restoreLabel(savedStatus),
  });
}

export function isStatusEnabled() {
  return !!getToken();
}
