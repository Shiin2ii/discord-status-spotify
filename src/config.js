import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const CONFIG_DIR = join(
  process.env.APPDATA || join(homedir(), '.config'),
  'discord-lyrics-status'
);
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

let _cache = null;

function read() {
  if (_cache) return _cache;
  try {
    if (existsSync(CONFIG_FILE)) {
      _cache = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
      return _cache;
    }
  } catch {}
  return {};
}

/**
 * Returns the Discord user token.
 * Priority: token saved from setup → env var.
 * (The saved token comes with the browser identity it belongs to.)
 */
export function getToken() {
  return read().userToken || process.env.DISCORD_USER_TOKEN || null;
}

/**
 * Returns the browser identity saved by setup (User-Agent, client hints, ...),
 * or null if setup has not been completed yet.
 */
export function getBrowserIdentity() {
  return read().browserIdentity || null;
}

/**
 * Remove the saved token and browser identity from AppData.
 */
export function clearToken() {
  _cache = null;
  // Drop the env token for this process too. Otherwise --reset and re-setup
  // after an expired token would keep using the old env value.
  delete process.env.DISCORD_USER_TOKEN;
  try {
    if (existsSync(CONFIG_FILE)) {
      const updated = { ...read() };
      delete updated.userToken;
      delete updated.browserIdentity;
      writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf8');
      _cache = updated;
    }
  } catch {
    _cache = null;
  }
  console.log('[Config] Token cleared.');
}

/**
 * Persist a new token and the browser identity it came from to AppData.
 */
export function saveToken(token, browserIdentity = null) {
  _cache = null;
  mkdirSync(CONFIG_DIR, { recursive: true });
  const updated = { ...read(), userToken: token };
  if (browserIdentity) updated.browserIdentity = browserIdentity;
  _cache = updated;
  writeFileSync(CONFIG_FILE, JSON.stringify(updated, null, 2), 'utf8');
  console.log(`[Config] Token saved to ${CONFIG_FILE}`);
}
