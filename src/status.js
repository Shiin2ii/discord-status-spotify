import { getToken, clearToken, getBrowserIdentity } from './config.js';
import { getDiscordHeaders, invalidateDiscordSession } from './identity.js';

const API = 'https://discord.com/api/v9/users/@me/settings';
const USERS_ME_API = 'https://discord.com/api/v9/users/@me';
const REQUEST_TIMEOUT_MS = 15_000;

// Discord limits how often custom status can change. Wait for reset on 429,
// respect rate-limit headers, and keep a small gap between PATCH requests.
// The gap starts at 0.75s and widens automatically if Discord sends a 429.
const MIN_PATCH_GAP_MS = 750;
const MAX_PATCH_GAP_MS = 5_000;
const RATE_LIMIT_BUFFER_MS = 250;

// Discord custom status text limit. Lyric lines that arrive faster than the
// update gap are joined with this separator so no line is skipped.
const MAX_STATUS_TEXT_LENGTH = 128;
const LYRIC_JOINER = ' / ';

// undefined = nothing synced with Discord yet (state unknown)
let lastKey = undefined;             // latest state we want shown
let confirmedKey = undefined;        // latest state Discord confirmed
let lastConfirmedStatus = undefined; // custom_status object Discord last showed from us
let lastConfirmedWasLyric = false;   // true when lastConfirmedStatus is a lyric we set
let savedStatus = null;              // user's own status — restored when lyrics stop
let savedStatusLoaded = false;
let _onUnauthorized = null;

let rateLimitUntil = 0;
let nextPatchAt = 0;
let patchGapMs = MIN_PATCH_GAP_MS;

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

/** Join lyric lines and keep the newest ones within Discord's 128-char limit. */
function fitLyricLines(parts) {
  let start = 0;
  let text = parts.join(LYRIC_JOINER);
  while (text.length > MAX_STATUS_TEXT_LENGTH && start < parts.length - 1) {
    start++;
    text = parts.slice(start).join(LYRIC_JOINER);
  }
  text = text.slice(0, MAX_STATUS_TEXT_LENGTH);
  // Keep only the lines that are still in the text.
  const kept = parts.slice(start);
  if (kept.length === 1) kept[0] = text;
  return { text, parts: kept };
}

function makeLyricEntry(token, parts, emoji = 'musical_note') {
  const fitted = fitLyricLines(parts);
  return {
    token,
    kind: 'lyric',
    emoji,
    parts: fitted.parts,
    key: lyricKey(fitted.text, emoji),
    body: { custom_status: { text: fitted.text, emoji_name: emoji, expires_at: null } },
    label: fitted.text,
  };
}

/** Join a newer lyric line with an older pending one if they fit. */
function mergeLyricEntries(older, newer) {
  const merged = makeLyricEntry(newer.token, [...older.parts, ...newer.parts], newer.emoji);
  merged.authRetried = Boolean(older.authRetried || newer.authRetried);
  return merged;
}

function restoreLabel(status) {
  const description = describeStatus(status);
  return description ? `(restore) ${description}` : '(restore)';
}

/** PATCH body that puts the user's status back (or clears it if none/expired). */
function restoreBody() {
  return { custom_status: normalizeCustomStatus(savedStatus) };
}

// ── Rate-limit helpers ────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHeader(res, name) {
  const headers = res?.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  try {
    return headers.get(name);
  } catch {
    return null;
  }
}

function getHeaderNumber(res, name) {
  const raw = getHeader(res, name);
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Read remaining/reset headers so the next request waits before hitting 429. */
function noteRatelimitHeaders(res) {
  const remaining = getHeaderNumber(res, 'x-ratelimit-remaining');
  if (remaining === null || remaining > 0) return;

  const resetAfter = getHeaderNumber(res, 'x-ratelimit-reset-after');
  if (resetAfter !== null && resetAfter > 0) {
    rateLimitUntil = Math.max(
      rateLimitUntil,
      Date.now() + resetAfter * 1000 + RATE_LIMIT_BUFFER_MS
    );
    return;
  }

  const reset = getHeaderNumber(res, 'x-ratelimit-reset');
  if (reset !== null && reset > 0) {
    rateLimitUntil = Math.max(rateLimitUntil, reset * 1000 + RATE_LIMIT_BUFFER_MS);
  }
}

/** Wait time from the 429 body or headers, in milliseconds. */
function retryAfterMs(res, data) {
  const values = [
    data?.retry_after,
    getHeader(res, 'retry-after'),
    getHeader(res, 'x-ratelimit-reset-after'),
  ]
    .map((raw) => {
      if (raw === null || raw === undefined || raw === '') return null;
      const value = Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : null;
    })
    .filter((value) => value !== null);

  const seconds = values.length > 0 ? Math.max(...values) : 1;
  return Math.ceil(seconds * 1000);
}

/** Block requests until the cooldown ends and slow future PATCHes down. */
function applyRateLimit(waitMs) {
  rateLimitUntil = Math.max(rateLimitUntil, Date.now() + waitMs + RATE_LIMIT_BUFFER_MS);
  // Repeated limits widen the gap between updates, up to 5 seconds.
  patchGapMs = Math.min(MAX_PATCH_GAP_MS, Math.max(patchGapMs + 1_000, waitMs, 3_000));
}

// ── Queue ─────────────────────────────────────────────────────────────────────
// Each entry: { token, kind, key, body, label, authRetried }
// kind: 'lyric' | 'restore' | 'refresh'
// Lyric entries also keep `parts` (the lines joined in the text).
// Worker sends one at a time; on 429 it waits then retries the newest state.
// Only the newest status matters: waiting lyric lines are joined (up to 128
// chars) so nothing is skipped, and other older waiting states are dropped.
// The entry being sent is never dropped.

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

/** GET the live status. Never throws; returns { ok, status } or an error reason. */
async function readCurrentStatus(headers) {
  try {
    const res = await fetch(API, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    noteRatelimitHeaders(res);

    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      applyRateLimit(retryAfterMs(res, data));
      return { ok: false, rateLimited: true };
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => {});
      return { ok: false, httpStatus: res.status };
    }

    const data = await res.json();
    return { ok: true, status: normalizeCustomStatus(data?.custom_status) };
  } catch (err) {
    console.warn(`[Status] Could not read current status: ${err.message}`);
    return { ok: false };
  }
}

function adoptLiveStatus(entry, status) {
  const changed = !savedStatusLoaded || !sameStatus(status, savedStatus);
  savedStatus = status;
  savedStatusLoaded = true;
  adoptRestoreKey(entry);
  lastConfirmedStatus = savedStatus;
  lastConfirmedWasLyric = false;
  if (!changed) return;
  console.log(
    savedStatus
      ? `[Status] Saved your current status to restore later: "${describeStatus(savedStatus)}"`
      : '[Status] Your current status is empty.'
  );
}

function gateTimeFor(entry) {
  const patchGate = entry.kind === 'refresh' ? 0 : nextPatchAt;
  return Math.max(rateLimitUntil, patchGate);
}

async function processQueue() {
  if (processing) return;
  processing = true;

  while (queue.length > 0) {
    let entry = queue[0];

    // Discord already shows this exact state (e.g. a duplicate queued line) — skip.
    if (entry.kind === 'lyric' && entry.key === confirmedKey) {
      queue.shift();
      continue;
    }

    // Wait for Discord cooldown and update pacing. If a newer state arrives
    // during the wait, only the newest one matters.
    const gate = gateTimeFor(entry);
    if (gate > Date.now()) {
      await sleep(gate - Date.now());
      if (queue.length > 1) {
        // Lines queued during the wait are joined, not dropped, so no lyric
        // is skipped. Other newer states replace the older waiting one.
        while (queue.length > 1 && queue[0].kind === 'lyric' && queue[1].kind === 'lyric') {
          const merged = mergeLyricEntries(queue[0], queue[1]);
          queue.splice(0, 2, merged);
          lastKey = merged.key;
        }
        if (queue.length > 1) queue.shift();
        continue;
      }
      entry = queue[0];
      if (entry.kind === 'lyric' && entry.key === confirmedKey) {
        queue.shift();
        continue;
      }
    }

    const identity = getBrowserIdentity();
    if (!identity) {
      handleInvalidToken('[Status] Missing browser identity. Re-running setup…');
      return;
    }

    let ok = false;
    try {
      const headers = await getDiscordHeaders(identity, entry.token);

      if (entry.kind === 'refresh') {
        // Only read while idle. This picks up a status the user changed
        // themselves without sending a PATCH.
        const read = await readCurrentStatus(headers);
        if (read.ok) {
          if (lastKey === entry.key) adoptLiveStatus(entry, read.status);
        } else if (read.rateLimited) {
          console.warn('[Status] Rate limited while checking your status. Slowing down.');
        } else if (read.httpStatus) {
          console.warn(`[Status] Could not read your current status (HTTP ${read.httpStatus}).`);
        }
        ok = true;
      } else {
        let body = entry.body;
        let skipPatch = false;

        if (entry.kind === 'restore') {
          if (savedStatusLoaded) {
            // Saved status is known: restore it with one PATCH, no extra GET.
            body = restoreBody();
          } else {
            // Startup read failed. Try once to capture the live status before
            // overwriting it, then fall back to clearing.
            const read = await readCurrentStatus(headers);
            if (read.ok) {
              const current = read.status;
              if (sameStatus(current, savedStatus)) {
                adoptLiveStatus(entry, current);
                skipPatch = true;
                ok = true;
              } else if (
                lastConfirmedWasLyric &&
                lastConfirmedStatus != null &&
                current !== null &&
                (current.text ?? '') === (lastConfirmedStatus.text ?? '')
              ) {
                body = restoreBody();
              } else {
                adoptLiveStatus(entry, current);
                skipPatch = true;
                ok = true;
              }
            } else {
              // Could not read it — restore the last status we know.
              body = restoreBody();
            }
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
          noteRatelimitHeaders(res);
          nextPatchAt = Date.now() + patchGapMs;

          if (res.status === 429) {
            const data = await res.json().catch(() => ({}));
            const waitMs = retryAfterMs(res, data);
            applyRateLimit(waitMs);
            nextPatchAt = Date.now() + patchGapMs;
            const gateWait = Math.max(rateLimitUntil, nextPatchAt) - Date.now();
            const waitSeconds = Math.max(1, Math.ceil(gateWait / 1000));
            console.warn(`[Status] Rate limited — waiting ${waitSeconds}s before the next update…`);
            if (queue.length > 1) {
              // A newer update is waiting — after the cooldown send that one,
              // joined with this lyric if both are lyrics.
              if (entry.kind === 'lyric' && queue[1].kind === 'lyric') {
                const merged = mergeLyricEntries(entry, queue[1]);
                queue.splice(0, 2, merged);
                lastKey = merged.key;
              } else {
                queue.shift();
              }
            }
            continue;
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
      }
    } catch (err) {
      console.error('[Status] Fetch error:', err.message);
    }

    // The update did not go through — go back to the last state Discord confirmed,
    // so the same text can be sent again later (e.g. a repeated chorus line).
    if (!ok && lastKey === entry.key) {
      lastKey = confirmedKey;
    }

    if (!ok && entry.kind === 'lyric' && queue.length > 1 && queue[1].kind === 'lyric') {
      // Keep the failed lines together with the newer lyric so none are skipped.
      const merged = mergeLyricEntries(entry, queue[1]);
      queue.splice(0, 2, merged);
      lastKey = merged.key;
    } else {
      queue.shift(); // done with this entry
    }
  }

  processing = false;
  notifyIdle();
}

// ── Public API ────────────────────────────────────────────────────────────────

function enqueue(entry) {
  // A refresh only reads the status while idle. Skip it when an update is
  // already queued or being sent.
  if (entry.kind === 'refresh') {
    if (queue.length > 0) return;
    queue.push(entry);
    processQueue();
    return;
  }

  // Only the newest status matters. Never drop the request that is already
  // being sent (queue[0] while processing). A waiting lyric is joined with
  // the new lyric so no line is skipped; other waiting states are replaced.
  const keep = processing ? 1 : 0;
  if (queue.length > keep) {
    const last = queue[queue.length - 1];
    if (entry.kind === 'lyric' && last.kind === 'lyric') {
      queue[queue.length - 1] = mergeLyricEntries(last, entry);
      lastKey = queue[queue.length - 1].key;
      processQueue();
      return;
    }
    queue.length = keep;
  }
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
    if (rateLimitUntil > Date.now()) await sleep(rateLimitUntil - Date.now());
    const headers = await getDiscordHeaders(identity, token);
    const res = await fetch(API, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    noteRatelimitHeaders(res);

    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      applyRateLimit(retryAfterMs(res, data));
      console.warn('[Status] Rate limited while reading your status. It will be checked again later.');
      return;
    }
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
    lastKey = restoreKey(savedStatus);
    confirmedKey = lastKey;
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

  const clipped = text.slice(0, MAX_STATUS_TEXT_LENGTH);
  const key = lyricKey(clipped, emoji);
  if (key === lastKey) return; // exact duplicate — skip

  lastKey = key;
  enqueue(makeLyricEntry(token, [clipped], emoji));
}

/**
 * Stop showing lyrics and restore the user's own custom status.
 * Pass { refresh: true } when playback starts or stops so a status the user
 * changed while idle is picked up with one extra GET (no PATCH).
 */
export function clearCustomStatus({ refresh = false } = {}) {
  const token = getToken();
  if (!token) return;

  const key = restoreKey(savedStatus);
  const showingLyrics = lastKey !== key;

  if (!showingLyrics) {
    if (!refresh) return;
    // Already showing the user's status. Check Discord for a manual change.
    enqueue({ token, kind: 'refresh', key, label: restoreLabel(savedStatus) });
    return;
  }

  lastKey = key;
  enqueue({ token, kind: 'restore', key, label: restoreLabel(savedStatus) });
}

export function isStatusEnabled() {
  return !!getToken();
}
