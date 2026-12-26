// LRCLIB — free, no API key, no rate limit sign-up required
// Docs: https://lrclib.net/docs
const BASE_URL = 'https://lrclib.net/api';
const MAX_CACHE_ENTRIES = 500;
const FETCH_TIMEOUT_MS = 10_000;

/** In-memory cache: trackId → lyricsArray | null */
const cache = new Map();

function cacheSet(key, value) {
  // Drop the oldest entry when the cache gets too big.
  if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

// ── LRC parser ────────────────────────────────────────────────────────────────

// Prompt lines that LRCLIB files sometimes contain on timed lines: section
// labels like [Chorus] or (Instrumental), repeat marks like (x2), and empty or
// symbol-only lines like "♪" or "...". They are not lyrics, so they are skipped.
const PROMPT_WORDS = new Set([
  'intro', 'outro', 'verse', 'pre', 'post', 'chorus', 'hook', 'bridge',
  'refrain', 'interlude', 'instrumental', 'break', 'breakdown', 'drop',
  'solo', 'guitar', 'drum', 'piano', 'bass', 'music', 'musical', 'skit',
  'spoken', 'talking', 'applause', 'fade', 'end', 'part', 'repeat', 'x',
]);
const BARE_PROMPT =
  /^(?:instrumental|music|interlude|musical interlude|intro|outro|chorus|pre[- ]?chorus|post[- ]?chorus|verse|bridge|hook|refrain|break|breakdown|guitar solo|drum solo|piano solo|solo|skit|applause)(?:\s*\d+)?$/i;
const REPEAT_PROMPT =
  /^(?:(?:x|×)\s*\d+|\d+\s*(?:x|×)|x|repeat(?:\s+\d+(?:\s*times?)?)?)$/i;

function stripTrailingPunctuation(text) {
  return text.replace(/[:.\-–—]+$/, '').trim();
}

/** True when every word is a section keyword or a number, e.g. "Verse 1". */
function isPromptLabel(text) {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.length === 0 || !words.some((w) => /\p{L}/u.test(w))) return false;
  return words.every(
    (w) => /^\d+$/.test(w) || /^(?:x|×)\d+$/.test(w) || /^\d+(?:x|×)$/.test(w) || PROMPT_WORDS.has(w)
  );
}

/** True for empty lines and non-lyric prompt lines (markers, labels, symbols). */
function isPromptLine(text) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // No letters or numbers at all: "♪", "♫", "...", "—".
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;

  // Wrapped prompt: "[Chorus]", "(Instrumental)", "[Verse 1: Artist]", "(x2)".
  const wrapped = trimmed.match(/^[\[(]([^\[\]()]+)[\])]$/);
  if (wrapped) {
    const inner = wrapped[1].trim();
    if (!/[\p{L}\p{N}]/u.test(inner)) return true;
    if (isPromptLabel(inner) || REPEAT_PROMPT.test(stripTrailingPunctuation(inner))) return true;
    const head = inner.split(/[:\-–—]/)[0].trim();
    if (head !== inner && isPromptLabel(head)) return true;
  }

  // Bare prompt: "Instrumental", "Chorus:", "x2".
  return BARE_PROMPT.test(trimmed) || REPEAT_PROMPT.test(trimmed);
}

/** Convert a fractional-seconds string ("3", "34", "345") to milliseconds. */
function fractionToMs(frac) {
  if (!frac) return 0;
  return parseInt(frac.padEnd(3, '0').slice(0, 3), 10);
}

/**
 * Parse an LRC string into an array of { timeMs, text } objects.
 * Supports [mm:ss], [mm:ss.xx], [mm:ss.xxx], multiple timestamps per line,
 * and any number of minute digits.
 */
function parseLRC(lrc) {
  const lines = [];
  const timeTag = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  // Enhanced LRC word timestamps (<mm:ss.xx>) are not lyrics text.
  const wordTag = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;

  for (const rawLine of lrc.split(/\r?\n/)) {
    const tags = [...rawLine.matchAll(timeTag)];
    if (tags.length === 0) continue;

    const text = rawLine.replace(timeTag, '').replace(wordTag, '').trim();
    // Skip empty and prompt lines so they never clear the current lyric.
    if (isPromptLine(text)) continue;

    for (const [, mm, ss, frac] of tags) {
      const ms =
        parseInt(mm, 10) * 60_000 +
        parseInt(ss, 10) * 1_000 +
        fractionToMs(frac);
      lines.push({ timeMs: ms, text });
    }
  }

  return lines.sort((a, b) => a.timeMs - b.timeMs);
}

/** True when a LRCLIB record has non-empty synced (LRC) lyrics. */
function hasSyncedLyrics(record) {
  return typeof record?.syncedLyrics === 'string' && record.syncedLyrics.length > 0;
}

// ── Text filter ───────────────────────────────────────────────────────────────

// The n-word with a soft "a" or a hard "r", including plurals and slang forms.
const N_WORD = /\bn+i+g{2,}[ae]h?r?[sz]?\b/gi;

/** Replace each letter of the n-word (soft "a" and hard "r" forms) with "*". */
export function censorText(text) {
  return text.replace(N_WORD, (match) => '*'.repeat(match.length));
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Search LRCLIB for a synced match when the exact /get lookup fails.
 * Returns the best result with syncedLyrics, or null.
 */
async function searchLyrics(trackName, artistName, durationMs) {
  const params = new URLSearchParams({
    track_name: trackName,
    artist_name: artistName,
  });

  const res = await fetch(`${BASE_URL}/search?${params}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  // Throw on HTTP errors (429, 5xx, …) so the caller does not cache this
  // as a final "not found" — it should retry later.
  if (!res.ok) throw new Error(`LRCLIB search HTTP ${res.status}`);

  const results = await res.json();
  if (!Array.isArray(results)) return null;

  const withSynced = results.filter(
    (r) => typeof r?.syncedLyrics === 'string' && r.syncedLyrics.length > 0
  );
  if (withSynced.length === 0) return null;

  if (durationMs > 0) {
    const targetSec = durationMs / 1000;
    withSynced.sort(
      (a, b) => Math.abs((a.duration ?? 0) - targetSec) - Math.abs((b.duration ?? 0) - targetSec)
    );
    // Reject matches whose length differs too much (wrong version of the song).
    if (Math.abs((withSynced[0].duration ?? 0) - targetSec) > 10) return null;
  }

  return withSynced[0];
}

/**
 * Fetch and parse synced lyrics from LRCLIB (free, no key needed).
 * Returns an array of { timeMs, text } or null if not found.
 *
 * @param {string} trackId    Spotify/synthetic track ID (for caching only)
 * @param {string} trackName
 * @param {string} artistName
 * @param {string} albumName
 * @param {number} durationMs
 * @returns {Promise<Array<{timeMs: number, text: string}>|null>}
 */
export async function getLyrics(trackId, trackName, artistName, albumName = '', durationMs = 0) {
  if (cache.has(trackId)) {
    return cache.get(trackId);
  }

  try {
    const params = new URLSearchParams({
      track_name: trackName,
      artist_name: artistName,
    });
    if (albumName) params.set('album_name', albumName);
    if (durationMs > 0) params.set('duration', Math.round(durationMs / 1000).toString());

    const res = await fetch(`${BASE_URL}/get?${params}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    let data = null;

    if (res.status === 404) {
      // Exact lookup failed (album or duration can differ slightly) — try search.
      data = await searchLyrics(trackName, artistName, durationMs);
    } else if (!res.ok) {
      throw new Error(`LRCLIB HTTP ${res.status}`);
    } else {
      data = await res.json();
      // The exact match can be a plain-lyrics-only record while another
      // LRCLIB entry for the same song has synced lyrics — search for one.
      if (!hasSyncedLyrics(data)) {
        data = await searchLyrics(trackName, artistName, durationMs);
      }
    }

    if (!hasSyncedLyrics(data)) {
      console.log(`[Lyrics] No synced lyrics on LRCLIB for "${trackName}" by ${artistName}`);
      cacheSet(trackId, null);
      return null;
    }

    const lines = parseLRC(data.syncedLyrics);

    if (lines.length === 0) {
      console.log(`[Lyrics] Synced lyrics for "${trackName}" had no usable lines`);
      cacheSet(trackId, null);
      return null;
    }

    console.log(`[Lyrics] Loaded ${lines.length} synced lines for "${trackName}"`);
    cacheSet(trackId, lines);
    return lines;
  } catch (err) {
    console.error(`[Lyrics] Error:`, err.message);
    // Do not cache transient failures — the app will retry shortly.
    return null;
  }
}
