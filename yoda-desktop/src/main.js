// Yoda for Windows: a transparent, click-through window over the whole work area
// (the screen above the taskbar) where the pet lives, plus a tray icon and a
// small settings window.
import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, shell, powerMonitor } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
globalThis.__http = http;
import { fileURLToPath } from 'node:url';
import { load, save } from './store.js';
import * as spotify from './spotify.js';
import { genreOf } from './genre.js';
import { occurrences, due, whenText } from './logic/calendar.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const asset = f => path.join(dir, '..', 'assets', f);
const SKINS = { yoda: { name: 'Yoda', he: 'she' }, koton: { name: 'Koton', he: 'he' } };

if (!app.requestSingleInstanceLock()) app.quit();

let pet = null;       // the pet window
let settingsWin = null;
let tray = null;
let hidden = false;
const petErrors = []; // page errors, reported by the automated check

function petWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  pet = new BrowserWindow({
    ...workArea,
    transparent: true, frame: false, resizable: false, movable: false, skipTaskbar: true,
    hasShadow: false, focusable: false, show: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(dir, 'preload.cjs'), sandbox: true, contextIsolation: true },
  });
  pet.setAlwaysOnTop(true, 'screen-saver');
  pet.setVisibleOnAllWorkspaces(true);
  pet.setIgnoreMouseEvents(true, { forward: true }); // clicks go through, except on the pet (see set-clickable)
  pet.webContents.on('console-message', (_e, level, msg) => { if (level >= 3) petErrors.push(msg); });
  pet.loadFile(path.join(dir, 'pet.html'));
  pet.once('ready-to-show', () => { if (!hidden) pet.showInactive(); });
  const fit = () => pet && !pet.isDestroyed() && pet.setBounds(screen.getPrimaryDisplay().workArea);
  screen.on('display-metrics-changed', fit);
  screen.on('display-added', fit);
  screen.on('display-removed', fit);
}

const send = (ch, data) => pet && !pet.isDestroyed() && pet.webContents.send(ch, data);

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 480, height: 720, title: 'Yoda — Settings', icon: asset('icon.png'), autoHideMenuBar: true,
    backgroundColor: '#FFF4E6',
    webPreferences: { preload: path.join(dir, 'preload.cjs'), sandbox: true, contextIsolation: true },
  });
  settingsWin.loadFile(path.join(dir, 'settings.html'));
}

function trayMenu() {
  const s = load();
  const name = SKINS[s.skin]?.name || 'Yoda';
  tray.setToolTip(`${name} 🐾`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: hidden ? `Show ${name}` : `Hide ${name}`, click: () => setHidden(!hidden) },
    { type: 'separator' },
    { label: 'Yoda', type: 'radio', checked: s.skin === 'yoda', click: () => setSkin('yoda') },
    { label: 'Koton', type: 'radio', checked: s.skin === 'koton', click: () => setSkin('koton') },
    { type: 'separator' },
    { label: 'Settings…', click: openSettings },
    { label: 'Start with Windows', type: 'checkbox', checked: s.startWithWindows, click: i => setAutoStart(i.checked) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function setHidden(h) {
  hidden = h;
  if (h) pet.hide(); else pet.showInactive();
  trayMenu();
}

function setSkin(skin) {
  save({ skin });
  send('settings', publicSettings());
  trayMenu();
}

function setAutoStart(on) {
  save({ startWithWindows: on });
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: on });
  trayMenu();
}

const publicSettings = () => {
  const s = load();
  return {
    skin: s.skin, skinName: SKINS[s.skin]?.name, he: SKINS[s.skin]?.he, size: s.size, wholeScreen: s.wholeScreen,
    danceToMusic: s.danceToMusic, meetingAlerts: s.meetingAlerts, icalUrl: s.icalUrl, startWithWindows: s.startWithWindows,
    spotifyConnected: spotify.isConnected(), spotifyUser: s.spotifyUser, spotifyClientId: s.spotifyClientId,
    redirectUri: spotify.REDIRECT_URI,
  };
};

// ---------------------------------------------------------------- music

let song = null;
let songKey = null;

async function pollMusic() {
  if (!spotify.isConnected()) { if (song) { song = null; send('music', null); } return; }
  try {
    const np = await spotify.nowPlaying();
    const key = np ? `${np.title}|${np.artist}` : null;
    if (key !== songKey) {
      songKey = key;
      song = np ? { ...np, genre: null, style: null } : null;
      send('music', song);
      if (np) {
        const g = await genreOf(np.artist, np.title);
        if (songKey === key) { song = { ...song, ...g }; send('music', song); }
      }
    } else if (song && np && song.playing !== np.playing) {
      song = { ...song, playing: np.playing };
      send('music', song);
    }
  } catch { /* offline or signed out: try again next time */ }
}

// ---------------------------------------------------------------- calendar

let events = [];
let calStatus = 'No calendar link yet.';

async function fetchCalendar() {
  const url = load().icalUrl?.trim();
  if (!url) { events = []; calStatus = 'No calendar link yet.'; return; }
  try {
    const r = await fetch(url.replace(/^webcal:/i, 'https:'));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const now = Date.now();
    events = occurrences(await r.text(), now - 10 * 60_000, now + 24 * 3600_000).filter(e => !e.allDay);
    const next = events.find(e => e.begin > now);
    const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    calStatus = `✓ Checked at ${clock(now)}. ` + (next ? `Next: ${next.title} at ${clock(next.begin)}` : 'No meetings in the next 24 hours.');
  } catch (e) {
    calStatus = `✗ Couldn't read the calendar: ${e.message}`;
  }
  settingsWin && !settingsWin.isDestroyed() && settingsWin.webContents.send('cal-status', calStatus);
}

function checkMeetings() {
  const s = load();
  if (!s.meetingAlerts || !events.length) return;
  const now = Date.now();
  const announced = new Set(s.announced || []);
  const d = due(events, now, announced);
  if (!d.length) return;
  save({ announced: [...announced].slice(-50).concat(d.map(e => e.key)) });
  const e = d[0];
  const clock = new Date(e.begin).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  send('meeting', { title: e.title, when: whenText(e.begin, now, clock), location: e.location });
}

function nextMeetingToday() {
  const now = Date.now();
  const e = events.find(x => x.begin > now && new Date(x.begin).toDateString() === new Date(now).toDateString());
  return e ? `📅 Next: ${e.title} at ${new Date(e.begin).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : null;
}

// ---------------------------------------------------------------- IPC

ipcMain.on('set-clickable', (_e, on) => pet && !pet.isDestroyed() && pet.setIgnoreMouseEvents(!on, { forward: true }));
ipcMain.handle('settings', () => publicSettings());
ipcMain.handle('save-settings', (_e, patch) => {
  const allowed = ['size', 'wholeScreen', 'danceToMusic', 'meetingAlerts', 'icalUrl', 'skin', 'spotifyClientId'];
  const clean = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => allowed.includes(k)));
  if ('spotifyClientId' in clean && clean.spotifyClientId !== load().spotifyClientId) spotify.disconnect();
  save(clean);
  if ('startWithWindows' in (patch || {})) setAutoStart(!!patch.startWithWindows);
  if ('icalUrl' in clean) fetchCalendar();
  send('settings', publicSettings());
  trayMenu();
  return publicSettings();
});
ipcMain.handle('spotify-connect', async () => {
  try { const name = await spotify.connect(); send('settings', publicSettings()); pollMusic(); return { ok: true, name }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('spotify-disconnect', () => { spotify.disconnect(); send('settings', publicSettings()); return publicSettings(); });
ipcMain.handle('play-favorite', async () => {
  try { return { ok: true, ...(await spotify.playRandomFavorite()) }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('music', () => song);
ipcMain.handle('sprites', () => fs.readdirSync(asset('sprites')).filter(f => f.endsWith('.png')).map(f => f.slice(0, -4)));
ipcMain.handle('cal-status', () => calStatus);
ipcMain.handle('test-meeting', () => {
  const now = Date.now();
  const e = events.find(x => x.begin > now);
  const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  send('meeting', e ? { title: e.title, when: whenText(e.begin, now, clock(e.begin)) + ' (test)', location: e.location }
    : { title: 'No meetings in the next 24 hours', when: '(this is a test)', location: null });
});
ipcMain.on('open-settings', openSettings);
ipcMain.on('open-calendar', () => shell.openExternal('https://calendar.google.com/'));
ipcMain.on('hide-pet', () => setHidden(true));

// ---------------------------------------------------------------- start

app.whenReady().then(() => {
  app.setAppUserModelId('com.yoda.desktop');
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: load().startWithWindows });
  petWindow();
  tray = new Tray(nativeImage.createFromPath(asset('icon.png')).resize({ width: 16, height: 16 }));
  tray.on('click', () => setHidden(!hidden));
  trayMenu();
  if (!spotify.isConnected() && !load().icalUrl) setTimeout(openSettings, 1500); // first run
  setInterval(pollMusic, 5000); pollMusic();
  setInterval(fetchCalendar, 5 * 60_000); fetchCalendar();
  setInterval(checkMeetings, 30_000);
  // Say hello after the PC was locked for a while.
  let lockedAt = 0;
  powerMonitor.on('lock-screen', () => { lockedAt = Date.now(); });
  powerMonitor.on('unlock-screen', () => {
    if (lockedAt && Date.now() - lockedAt > 20 * 60_000) send('greet', nextMeetingToday());
    lockedAt = 0;
  });
  powerMonitor.on('resume', () => { fetchCalendar(); pollMusic(); });
  // Automated check only (YODA_SMOKE=<folder>): checks + screenshots, then quit.
  if (process.env.YODA_SMOKE) setTimeout(() => smoke(process.env.YODA_SMOKE).finally(() => app.quit()), 2000);
});

async function smoke(outDir) {
  const out = { platform: process.platform, checks: {} };
  const ok = (k, v) => { out.checks[k] = v; };
  try {
    const { saveSecret, readSecret } = await import('./store.js');
    const { safeStorage } = await import('electron');
    ok('encryptionAvailable', safeStorage.isEncryptionAvailable());
    saveSecret('smoke', 'hello'); ok('secretRoundTrip', readSecret('smoke') === 'hello'); saveSecret('smoke', null);
  } catch (e) { ok('secretRoundTrip', 'ERROR ' + e.message); }
  ok('tray', !!tray && !tray.isDestroyed());
  ok('petWindow', { bounds: pet.getBounds(), workArea: screen.getPrimaryDisplay().workArea, visible: pet.isVisible(), alwaysOnTop: pet.isAlwaysOnTop() });
  ok('spotifyLoopback', await new Promise(res => {
    const srv = (http => http.createServer((_q, r) => r.end('ok')))(globalThis.__http);
    srv.on('error', e => res('ERROR ' + e.code));
    srv.listen(spotify.PORT, '127.0.0.1', async () => {
      try { const r = await fetch(spotify.REDIRECT_URI); res((await r.text()) === 'ok'); } catch (e) { res('ERROR ' + e.message); }
      srv.close();
    });
  }));
  openSettings();
  await new Promise(r => setTimeout(r, 3000));
  fs.writeFileSync(path.join(outDir, 'pet.png'), (await pet.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(outDir, 'settings.png'), (await settingsWin.webContents.capturePage()).toPNG());
  try {
    const { desktopCapturer } = await import('electron');
    const { width, height } = screen.getPrimaryDisplay().size;
    const src = (await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width, height } }))[0];
    if (src) fs.writeFileSync(path.join(outDir, 'screen.png'), src.thumbnail.toPNG());
    ok('screenCapture', !!src);
  } catch (e) { ok('screenCapture', 'ERROR ' + e.message); }
  ok('petErrors', petErrors);
  fs.writeFileSync(path.join(outDir, 'smoke.json'), JSON.stringify(out, null, 2));
  console.log('SMOKE', JSON.stringify(out));
}

app.on('second-instance', openSettings);
app.on('window-all-closed', e => e.preventDefault?.()); // keep living in the tray
