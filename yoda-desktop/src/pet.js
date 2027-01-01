// The pet itself: same behaviour as the Android app, drawn on a transparent
// canvas that covers the screen above the taskbar. Clicks pass through to the
// windows underneath except where the pet (or its speech bubble) is.
import { Perimeter, jumpOffset } from './logic/perimeter.js';

const Y = window.yoda;
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
const bubbleEl = document.getElementById('bubble');
const rand = (a, b) => a + Math.random() * (b - a);
const now = () => performance.now();

// ---------------------------------------------------------------- settings & sprites

let S = await Y.settings();
const files = new Set(await Y.sprites());
const images = new Map();
const img = name => {
  if (!images.has(name)) { const i = new Image(); i.src = `../assets/sprites/${name}.png`; images.set(name, i); }
  return images.get(name);
};
const seqOf = prefix => { const out = []; for (let i = 1; files.has(`${prefix}_${i}`); i++) out.push(`${prefix}_${i}`); return out; };
/** Core poses fall back to Yoda's; extras (ball, sock…) only use the pet's own pictures. */
const frames = (name, own = false) => {
  const mine = seqOf(`${S.skin}_${name}`);
  if (mine.length || own) return mine.length ? mine : null;
  return seqOf(`yoda_${name}`);
};
const single = name => (files.has(`${S.skin}_${name}`) ? `${S.skin}_${name}` : `yoda_${name}`);

let F = {};
function loadFrames() {
  F = {
    walk: frames('walk'), idle: frames('idle'), headbang: frames('headbang'), jump: frames('jump'),
    sleep: frames('sleep'), yawn: frames('yawn'), scratch: frames('scratch'), dangle: frames('dangle'),
    mail: frames('mail'), bark: frames('bark'), sit: single('sit'),
    play: frames('play', true), run: frames('run', true), runball: frames('runball', true), pet: frames('pet', true),
    eat: frames('eat', true), tired: frames('tired', true), peek: frames('peek', true), sock: frames('sock', true),
    tail: frames('tail', true), guitar: frames('guitar', true), dance: frames('dance', true),
    tango: frames('tango', true), chill: frames('chill', true),
  };
  for (const v of Object.values(F)) (Array.isArray(v) ? v : v ? [v] : []).forEach(img); // preload
}
loadFrames();

// ---------------------------------------------------------------- geometry

let scale, side, speed, jumpHeight;
function sizes() {
  scale = S.size / 260;          // all art shares one scale: walk frames are 260 px tall
  side = Math.round(300 * scale); // square box, so corners join up
  speed = S.size * 0.42;          // px per second
  jumpHeight = S.size * 0.9;
}
sizes();
let dpr = 1;
function resize() {
  dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
}
resize();
addEventListener('resize', resize);
const path = () => new Perimeter(innerWidth, innerHeight, side, side, S.wholeScreen);

// ---------------------------------------------------------------- state

const MUSIC = new Set(['headbang', 'guitar', 'beat', 'tango', 'chill']);
let mode = 'walk', modeStart = now(), modeUntil = now() + 8000;
let pos = Math.random() * Math.max(1, innerWidth - side), dir = 1, walked = 0;
let rotation = 0, targetRotation = 0;
let lastInteraction = now();
let music = await Y.music();
let talkFrames = null, talkMs = 200, talkUntil = 0;
let ball = null; // {from, to, start} while rolling; carried while mode === 'carry'
let fetchTarget = 0;
let drag = null;
let battery = { charging: true, low: false };
navigator.getBattery?.().then(b => {
  const upd = () => { battery = { charging: b.charging, low: !b.charging && b.level <= 0.15 }; };
  upd(); b.onchargingchange = upd; b.onlevelchange = upd;
}).catch(() => {});

const DURATION = {
  walk: [6000, 14000], stand: [2500, 5000], sit: [4000, 8000], sleep: [30000, 90000], scratch: [2000, 3200],
  yawn: [1900, 1900], play: [2600, 2600], carry: [3500, 3500], eat: [3600, 3600], tired: [60000, 60000],
  peek: [3600, 3600], sock: [5000, 8000], tail: [3000, 3000],
  headbang: [8000, 16000], guitar: [8000, 14000], beat: [8000, 16000], tango: [8000, 16000], chill: [8000, 16000],
};
function setMode(m) {
  if (ball && m !== 'fetch' && m !== 'carry') ball = null; // anything else ends the ball game
  mode = m; modeStart = now();
  const d = DURATION[m];
  modeUntil = d ? modeStart + rand(d[0], d[1]) : Infinity; // talk, jump, drag, pet, fetch: until something happens
}
const night = () => new Date().getHours() < 7;
const pace = () => (night() ? 0.6 : 1);

function musicMode() {
  switch (music?.style) {
    case 'headbang': return 'headbang';
    case 'guitar': return F.guitar ? 'guitar' : 'headbang';
    case 'dance': return 'beat';
    case 'tango': return 'tango';
    case 'chill': return 'chill';
    default: return F.guitar && Math.random() < 0.4 ? 'guitar' : 'headbang';
  }
}
const musicOn = () => S.danceToMusic && music?.playing;

function nextMode() {
  const idle = now() - lastInteraction;
  const sleepy = idle > 180000 || night() || battery.charging && idle > 60000;
  if (musicOn() && !MUSIC.has(mode) && mode !== 'carry' && Math.random() < 0.6) return setMode(musicMode());
  switch (mode) {
    case 'walk': case 'sock': return setMode(battery.low && Math.random() < 0.5 ? 'tired' : Math.random() < 0.6 ? 'stand' : 'sit');
    case 'carry': ball = null; setMode('sit'); return say('🎾', 'Again?', { buttons: [['Throw again', throwBall], ['Done', () => {}]], hide: 8000 });
    case 'sit':
      if (battery.low && Math.random() < 0.5) return setMode('tired');
      if (sleepy && Math.random() < 0.5) return setMode('yawn');
      if (Math.random() < 0.25) return setMode('scratch');
      if (!night() && Math.random() < 0.2 && mischief()) return;
      if (Math.random() < 0.35) dir = -dir;
      return setMode('walk');
    case 'stand':
      if (sleepy && Math.random() < 0.35) return setMode('yawn');
      if (!night() && Math.random() < 0.15 && mischief()) return;
      if (Math.random() < 0.35) dir = -dir;
      return setMode('walk');
    case 'scratch': return setMode(Math.random() < 0.5 ? 'sit' : 'walk');
    case 'yawn': return setMode(sleepy ? 'sleep' : 'sit');
    case 'tired': return setMode(battery.low ? 'tired' : 'sit');
    case 'sleep': return setMode(night() && Math.random() < 0.7 ? 'sleep' : 'sit');
    default: return setMode('walk');
  }
}
function mischief() {
  const o = ['peek', 'sock', 'tail'].filter(k => F[k]);
  if (!o.length) return false;
  setMode(o[Math.floor(Math.random() * o.length)]);
  return true;
}

// ---------------------------------------------------------------- frame loop

let last = now();
function tick() {
  const t = now();
  const dt = Math.min(0.1, (t - last) / 1000);
  last = t;
  step(t, dt);
  draw();
  requestAnimationFrame(tick);
}

let sprite = null, flip = false, offX = 0, offY = 0, wobble = 0;
const loop = (f, t, ms) => f[Math.floor(t / ms) % f.length];
function stride(f, len) { flip = dir < 0; sprite = f[Math.min(f.length - 1, Math.floor(((walked % len) / len) * f.length))]; }
function move(p, spd, dt) {
  pos += dir * spd * dt; walked += spd * dt;
  if (!p.wholeScreen) { if (pos <= 0) { pos = 0; dir = 1; } if (pos >= p.length) { pos = p.length; dir = -1; } }
}
const runSprite = f => (f ? stride(f, side * 1.1) : stride(F.walk, side * 0.8));

function step(t, dt) {
  const p = path();
  const since = t - modeStart;
  const side_ = dir < 0;
  offX = 0; offY = 0; wobble = 0;
  if (mode === 'drag') { sprite = loop(F.dangle, t, 170); flip = false; rotation = targetRotation = 0; return; }
  switch (mode) {
    case 'walk': move(p, speed * pace(), dt); stride(F.walk, side); break;
    case 'run': move(p, speed * 2.4, dt); runSprite(F.run); break;
    case 'fetch': {
      const d = p.shortest(fetchTarget - pos);
      dir = d >= 0 ? 1 : -1;
      if (Math.abs(d) <= speed * 2.4 * dt + 2) { pos = fetchTarget; dir = -dir; setMode('carry'); }
      else move(p, speed * 2.4, dt);
      runSprite(F.run); break;
    }
    case 'carry': move(p, speed * 1.6, dt); runSprite(F.runball || F.run); break;
    case 'sock': move(p, speed * 0.9, dt); stride(F.sock || F.walk, side * 0.5); break;
    case 'stand': case 'talk':
      sprite = talkFrames && t < talkUntil ? loop(talkFrames, t, talkMs) : loop(F.idle, t, 420); flip = side_; break;
    case 'sit': sprite = F.sit; flip = false; break;
    case 'sleep': sprite = loop(F.sleep, t, 750); flip = side_; break;
    case 'yawn': sprite = F.yawn[Math.min(3, Math.floor(since / 450))]; flip = side_; break;
    case 'scratch': sprite = since < 250 ? F.scratch[0] : F.scratch[1 + Math.floor(since / 140) % 3]; flip = side_; break;
    case 'tired': sprite = loop(F.tired || F.sleep, t, 900); flip = side_; break;
    case 'pet': sprite = loop(F.pet || F.idle, t, 320); flip = side_; break;
    case 'eat': sprite = F.eat ? F.eat[Math.min(F.eat.length - 1, Math.floor(since / 900))] : F.sit; flip = F.eat ? side_ : false; break;
    case 'peek': sprite = F.peek[Math.min(F.peek.length - 1, Math.floor(since / 450))]; flip = false; break;
    case 'tail': sprite = loop(F.tail, t, 110); flip = false; break;
    case 'headbang': sprite = loop(F.headbang, t, 125); flip = side_; break;
    case 'guitar': sprite = loop(F.guitar || F.headbang, t, 150); flip = side_; break;
    case 'beat':
      if (F.dance) { sprite = loop(F.dance, t, 240); flip = false; }
      else { sprite = loop(F.idle, t, 240); flip = side_; [offX, offY] = jumpOffset(p.pose(pos).edge, Math.abs(Math.sin(Math.PI * since / 260)) * jumpHeight * 0.18); }
      break;
    case 'tango':
      if (F.tango) { sprite = loop(F.tango, t, 320); flip = side_; }
      else { sprite = loop(F.idle, t, 420); flip = side_; wobble = Math.sin(since / 380) * 9; }
      break;
    case 'chill':
      if (F.chill) { sprite = loop(F.chill, t, 520); flip = side_; }
      else { sprite = F.sit; flip = false; wobble = Math.sin(since / 650) * 6; }
      break;
    case 'play':
      if (F.play) { sprite = loop(F.play, t, 180); flip = side_; }
      else { sprite = loop(F.idle, t, 200); flip = side_; [offX, offY] = jumpOffset(p.pose(pos).edge, Math.abs(Math.sin(Math.PI * since / 330)) * jumpHeight * 0.3); }
      break;
    case 'jump': {
      const k = since / 800;
      if (k >= 1) { setMode(bubbleOpen() ? 'talk' : 'walk'); break; }
      const f = k < 0.18 ? 0 : k < 0.38 ? 1 : k < 0.78 ? 2 : 3;
      const air = Math.min(1, Math.max(0, (k - 0.18) / 0.82));
      [offX, offY] = jumpOffset(p.pose(pos).edge, Math.sin(Math.PI * air) * jumpHeight);
      sprite = F.jump[f]; flip = side_; break;
    }
  }
  pos = p.normalize(pos);
  if (!['talk', 'jump', 'drag', 'pet', 'fetch'].includes(mode) && t >= modeUntil) nextMode();
  if (musicOn() && ['walk', 'stand', 'sit', 'sleep', 'scratch', 'yawn'].includes(mode) && !wasPlaying) setMode(musicMode());
  if (!musicOn() && MUSIC.has(mode)) setMode('walk');
  wasPlaying = !!musicOn();
  // Turn smoothly at the corners.
  targetRotation = p.pose(pos).rotation;
  let d = (targetRotation - rotation) % 360; if (d > 180) d -= 360; if (d < -180) d += 360;
  rotation = Math.abs(d) <= 450 * dt ? targetRotation : rotation + Math.sign(d) * 450 * dt;
  placeBubble();
}
let wasPlaying = false;

function petBox() {
  if (drag) return { x: drag.x - side / 2, y: drag.y - side / 2, edge: 'bottom' };
  const q = path().pose(pos);
  return { x: q.x + offX, y: q.y + offY, edge: q.edge };
}

function draw() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  const b = petBox();
  const im = sprite && img(sprite);
  if (im?.complete && im.naturalWidth) {
    const fit = Math.min(1, side / (im.naturalWidth * scale), side / (im.naturalHeight * scale));
    const dw = im.naturalWidth * scale * fit, dh = im.naturalHeight * scale * fit;
    ctx.save();
    ctx.translate(b.x + side / 2, b.y + side / 2);
    ctx.rotate(((rotation + wobble) * Math.PI) / 180);
    if (flip) ctx.scale(-1, 1);
    ctx.drawImage(im, -dw / 2, side / 2 - dh, dw, dh); // feet on the box's bottom line
    ctx.restore();
  }
  drawBall();
}

// ---------------------------------------------------------------- ball

function ballCenterAlong() {
  if (mode === 'carry') return pos + side / 2 + dir * side * 0.42;
  const k = Math.min(1, (now() - ball.start) / 900);
  return ball.from + (ball.to - ball.from) * (1 - (1 - k) * (1 - k));
}
function drawBall() {
  if (!ball || (mode === 'carry' && F.runball)) return; // with "running with the ball" art it's in the picture
  const p = path();
  const q = p.pose(p.normalize(ballCenterAlong() - side / 2));
  const r = Math.max(7, S.size * 0.1);
  const lift = mode === 'carry' ? side * 0.28 : 0;
  const pts = {
    bottom: [q.x + side / 2, q.y + side - r - lift], top: [q.x + side / 2, q.y + r + lift],
    right: [q.x + side - r - lift, q.y + side / 2], left: [q.x + r + lift, q.y + side / 2],
  }[q.edge];
  ctx.beginPath(); ctx.arc(pts[0], pts[1], r, 0, Math.PI * 2); ctx.fillStyle = '#E53935'; ctx.fill();
  ctx.beginPath(); ctx.arc(pts[0] - r * 0.3, pts[1] - r * 0.35, r * 0.25, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,.6)'; ctx.fill();
}
function throwBall() {
  closeBubble();
  lastInteraction = now();
  const p = path();
  const center = pos + side / 2;
  const dist = innerWidth * rand(0.45, 0.7);
  let target = center + dir * dist;
  if (!p.wholeScreen) {
    const lo = side / 2, hi = p.length + side / 2;
    if (target < lo || target > hi) target = Math.min(hi, Math.max(lo, center - dir * dist));
  }
  ball = { from: center, to: target, start: now() };
  fetchTarget = p.normalize(target - side / 2);
  setMode('fetch');
}
function giveTreat() {
  closeBubble();
  lastInteraction = now();
  if (!F.eat) say('🦴 Yum yum!', null, { hide: 2500 });
  setMode('eat');
}

// ---------------------------------------------------------------- speech bubble

let hideTimer = null;
const bubbleOpen = () => bubbleEl.style.display === 'block';
function say(title, body, { buttons = [], vertical = false, hide = 8000 } = {}) {
  bubbleEl.querySelector('.title').textContent = title;
  const b = bubbleEl.querySelector('.body');
  b.textContent = body || ''; b.style.display = body ? 'block' : 'none';
  const row = bubbleEl.querySelector('.buttons');
  row.innerHTML = ''; row.className = 'buttons' + (vertical ? ' vertical' : '');
  row.style.display = buttons.length ? 'flex' : 'none';
  for (const [label, fn] of buttons) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.onclick = e => { e.stopPropagation(); lastInteraction = now(); closeBubble(); fn(); };
    row.appendChild(btn);
  }
  bubbleEl.style.display = 'block';
  if (mode !== 'jump') setMode('talk');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(closeBubble, hide);
  placeBubble();
}
function closeBubble() {
  clearTimeout(hideTimer);
  talkFrames = null;
  if (!bubbleOpen()) return;
  bubbleEl.style.display = 'none';
  if (mode === 'talk') setMode('walk');
  updateClickable(lastMouse.x, lastMouse.y);
}
function playWhileTalking(f, ms, forMs) { if (!bubbleOpen() || !f) return; if (mode === 'jump') setMode('talk'); talkFrames = f; talkMs = ms; talkUntil = now() + forMs; }
bubbleEl.addEventListener('click', closeBubble);
function placeBubble() {
  if (!bubbleOpen()) return;
  const b = petBox();
  const w = bubbleEl.offsetWidth, h = bubbleEl.offsetHeight;
  const cx = b.x + side / 2, cy = b.y + side / 2;
  let x, y;
  if (b.edge === 'bottom') { x = cx - w / 2; y = b.y - h + 4; }
  else if (b.edge === 'top') { x = cx - w / 2; y = b.y + side - 4; }
  else if (b.edge === 'right') { x = b.x - w + 4; y = cy - h / 2; }
  else { x = b.x + side - 4; y = cy - h / 2; }
  bubbleEl.style.left = Math.max(6, Math.min(innerWidth - w - 6, x)) + 'px';
  bubbleEl.style.top = Math.max(6, Math.min(innerHeight - h - 6, y)) + 'px';
}

// ---------------------------------------------------------------- mouse

let lastMouse = { x: -1, y: -1 };
let clickable = false;
function overPet(x, y) {
  const b = petBox();
  const m = side * 0.12;
  return x >= b.x + m && x <= b.x + side - m && y >= b.y + m && y <= b.y + side - m * 0.3;
}
function overBubble(x, y) {
  if (!bubbleOpen()) return false;
  const r = bubbleEl.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}
function updateClickable(x, y) {
  const on = !!drag || press !== null || overPet(x, y) || overBubble(x, y);
  if (on !== clickable) { clickable = on; Y.setClickable(on); }
  document.body.style.cursor = overPet(x, y) ? 'grab' : 'default';
}
addEventListener('mousemove', e => { lastMouse = { x: e.clientX, y: e.clientY }; updateClickable(e.clientX, e.clientY); });

// press: 0 = press/click, 2 = carrying, 3 = petting, 4 = held (menu open)
let press = null, longTimer = null, clickTimer = null, lastClickAt = 0;
canvas.addEventListener('pointerdown', e => {
  if (e.button !== 0 || !overPet(e.clientX, e.clientY)) return;
  canvas.setPointerCapture(e.pointerId);
  press = { x: e.clientX, y: e.clientY, g: 0 };
  longTimer = setTimeout(() => { if (press?.g === 0) { press.g = 4; onLongPress(); } }, 450);
});
canvas.addEventListener('pointermove', e => {
  if (!press) return;
  const moved = Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6;
  if (press.g === 0 && moved) { press.g = 3; clearTimeout(longTimer); closeBubble(); setMode('pet'); }
  else if (press.g === 4 && moved) { press.g = 2; closeBubble(); drag = { x: e.clientX, y: e.clientY }; setMode('drag'); }
  if (press.g === 2) drag = { x: e.clientX, y: e.clientY };
  if (press.g === 3) lastInteraction = now();
});
canvas.addEventListener('pointerup', e => {
  if (!press) return;
  clearTimeout(longTimer);
  const g = press.g;
  press = null;
  lastInteraction = now();
  if (g === 2) { const p = path(); pos = p.nearest(drag.x, drag.y); drag = null; setMode('stand'); }
  else if (g === 3) setMode('sit');
  else if (g === 0) {
    if (now() - lastClickAt < 300) { clearTimeout(clickTimer); lastClickAt = 0; onDoubleTap(); }
    else { lastClickAt = now(); clickTimer = setTimeout(onTap, 300); }
  }
  updateClickable(e.clientX, e.clientY);
});

function jump() { if (mode !== 'jump' && mode !== 'drag') setMode('jump'); }

function onTap() {
  if (mode === 'sleep') setMode('stand');
  if (music) {
    const body = [music.title, music.artist, (music.playing ? 'on Spotify' : 'paused · Spotify') + (music.device ? ` (${music.device})` : ''), music.genre && music.playing ? `🎶 ${music.genre}` : null].filter(Boolean).join('\n');
    return say(music.playing ? '🎵 Now playing' : '⏸ Paused', body, { hide: 7000 });
  }
  if (!S.spotifyConnected) return say('🎵', 'Connect Spotify and I\'ll tell you what\'s playing.', { buttons: [['Settings', Y.openSettings], ['Later', () => {}]], hide: 9000 });
  say('🤫 Nothing playing', 'Double-click me and I\'ll put on one of your favourites!', { hide: 5000 });
}

async function onDoubleTap() {
  jump();
  if (!S.spotifyConnected) return say('Woof! 🎵', 'Connect Spotify in Settings and I\'ll play your favourite songs.', { buttons: [['Settings', Y.openSettings], ['Later', () => {}]], hide: 10000 });
  say('🎵 Fetching a song you love…', null, { hide: 20000 });
  const r = await Y.playFavorite();
  if (!r.ok) return say('Ruh-roh 🐶', r.error, { hide: 7000 });
  if (r.status === 'playing') say('🎵 Now playing', `${r.track.name}\n${r.track.artists}`, { hide: 7000 });
  else say('🎵 One of your favourites', `${r.track.name}\n${r.track.artists}\n(opened in Spotify — press play if it didn't start)`, { hide: 8000 });
}

function onLongPress() {
  if (mode === 'sleep') setMode('stand');
  say(`${S.skinName} 🐾`, null, {
    vertical: true, hide: 15000,
    buttons: [
      ['🎾 Throw the ball', throwBall],
      ['🦴 Give a treat', giveTreat],
      [S.wholeScreen ? '🐾 Walk: whole screen' : '🐾 Walk: bottom only', async () => { S = await Y.saveSettings({ wholeScreen: !S.wholeScreen }); }],
      ['⚙️ Settings', Y.openSettings],
      ['🙈 Hide', Y.hidePet],
      ['✕ Close', () => {}],
    ],
  });
}

// ---------------------------------------------------------------- from the app

Y.onSettings(async s => {
  const skinChanged = s.skin !== S.skin;
  const sizeChanged = s.size !== S.size;
  S = s;
  if (skinChanged) { loadFrames(); say(`Woof! I'm ${S.skinName} 🐾`, null, { hide: 3000 }); }
  if (sizeChanged) sizes();
  pos = path().normalize(pos);
});
Y.onMusic(m => {
  const styleChanged = m?.style !== music?.style;
  music = m;
  if (styleChanged && MUSIC.has(mode)) setMode(musicMode());
});
Y.onMeeting(m => {
  say('📅 Meeting soon!', [m.title, m.when, m.location ? `📍 ${m.location}` : null].filter(Boolean).join('\n'), {
    buttons: [['Open', Y.openCalendar], ['Got it', () => {}]], hide: 90000,
  });
  playWhileTalking(F.bark, 180, 4000);
});
Y.onGreet(body => { jump(); say('You\'re back! 🐾', body, { hide: 6000 }); });

setMode('walk');
requestAnimationFrame(tick);
setTimeout(() => say(`Woof! I'm ${S.skinName} 🐾`, 'Click: what\'s playing · Double-click: a favourite song · Stroke me for pets · Hold: menu · Hold & move: carry me', { hide: 7000 }), 900);

// Test hook (only used by the automated checks).
window.__yoda = { get mode() { return mode; }, throwBall, giveTreat, setMode, say, get pos() { return pos; } };
