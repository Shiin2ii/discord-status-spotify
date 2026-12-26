import { randomUUID, randomBytes } from 'node:crypto';

// ── Discord browser identity ──────────────────────────────────────────────────
//
// Discord now ties a user token to the browser that created it. If API requests
// look like a different client (wrong User-Agent, client hints, X-Super-Properties
// or missing cookies), Discord signs the token out within seconds (401).
//
// The setup page runs in the user's real browser, so we capture that browser's
// headers there and replay the same identity on every Discord request:
//   - User-Agent + Sec-CH-UA* exactly as the browser sends them
//   - X-Super-Properties built from those values, the current Discord build
//     number and the 19 keys of the official web client
//   - login-page cookies (__dcfduid, __sdcfduid, ...)
//   - build number / cookies / heartbeat id refreshed every 30 minutes

const SITE = 'https://discord.com';
const LOGIN_URL = `${SITE}/login`;
const APP_URL = `${SITE}/app`;

const FALLBACK_BUILD_NUMBER = 698700;
const REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const FAILED_REFRESH_RETRY_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;

// Client-mod detection bits from https://docs.discord.food/reference#launch-signature
const LAUNCH_SIGNATURE_MASK = (0x0080101008100800n << 64n) | 0x2081004001000800n;

// ── Capture ───────────────────────────────────────────────────────────────────

function cleanHeader(value) {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value !== 'string') return '';
  return value.trim();
}

/**
 * Build the browser identity saved with the token, from the setup request
 * headers (and navigator.userAgentData as a fallback for client hints).
 * Returns null when the browser sent no User-Agent.
 */
export function captureBrowserIdentity(headers = {}, hints = {}) {
  const userAgent = cleanHeader(headers['user-agent']);
  if (!userAgent) return null;

  let secChUa = cleanHeader(headers['sec-ch-ua']);
  if (!secChUa && Array.isArray(hints?.brands) && hints.brands.length > 0) {
    secChUa = hints.brands
      .filter((b) => b && typeof b.brand === 'string')
      .map((b) => `"${b.brand.replace(/"/g, '')}";v="${String(b.version ?? '').replace(/"/g, '')}"`)
      .join(', ');
  }

  let secChUaMobile = cleanHeader(headers['sec-ch-ua-mobile']);
  if (!secChUaMobile && typeof hints?.mobile === 'boolean') {
    secChUaMobile = hints.mobile ? '?1' : '?0';
  }

  let secChUaPlatform = cleanHeader(headers['sec-ch-ua-platform']);
  if (!secChUaPlatform && typeof hints?.platform === 'string' && hints.platform) {
    secChUaPlatform = `"${hints.platform.replace(/"/g, '')}"`;
  }

  let acceptLanguage = cleanHeader(headers['accept-language']);
  if (!acceptLanguage && typeof hints?.language === 'string') {
    acceptLanguage = hints.language;
  }

  return {
    userAgent,
    acceptLanguage: acceptLanguage || 'en-US,en;q=0.9',
    secChUa: secChUa || null,
    secChUaMobile: secChUaMobile || null,
    secChUaPlatform: secChUaPlatform || null,
  };
}

// ── Super properties ──────────────────────────────────────────────────────────

function detectBrowser(identity) {
  const ua = identity.userAgent || '';
  const chUa = identity.secChUa || '';

  if (/Firefox\//i.test(ua)) {
    const version = ua.match(/Firefox\/([\d.]+)/i)?.[1] || '';
    return { browser: 'Firefox', browserVersion: version };
  }

  if (/OPR\//.test(ua) || /"Opera"/i.test(chUa)) {
    const major = ua.match(/OPR\/(\d+)/)?.[1] || ua.match(/Chrome\/(\d+)/i)?.[1];
    return { browser: 'Opera', browserVersion: major ? `${major}.0.0.0` : '' };
  }

  if (/Chrome\//i.test(ua) || /Chromium\//i.test(ua) || chUa) {
    // Discord's web client reports Chromium-based browsers (Chrome, Brave, Edge) as Chrome.
    const major = ua.match(/Chrome\/(\d+)/i)?.[1] || ua.match(/Chromium\/(\d+)/i)?.[1];
    return { browser: 'Chrome', browserVersion: major ? `${major}.0.0.0` : '' };
  }

  if (/Safari\//.test(ua) && /Version\//.test(ua)) {
    const version = ua.match(/Version\/([\d.]+)/)?.[1] || '';
    return { browser: 'Safari', browserVersion: version };
  }

  return { browser: 'Chrome', browserVersion: '' };
}

function detectOs(identity) {
  const ua = identity.userAgent || '';
  const platform = (identity.secChUaPlatform || '').replace(/"/g, '');

  if (/Android/i.test(ua)) {
    const version = ua.match(/Android\s+([\d.]+)/i)?.[1] || '';
    return { os: 'Android', osVersion: version };
  }

  if (/iPhone|iPad|iPod/i.test(ua)) {
    const version = ua.match(/OS (\d+[_.]\d+(?:[_.]\d+)?)/)?.[1]?.replace(/_/g, '.') || '';
    return { os: 'iOS', osVersion: version };
  }

  if (/Mac OS X|Macintosh/i.test(ua) || platform === 'macOS') {
    const version = ua.match(/Mac OS X (\d+[_.]\d+(?:[_.]\d+)?)/)?.[1]?.replace(/_/g, '.') || '10.15.7';
    return { os: 'Mac OS X', osVersion: version };
  }

  if (/Linux|X11|CrOS/i.test(ua) || platform === 'Linux' || platform === 'Chrome OS') {
    return { os: 'Linux', osVersion: '' };
  }

  return { os: 'Windows', osVersion: '10' };
}

function localeFromAcceptLanguage(value) {
  const first = String(value || '').split(',')[0].split(';')[0].trim();
  return first ? first.replace(/_/g, '-') : 'en-US';
}

function generateLaunchSignature() {
  const bytes = randomBytes(16);
  let value = BigInt(`0x${bytes.toString('hex')}`);
  value &= ~LAUNCH_SIGNATURE_MASK;
  const hex = value.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function buildSuperProperties(identity, session) {
  const { browser, browserVersion } = detectBrowser(identity);
  const { os, osVersion } = detectOs(identity);

  return {
    os,
    browser,
    device: '',
    system_locale: localeFromAcceptLanguage(identity.acceptLanguage),
    has_client_mods: false,
    browser_user_agent: identity.userAgent,
    browser_version: browserVersion,
    os_version: osVersion,
    referrer: '',
    referring_domain: '',
    referrer_current: '',
    referring_domain_current: '',
    release_channel: 'stable',
    client_build_number: session.buildNumber,
    client_event_source: null,
    client_launch_id: session.launchId,
    launch_signature: session.launchSignature,
    client_heartbeat_session_id: session.heartbeatId,
    client_app_state: 'unfocused',
  };
}

// ── Session state (build number, cookies, heartbeat) ─────────────────────────

let state = null;
let refreshPromise = null;

function ensureState(identity) {
  const key = JSON.stringify(identity);

  if (!state || state.key !== key) {
    state = {
      key,
      launchId: randomUUID(),
      launchSignature: generateLaunchSignature(),
      heartbeatId: randomUUID(),
      heartbeatSetAt: Date.now(),
      buildNumber: FALLBACK_BUILD_NUMBER,
      cookies: '',
      refreshedAt: 0,
    };
  }

  if (Date.now() - state.heartbeatSetAt > REFRESH_INTERVAL_MS) {
    state.heartbeatId = randomUUID();
    state.heartbeatSetAt = Date.now();
  }

  return state;
}

/** Clear cached build number / cookies / heartbeat (e.g. after a 401). */
export function invalidateDiscordSession() {
  if (!state) return;
  state.refreshedAt = 0;
  state.heartbeatId = randomUUID();
  state.heartbeatSetAt = Date.now();
}

function pageHeaders(identity) {
  const headers = {
    'User-Agent': identity.userAgent,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': identity.acceptLanguage || 'en-US,en;q=0.9',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
  };
  if (identity.secChUa) headers['Sec-CH-UA'] = identity.secChUa;
  if (identity.secChUaMobile) headers['Sec-CH-UA-Mobile'] = identity.secChUaMobile;
  if (identity.secChUaPlatform) headers['Sec-CH-UA-Platform'] = identity.secChUaPlatform;
  return headers;
}

function collectCookies(res) {
  const headers = res.headers;
  let raw = [];

  if (typeof headers.getSetCookie === 'function') {
    raw = headers.getSetCookie();
  } else {
    const joined = headers.get('set-cookie');
    if (joined) raw = joined.split(/,(?=\s*[^;,=\s]+=)/);
  }

  const jar = new Map();
  for (const line of raw) {
    const parts = String(line).split(';');
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    const expired = parts.slice(1).some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
    if (!value || expired) jar.delete(name);
    else jar.set(name, value);
  }

  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function parseBuildNumber(html) {
  const match = String(html).match(/"BUILD_NUMBER"\s*:\s*"(\d+)"/);
  if (!match) return null;
  const build = parseInt(match[1], 10);
  return build > 0 ? build : null;
}

async function fetchSessionInfo(identity) {
  const info = { buildNumber: null, cookies: '' };

  try {
    const res = await fetch(LOGIN_URL, {
      headers: pageHeaders(identity),
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    info.cookies = collectCookies(res);
    if (res.ok) {
      info.buildNumber = parseBuildNumber(await res.text());
    }
  } catch (err) {
    console.warn(`[Identity] Could not load Discord login page: ${err.message}`);
  }

  if (!info.buildNumber) {
    try {
      const res = await fetch(APP_URL, {
        headers: pageHeaders(identity),
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.ok) info.buildNumber = parseBuildNumber(await res.text());
    } catch {
      // Keep the fallback build number.
    }
  }

  return info;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns the headers for a Discord REST request that match the browser the
 * token came from. Refreshes build number, cookies and heartbeat id when stale.
 *
 * @param {object} identity  Value returned by captureBrowserIdentity()
 * @param {string} token     Discord user token
 * @returns {Promise<Record<string, string>>}
 */
export async function getDiscordHeaders(identity, token) {
  if (!identity || !identity.userAgent) {
    throw new Error('Missing browser identity');
  }

  const session = ensureState(identity);

  if (!session.refreshedAt || Date.now() - session.refreshedAt >= REFRESH_INTERVAL_MS) {
    if (!refreshPromise) {
      const p = fetchSessionInfo(identity)
        .then((info) => {
          if (state && state.key === session.key) {
            if (info.buildNumber) session.buildNumber = info.buildNumber;
            if (info.cookies) session.cookies = info.cookies;
            session.refreshedAt = Date.now() - (info.buildNumber ? 0 : (REFRESH_INTERVAL_MS - FAILED_REFRESH_RETRY_MS));
          }
        })
        .catch(() => {
          session.refreshedAt = Date.now() - (REFRESH_INTERVAL_MS - FAILED_REFRESH_RETRY_MS);
        })
        .finally(() => {
          if (refreshPromise === p) refreshPromise = null;
        });
      refreshPromise = p;
    }
    await refreshPromise;
  }

  const superProperties = buildSuperProperties(identity, session);
  const encoded = Buffer.from(JSON.stringify(superProperties), 'utf8').toString('base64');

  const headers = {
    'User-Agent': identity.userAgent,
    'Accept': '*/*',
    'Accept-Language': identity.acceptLanguage || 'en-US,en;q=0.9',
    'Origin': SITE,
    'Referer': `${SITE}/channels/@me`,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'X-Super-Properties': encoded,
    'X-Discord-Locale': superProperties.system_locale,
    'X-Debug-Options': 'bugReporterEnabled',
  };

  if (token) headers.Authorization = token;

  if (identity.secChUa) {
    headers['Sec-CH-UA'] = identity.secChUa;
    headers['Priority'] = 'u=0, i';
  }
  if (identity.secChUaMobile) headers['Sec-CH-UA-Mobile'] = identity.secChUaMobile;
  if (identity.secChUaPlatform) headers['Sec-CH-UA-Platform'] = identity.secChUaPlatform;
  if (session.cookies) headers.Cookie = session.cookies;

  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone && /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(timeZone)) {
      headers['X-Discord-Timezone'] = timeZone;
    }
  } catch {}

  return headers;
}

// Exposed for tests / debugging.
export const _internals = { generateLaunchSignature, LAUNCH_SIGNATURE_MASK };
