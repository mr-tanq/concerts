// Spotify Web API with PKCE sign-in through the browser and a one-shot local
// callback on 127.0.0.1 (no client secret, nothing to configure for the user).
import http from 'node:http';
import { shell } from 'electron';
import { challenge, newVerifier } from './logic/pkce.js';
import { load, save, saveSecret, readSecret } from './store.js';

export const BUILTIN_CLIENT_ID = '248338bff54043b2971c52aa62ab76aa'; // the "Yoda" Spotify app
export const PORT = 43021;
export const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPES = 'user-library-read user-top-read user-read-playback-state user-read-currently-playing user-modify-playback-state';
const API = 'https://api.spotify.com/v1';

const clientId = () => load().spotifyClientId || BUILTIN_CLIENT_ID;

export function isConnected() {
  if (!readSecret('spRefresh')) return false;
  if (load().spotifyClientUsed !== clientId()) { disconnect(); return false; }
  return true;
}

export function disconnect() {
  saveSecret('spRefresh', null); saveSecret('spAccess', null);
  save({ spotifyExpires: 0, spotifyUser: null, spotifyClientUsed: null });
}

const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:system-ui;background:#FFF4E6;color:#3B2416;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><div style="font-size:64px">🐾</div><h1>${title}</h1><p>${body}</p></div></body>`;

let server = null;

/** Opens Spotify's sign-in page in the browser; resolves with the display name, or rejects with a plain-words reason. */
export function connect() {
  return new Promise((resolve, reject) => {
    if (server) { try { server.close(); } catch {} }
    const verifier = newVerifier();
    const state = Math.random().toString(36).slice(2);
    const timer = setTimeout(() => { finish(); reject(new Error('Spotify sign-in timed out. Try again.')); }, 5 * 60_000);
    const finish = () => { clearTimeout(timer); try { server?.close(); } catch {} server = null; };
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const err = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const reply = (ok, msg) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page(ok ? 'Spotify connected!' : 'Not connected', msg)); };
      try {
        if (err) throw new Error(err === 'access_denied' ? 'You tapped Cancel on Spotify\'s page. Click Connect Spotify again and choose Agree.' : `Spotify said: ${err}`);
        if (!code || url.searchParams.get('state') !== state) throw new Error('Sign-in expired, please try again.');
        const tok = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: clientId(), code_verifier: verifier });
        saveTokens(tok);
        const me = await api('GET', '/me', null, true);
        if (me.status === 403) {
          disconnect();
          throw new Error('Spotify hasn\'t approved this account for Yoda yet. Ask the person who gave you the app to add your Spotify email (developer.spotify.com → Yoda → User Management), then try again.');
        }
        const j = await me.json();
        const name = j.display_name || j.id;
        save({ spotifyUser: name, spotifyClientUsed: clientId() });
        reply(true, `Hi ${name}! You can close this tab — Yoda is ready. 🎵`);
        finish(); resolve(name);
      } catch (e) {
        reply(false, e.message);
        finish(); reject(e);
      }
    });
    server.on('error', e => { finish(); reject(new Error(`Couldn't start the sign-in (${e.code}). Close other copies of Yoda and try again.`)); });
    server.listen(PORT, '127.0.0.1', () => {
      const q = new URLSearchParams({
        client_id: clientId(), response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES, state,
        code_challenge_method: 'S256', code_challenge: challenge(verifier),
      });
      shell.openExternal('https://accounts.spotify.com/authorize?' + q);
    });
  });
}

function saveTokens(t) {
  saveSecret('spAccess', t.access_token);
  if (t.refresh_token) saveSecret('spRefresh', t.refresh_token);
  save({ spotifyExpires: Date.now() + (t.expires_in || 3600) * 1000 });
}

async function tokenRequest(form) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form),
  });
  const text = await r.text();
  if (!r.ok) {
    if (r.status === 400 && text.includes('invalid_grant')) disconnect();
    throw new Error(`Spotify sign-in failed (${r.status})`);
  }
  return JSON.parse(text);
}

async function accessToken() {
  const a = readSecret('spAccess');
  if (a && Date.now() < (load().spotifyExpires || 0) - 60_000) return a;
  const refresh = readSecret('spRefresh');
  if (!refresh) throw new Error('Connect Spotify in Settings first.');
  saveTokens(await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId() }));
  return readSecret('spAccess');
}

async function api(method, p, body, raw = false) {
  const r = await fetch(API + p, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (raw) return r;
  if (r.status === 401) { disconnect(); throw new Error('Spotify signed me out. Connect again in Settings.'); }
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`Spotify error (${r.status})`);
  return r.json();
}

/** {title, artist, playing, device} of what the account is playing anywhere, or null. */
export async function nowPlaying() {
  const j = await api('GET', '/me/player?additional_types=track,episode');
  const item = j?.item;
  if (!item) return null;
  const artist = item.artists?.map(a => a.name).join(', ') || item.show?.name || null;
  return { title: item.name, artist, playing: !!j.is_playing, device: j.device?.name || null };
}

const trackOf = o => ({ uri: o.uri, name: o.name, artists: (o.artists || []).map(a => a.name).join(', ') });

async function randomFavorite() {
  const first = await api('GET', '/me/tracks?limit=1');
  if (first?.total > 0) {
    const page = await api('GET', `/me/tracks?limit=1&offset=${Math.floor(Math.random() * first.total)}`);
    if (page?.items?.[0]?.track) return trackOf(page.items[0].track);
  }
  const top = await api('GET', '/me/top/tracks?limit=50&time_range=medium_term');
  if (!top?.items?.length) throw new Error('You have no Liked Songs yet — heart a few in Spotify!');
  return trackOf(top.items[Math.floor(Math.random() * top.items.length)]);
}

async function pickDevice() {
  const j = await api('GET', '/me/player/devices');
  const d = (j?.devices || []).filter(x => !x.is_restricted);
  return (d.find(x => x.is_active) || d.find(x => x.type === 'Computer') || d[0])?.id || null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Plays a random Liked Song: {status: 'playing'|'opened', track}. */
export async function playRandomFavorite() {
  const track = await randomFavorite();
  let device = await pickDevice();
  let opened = false;
  if (!device) {
    shell.openExternal(track.uri); // wakes the Spotify app (or the web player)
    opened = true;
    for (let i = 0; i < 6 && !device; i++) { await sleep(1500); device = await pickDevice(); }
    if (!device) return { status: 'opened', track };
  }
  const r = await api('PUT', `/me/player/play?device_id=${encodeURIComponent(device)}`, { uris: [track.uri] }, true);
  if (r.ok || r.status === 204 || r.status === 202) return { status: 'playing', track };
  if (!opened) shell.openExternal(track.uri); // Spotify Free can't be remote-controlled
  return { status: 'opened', track };
}
