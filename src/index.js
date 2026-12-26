import 'dotenv/config';
import { getCurrentTrack, stopWatcher } from './spotify.js';
import { getLyrics, censorText } from './lyrics.js';
import { setCustomStatus, clearCustomStatus, onUnauthorized, waitForQueue, loadSavedStatus } from './status.js';
import { LyricScheduler } from './scheduler.js';
import { getToken, clearToken, getBrowserIdentity } from './config.js';
import { runSetup } from './setup.js';

const POLL_INTERVAL_MS = 250;
const SEEK_THRESHOLD_MS = 1_000;
const LYRICS_RETRY_MS = 10_000;

// ── State ─────────────────────────────────────────────────────────────────────

let currentTrackId = null;
let scheduler = null;
let lastProgressMs = 0;
let lastPollTime = 0;
let lyricsRetryAt = 0;
let lyricsLoading = false;
let trackGeneration = 0;
let pollInFlight = false;

// ── Helpers ───────────────────────────────────────────────────────────────────

function stopScheduler() {
  // Invalidate any lyrics download that is still in flight.
  trackGeneration++;
  lyricsLoading = false;
  if (scheduler) {
    scheduler.stop();
    scheduler = null;
  }
}

// ── Lyric change handler ──────────────────────────────────────────────────────

async function onLineChange(line) {
  const text = censorText(line.text?.trim() || '');

  // Empty or prompt line: keep the last lyric on Discord. Restoring the user's
  // status here makes it flash between lyric lines.
  if (!text) return;

  const display = text.length >= 2 ? text : `${text} ♪`;

  console.log(`[Lyric] ${display}`);
  setCustomStatus(display);
}

// ── Load lyrics for a track (runs in the background) ─────────────────────────

async function loadLyrics(track) {
  const generation = trackGeneration;
  const requestedAt = Date.now();
  lyricsLoading = true;

  try {
    const lyrics = await getLyrics(track.trackId, track.trackName, track.artistName, track.albumName, track.durationMs);
    if (generation !== trackGeneration) return; // track changed or paused meanwhile

    if (!lyrics || lyrics.length === 0) {
      // No lyrics: keep the status empty (never show the track name).
      // Retry later — cached "not found" results are cheap, transient errors can recover.
      lyricsLoading = false;
      lyricsRetryAt = Date.now() + LYRICS_RETRY_MS;
      return;
    }

    // Re-read playback after the download so the first line starts on time,
    // and so a track that was paused meanwhile does not start a scheduler.
    const fresh = await getCurrentTrack();
    if (generation !== trackGeneration) return;

    lyricsLoading = false;

    if (fresh && (!fresh.isPlaying || fresh.trackId !== track.trackId)) {
      return;
    }

    let progressMs;
    if (fresh) {
      progressMs = fresh.progressMs;
    } else {
      // Snapshot unavailable (watcher restarting) — estimate from the old position.
      progressMs = track.progressMs + (Date.now() - requestedAt);
      if (track.durationMs > 0) progressMs = Math.min(progressMs, track.durationMs);
    }

    if (scheduler) {
      scheduler.stop();
      scheduler = null;
    }
    scheduler = new LyricScheduler(lyrics, onLineChange);
    scheduler.start(progressMs);
    lyricsRetryAt = 0;
  } catch (err) {
    if (generation === trackGeneration) {
      lyricsLoading = false;
      lyricsRetryAt = Date.now() + LYRICS_RETRY_MS;
    }
    console.error('[Main] Lyrics load error:', err.message);
  }
}

// ── Poll loop ─────────────────────────────────────────────────────────────────

async function poll() {
  if (pollInFlight) return;
  pollInFlight = true;

  try {
    const track = await getCurrentTrack();
    const now = Date.now();

    // ── Nothing playing ──────────────────────────────────────────────────────
    if (!track || !track.isPlaying) {
      if (currentTrackId !== null) {
        console.log('[Main] Playback stopped or paused. Restoring your status.');
        stopScheduler();
        currentTrackId = null;
        lyricsRetryAt = 0;
        clearCustomStatus({ refresh: true });
      }

      lastPollTime = now;
      return;
    }

    // ── Track changed ────────────────────────────────────────────────────────
    if (track.trackId !== currentTrackId) {
      console.log(`[Main] Track changed → "${track.trackName}" by ${track.artistName}`);

      currentTrackId = track.trackId;
      stopScheduler();
      // Remove the previous track's lyric. The user's own status shows until a lyric plays.
      clearCustomStatus({ refresh: true });
      lyricsRetryAt = 0;
      void loadLyrics(track);
    }

    // ── Same track, no lyrics loaded yet — retry after a delay ───────────────
    else if (!scheduler && !lyricsLoading) {
      if (lyricsRetryAt > 0 && now >= lyricsRetryAt) {
        void loadLyrics(track);
      }
    }

    // ── Seek detection (same track, lyrics running) ──────────────────────────
    else if (scheduler && lastPollTime > 0) {
      const elapsed = now - lastPollTime;
      const expectedProgress = lastProgressMs + elapsed;
      const drift = Math.abs(track.progressMs - expectedProgress);

      if (drift > SEEK_THRESHOLD_MS) {
        console.log(
          `[Main] Seek detected (drift ${(drift / 1000).toFixed(1)}s). Resyncing scheduler.`
        );
        scheduler.restart(track.progressMs);
      }
    }

    lastProgressMs = track.progressMs;
    lastPollTime = now;
  } catch (err) {
    console.error('[Main] Poll error:', err.message);
    // Never crash — just log and continue
  } finally {
    pollInFlight = false;
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────

let pollInterval = null;

async function startPolling() {
  if (pollInterval) clearInterval(pollInterval);
  // Reset track state so next poll re-fetches everything fresh
  currentTrackId = null;
  lyricsRetryAt = 0;
  stopScheduler();
  await poll();
  pollInterval = setInterval(poll, POLL_INTERVAL_MS);
}

async function main() {
  console.log('🎵 Discord Lyrics Status starting…');

  // --reset flag: clear saved token and re-run setup
  if (process.argv.includes('--reset')) {
    console.log('[Setup] --reset: xóa token và mở lại trang thiết lập…');
    clearToken();
  }

  // Register 401 handler — stop everything, re-run setup, then resume
  onUnauthorized(async () => {
    // Stop polling immediately so no more requests fire during setup
    if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
    stopScheduler();
    currentTrackId = null;
    lyricsRetryAt = 0;

    console.log('\n[Setup] Token hết hạn. Mở trình duyệt để nhập token mới…');
    await runSetup();
    console.log('[Setup] ✓ Token mới đã lưu. Tiếp tục theo dõi nhạc.\n');
    await loadSavedStatus();
    await startPolling();
  });

  // First-run (or old config without browser identity) → open browser setup page
  if (!getToken() || !getBrowserIdentity()) {
    console.log('[Setup] Chưa có token hoặc thông tin trình duyệt. Đang mở trình duyệt để thiết lập…');
    await runSetup();
    console.log('[Setup] ✓ Thiết lập xong. Bắt đầu theo dõi nhạc.\n');
  } else {
    console.log('   Token: OK  |  Nhấn Ctrl+C để dừng.\n');
  }

  await loadSavedStatus();
  await startPolling();
}

// Handle graceful shutdown — wait for the status restore to finish before exiting
process.on('SIGINT', async () => {
  console.log('\n[Main] Shutting down…');
  if (pollInterval) clearInterval(pollInterval);
  stopScheduler();
  stopWatcher();
  clearCustomStatus();
  await waitForQueue(8_000);
  process.exit(0);
});

main().catch((err) => {
  console.error('[Main] Fatal error:', err.message);
  process.exit(1);
});
