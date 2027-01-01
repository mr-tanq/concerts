// Settings kept in the user's app-data folder. The Spotify sign-in is encrypted
// with Windows' own protection (DPAPI via Electron safeStorage) when available.
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const file = () => path.join(app.getPath('userData'), 'settings.json');

const defaults = {
  skin: 'yoda',
  size: 110,              // pet height in px
  wholeScreen: false,     // false = walk along the bottom (above the taskbar)
  danceToMusic: true,
  meetingAlerts: true,
  icalUrl: '',
  startWithWindows: true,
  spotifyClientId: '',    // empty = the built-in "Yoda" Spotify app
  announced: [],
};

let cache = null;

export function load() {
  if (cache) return cache;
  try { cache = { ...defaults, ...JSON.parse(fs.readFileSync(file(), 'utf8')) }; } catch { cache = { ...defaults }; }
  return cache;
}

export function save(patch) {
  cache = { ...load(), ...patch };
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
  return cache;
}

/** Secrets (Spotify tokens): encrypted on disk where the OS supports it. */
export function saveSecret(name, value) {
  const s = load();
  const secrets = { ...(s.secrets || {}) };
  if (value == null) delete secrets[name];
  else if (safeStorage.isEncryptionAvailable()) secrets[name] = 'enc:' + safeStorage.encryptString(value).toString('base64');
  else secrets[name] = 'raw:' + value;
  save({ secrets });
}

export function readSecret(name) {
  const v = load().secrets?.[name];
  if (!v) return null;
  try {
    if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    if (v.startsWith('raw:')) return v.slice(4);
  } catch { /* unreadable (e.g. copied from another PC) */ }
  return null;
}
