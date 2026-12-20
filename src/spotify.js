import { spawn } from 'child_process';

// ── Latency notes ─────────────────────────────────────────────────────────────
//
// The old code started a new powershell.exe for every poll (~0.5–1s startup
// each time). Now one long-lived PowerShell process watches SMTC and prints
// a JSON line every SNAPSHOT_INTERVAL_MS. Node only reads the latest snapshot,
// so track changes, seeks and pauses are seen within ~200–300ms.

const SNAPSHOT_INTERVAL_MS = 200;
const STALE_AFTER_MS = 2_000;
const FIRST_SNAPSHOT_TIMEOUT_MS = 8_000;
const RESTART_DELAY_MS = 1_000;

// ── PowerShell watcher script ─────────────────────────────────────────────────
//
// Uses Windows System Media Transport Controls to read currently playing media.
// No Spotify API, no Premium required.
//
// The AsTask bridge is required to properly await WinRT IAsyncOperation in
// a console/non-UI thread (simple .GetResults() polling causes timeouts).
//
const PS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
    })[0]

function Await($WinRtTask, $ResultType) {
    $specific = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $specific.Invoke($null, @($WinRtTask))
    $task.Wait(-1) | Out-Null
    return $task.Result
}

[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]

$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

while ($true) {
    $line = $null
    try {
        # Prefer Spotify session; fall back to whatever is currently active
        $session = $null
        foreach ($s in $mgr.GetSessions()) {
            if ($s.SourceAppUserModelId -like '*Spotify*') {
                $session = $s
                break
            }
        }
        if ($null -eq $session) { $session = $mgr.GetCurrentSession() }

        if ($null -eq $session) {
            $line = '{}'
        } else {
            $props = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
            $pb = $session.GetPlaybackInfo()
            $tl = $session.GetTimelineProperties()

            $result = [pscustomobject]@{
                title         = [string]$props.Title
                artist        = [string]$props.Artist
                albumTitle    = [string]$props.AlbumTitle
                isPlaying     = ($pb.PlaybackStatus.ToString() -eq 'Playing')
                positionMs    = [long]$tl.Position.TotalMilliseconds
                durationMs    = [long]$tl.EndTime.TotalMilliseconds
                lastUpdatedMs = $tl.LastUpdatedTime.ToUnixTimeMilliseconds()
                sourceApp     = [string]$session.SourceAppUserModelId
            }
            $line = $result | ConvertTo-Json -Compress
        }
    } catch {
        # Transient SMTC error — skip this tick
        $line = $null
    }

    if ($null -ne $line) {
        try {
            [Console]::Out.WriteLine($line)
            [Console]::Out.Flush()
        } catch {
            # stdout closed — the Node process is gone
            exit
        }
    }

    Start-Sleep -Milliseconds ${SNAPSHOT_INTERVAL_MS}
}
`.trim();

// ── Encode as Base64-UTF16LE for -EncodedCommand ──────────────────────────────
const ENCODED_SCRIPT = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');

// ── Watcher process management ────────────────────────────────────────────────

let watcher = null;
let stopped = false;
let restartTimer = null;
let lastStderr = '';
let latestSnapshot = null; // { data, receivedAt }
const snapshotWaiters = [];

function handleLine(line) {
  let data;
  try {
    data = JSON.parse(line);
  } catch {
    return; // ignore non-JSON output
  }

  latestSnapshot = { data, receivedAt: Date.now() };
  while (snapshotWaiters.length > 0) {
    snapshotWaiters.shift()(latestSnapshot);
  }
}

function scheduleRestart() {
  if (stopped || restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    startWatcher();
  }, RESTART_DELAY_MS);
}

function startWatcher() {
  if (watcher || stopped) return;

  const child = spawn('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    ENCODED_SCRIPT,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  watcher = child;
  lastStderr = '';

  // Force UTF-8 so Vietnamese/non-ASCII titles are read correctly
  child.stdout.setEncoding('utf8');
  let buffer = '';

  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) handleLine(line);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    const msg = d.trim();
    if (msg) lastStderr = msg;
  });

  child.on('error', (err) => {
    console.error(`[SMTC] Watcher failed to start: ${err.message}`);
    if (watcher === child) watcher = null;
    scheduleRestart();
  });

  child.on('close', (code) => {
    if (watcher !== child) return;
    watcher = null;
    if (!stopped) {
      console.error(`[SMTC] Watcher exited${code ? ` (${code})` : ''}${lastStderr ? `: ${lastStderr}` : ''}. Restarting…`);
      scheduleRestart();
    }
  });
}

function restartWatcher() {
  if (watcher) {
    const child = watcher;
    watcher = null;
    try { child.kill(); } catch {}
  }
  latestSnapshot = null;
  scheduleRestart();
}

function waitForSnapshot() {
  if (latestSnapshot) return Promise.resolve(latestSnapshot);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const i = snapshotWaiters.indexOf(waiter);
      if (i !== -1) snapshotWaiters.splice(i, 1);
      resolve(null);
    }, FIRST_SNAPSHOT_TIMEOUT_MS);

    const waiter = (snap) => {
      clearTimeout(timer);
      resolve(snap);
    };
    snapshotWaiters.push(waiter);
  });
}

/** Stop the background watcher process. */
export function stopWatcher() {
  stopped = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (watcher) {
    const child = watcher;
    watcher = null;
    try { child.kill(); } catch {}
  }
}

// Make sure the PowerShell process does not outlive this app.
process.on('exit', stopWatcher);

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Synthetic stable track ID from title + artist.
 * Used for change detection and lyrics caching.
 */
function makeTrackId(title, artist) {
  return `${title}::${artist}`.toLowerCase().replace(/\s+/g, '-');
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns the currently playing track from Windows SMTC,
 * or null if nothing is playing / no media session found.
 *
 * @returns {Promise<{
 *   isPlaying: boolean,
 *   trackId: string,
 *   trackName: string,
 *   artistName: string,
 *   albumName: string,
 *   progressMs: number,
 *   durationMs: number,
 *   albumArtUrl: string,
 * }|null>}
 */
export async function getCurrentTrack() {
  startWatcher();

  const now = Date.now();

  // Watcher stopped answering — restart it and skip this poll.
  if (latestSnapshot && now - latestSnapshot.receivedAt > STALE_AFTER_MS) {
    console.warn('[SMTC] Snapshot is stale. Restarting watcher…');
    restartWatcher();
    return null;
  }

  const snap = latestSnapshot ?? await waitForSnapshot();
  if (!snap) return null;

  const { data } = snap;

  // Empty object = no active session
  if (!data?.title) return null;

  const calcNow = Date.now();
  const positionMs = Number.isFinite(data.positionMs) ? Math.max(0, data.positionMs) : 0;
  const durationMs = Number.isFinite(data.durationMs) && data.durationMs > 0 ? data.durationMs : 0;

  // Adjust position for time elapsed since SMTC last reported it.
  // Ignore a missing or nonsensical LastUpdatedTime (some players leave the
  // default 1601 date). A negative value would push the position to the end.
  const lastUpdatedMs = Number(data.lastUpdatedMs) || 0;
  const ageMs = lastUpdatedMs > 0 && lastUpdatedMs <= calcNow + 5_000
    ? Math.max(0, calcNow - lastUpdatedMs)
    : 0;
  const rawProgress = data.isPlaying ? positionMs + ageMs : positionMs;

  let progressMs = Math.max(0, rawProgress);
  // Only clamp to the duration when SMTC actually reports one.
  if (durationMs > 0) progressMs = Math.min(progressMs, durationMs);

  return {
    isPlaying: !!data.isPlaying,
    trackId: makeTrackId(data.title, data.artist),
    trackName: data.title,
    artistName: data.artist,
    albumName: data.albumTitle || '',
    progressMs,
    durationMs,
    albumArtUrl: '',
  };
}
