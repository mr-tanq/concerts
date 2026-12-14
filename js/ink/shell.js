// shell.js — the Listening Mirror 2.0 shell (Master Spec §3), preview only.
//
//   TODAY · LIVE · STORY, a mini-player above the navigation that opens the
//   Mirror full screen, and a ⋮ menu for Settings and the start screen.
//
// Nothing is rebuilt: LIVE is today's Live panel, STORY shows today's Self,
// Archive and Realm panels behind a lens switcher, the Mirror is today's
// Mirror panel shown as a full-screen layer. app.js keeps owning every tab
// (setActiveTab) and calls tabChanged() so the shell can follow.
//
// Loaded only when the preview is on (dynamic import from app.js).

import { createMiniPlayer } from "./mini-player.js";
import { loadInkStyles } from "./styles.js";
import { decisionReasons, reasonsHTML } from "./reasons.js";
import { startListeningProvider, stopListeningProvider } from "../listening-source-provider.js";
import { getSpotifyConfig, isSpotifyConnected } from "../spotify-auth.js";
import { getReadSecret } from "../relay-config.js";

export const START_KEY = "lm_ink_start";
export const LENS_KEY = "lm_ink_lens";
export const LENSES = Object.freeze([["story", "Landscape"], ["identity", "Self"], ["archive", "Archive"], ["realm", "Realm"]]);
const STORY_TABS = new Set(LENSES.map(([t]) => t));

/** "today" or "deciding": where the app opens (Master Spec §3.1). */
export function readStartOn(storage = globalThis.localStorage) {
  try { return storage?.getItem(START_KEY) === "deciding" ? "deciding" : "today"; } catch { return "today"; }
}
export function writeStartOn(value, storage = globalThis.localStorage) {
  const v = value === "deciding" ? "deciding" : "today";
  try { storage?.setItem(START_KEY, v); } catch { /* private mode: this session only */ }
  return v;
}
/** The tab the app opens on in the shell. */
export function firstShellTab(startOn) { return startOn === "deciding" ? "concerts" : "today"; }

/** Which of the three sections a tab belongs to. */
export function sectionOf(tab) {
  if (tab === "today") return "today";
  if (tab === "concerts") return "live";
  if (STORY_TABS.has(tab)) return "story";
  return null;
}

function readLens(storage = globalThis.localStorage) {
  try { const v = storage?.getItem(LENS_KEY); return STORY_TABS.has(v) ? v : "story"; } catch { return "story"; }
}
function writeLens(v, storage = globalThis.localStorage) { try { storage?.setItem(LENS_KEY, v); } catch { /* ignore */ } }

const ICON = (name) => `<svg class="ix-icon" aria-hidden="true" focusable="false"><use href="assets/ink/icons.svg#ix-${name}"></use></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

/**
 * @param {object} app
 * @param {(name: string, o?: object) => void} app.setActiveTab
 * @param {() => string|null} app.activeTab
 * @param {() => void} app.openSettings
 * @param {(panel: Element) => void} app.renderMirror
 * @param {() => void} app.stopMirrorPolling
 * @param {(close: () => void) => () => void} app.overlayOpened
 * @param {(host: Element) => void} app.renderToday
 * @param {(host: Element) => void} app.renderStory
 * @param {() => void} app.classic           switch the Appearance to Classic Mirror (reloads)
 */
// The Mirror's seek control is drawn as an engraved waveform. It is not the
// song's sound (no Web API gives that, Master Spec §11.4): it is a fixed shape
// seeded by the track, so the same song always looks the same.
export function waveformFor(key, bars = 72) {
  let h = 2166136261;
  for (const ch of String(key || "")) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  let s = (h % 2147483646) + 1;
  const rects = [];
  for (let i = 0; i < bars; i++) {
    s = (s * 16807) % 2147483647;
    const env = 0.35 + 0.65 * Math.sin(Math.PI * (i + 0.5) / bars);
    const height = Math.max(3, Math.round((0.3 + 0.7 * (s / 2147483647)) * env * 26));
    rects.push(`<rect x='${(i * 400 / bars).toFixed(1)}' y='${(14 - height / 2).toFixed(1)}' width='3' height='${height}' rx='1.5'/>`);
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 28' preserveAspectRatio='none'>${rects.join("")}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export async function mountShell(app, doc = document) {
  const html = doc.documentElement;
  html.classList.add("ink-shell");
  doc.body.classList.add("ink-strata");
  await loadInkStyles(doc, [["css/ink-shell.css", "ink-shell-css"]]);

  const main = doc.querySelector("body > main");
  const mirrorPanel = doc.getElementById("panel-mirror");

  // TODAY: a panel of its own, first in <main>.
  let today = doc.getElementById("panel-today");
  if (!today) {
    today = doc.createElement("section");
    today.id = "panel-today";
    today.className = "tab-panel ink-today";
    today.setAttribute("aria-label", "Today");
    main.prepend(today);
  }

  // STORY: the Landscape is a panel of its own too; Self, Archive and Realm
  // are the classic panels, as lenses.
  let story = doc.getElementById("panel-story");
  if (!story) {
    story = doc.createElement("section");
    story.id = "panel-story";
    story.className = "tab-panel ink-story-panel";
    story.setAttribute("aria-label", "Story");
    today.after(story);
  }

  // STORY lenses, under the masthead.
  const lenses = doc.createElement("nav");
  lenses.id = "ink-lenses";
  lenses.className = "ink-lenses";
  lenses.setAttribute("aria-label", "Story");
  lenses.hidden = true;
  lenses.innerHTML = LENSES.map(([t, label]) => `<button type="button" data-lens="${t}">${label}</button>`).join("");
  main.before(lenses);
  lenses.addEventListener("click", (e) => {
    const b = e.target.closest("[data-lens]");
    if (!b) return;
    writeLens(b.dataset.lens);
    app.setActiveTab(b.dataset.lens, { record: true });
  });

  // The Mirror leaves <main> so that it can be the one live layer while
  // everything else is inert.
  if (mirrorPanel && mirrorPanel.parentElement === main) main.after(mirrorPanel);
  mirrorPanel?.classList.add("ink-mirror");
  mirrorPanel?.setAttribute("role", "dialog");
  mirrorPanel?.setAttribute("aria-modal", "true");
  mirrorPanel?.setAttribute("aria-label", "Mirror");

  // Mini-player and navigation.
  const mini = doc.createElement("div");
  mini.id = "ink-mini";
  mini.className = "ink-mini";
  mini.innerHTML = `<button type="button" class="ink-mini__open" aria-label="Open the Mirror">
      <span class="ink-mini__art is-empty" aria-hidden="true"></span>
      <span class="ink-mini__text"><span class="ink-mini__title">Mirror</span><span class="ink-mini__detail">Nothing playing right now</span></span>
      <span class="ink-mini__pulse" aria-hidden="true"></span>
      ${ICON("chevron")}
    </button>`;
  const nav = doc.createElement("nav");
  nav.className = "ink-nav";
  nav.setAttribute("aria-label", "Sections");
  nav.innerHTML = `
    <button type="button" data-section="today">${ICON("today")}<span>Today</span></button>
    <button type="button" data-section="live">${ICON("live")}<span>Live</span></button>
    <button type="button" data-section="story">${ICON("story")}<span>Story</span></button>`;
  doc.body.append(mini, nav);

  nav.addEventListener("click", (e) => {
    const b = e.target.closest("[data-section]");
    if (!b) return;
    const s = b.dataset.section;
    app.setActiveTab(s === "today" ? "today" : s === "live" ? "concerts" : readLens(), { record: true });
  });

  // ⋮ menu in the masthead, in place of the settings button.
  const old = doc.getElementById("btn-settings");
  const more = old.cloneNode(false);
  more.id = "btn-settings";
  more.className = "masthead-settings ink-more";
  more.setAttribute("aria-label", "Menu");
  more.setAttribute("title", "Menu");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  more.innerHTML = `${ICON("more")}<span class="settings-dot ${old.querySelector(".settings-dot")?.classList.contains("live") ? "live" : ""}" id="settings-dot"></span>`;
  old.replaceWith(more);
  const menu = doc.createElement("div");
  menu.className = "ink-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  doc.querySelector("header.masthead").append(menu);
  const drawMenu = () => {
    const start = readStartOn();
    menu.innerHTML = `
      <button type="button" role="menuitem" data-m="settings">Settings</button>
      <p class="ink-menu__label" id="ink-start-l">Open the app on</p>
      <div role="group" aria-labelledby="ink-start-l">
        <button type="button" role="menuitemradio" aria-checked="${start === "today"}" data-m="start-today">Today</button>
        <button type="button" role="menuitemradio" aria-checked="${start === "deciding"}" data-m="start-deciding">Deciding</button>
      </div>
      <button type="button" role="menuitem" data-m="classic">Switch to Classic Mirror</button>`;
  };
  const closeMenu = (focus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    more.setAttribute("aria-expanded", "false");
    if (focus) more.focus();
  };
  more.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!menu.hidden) { closeMenu(); return; }
    drawMenu();
    menu.hidden = false;
    more.setAttribute("aria-expanded", "true");
    menu.querySelector("button")?.focus();
  });
  menu.addEventListener("click", (e) => {
    const b = e.target.closest("[data-m]");
    if (!b) return;
    const m = b.dataset.m;
    if (m === "settings") { closeMenu(); app.openSettings(); }
    else if (m === "start-today" || m === "start-deciding") { writeStartOn(m === "start-deciding" ? "deciding" : "today"); drawMenu(); menu.querySelector(`[data-m="${m}"]`)?.focus(); }
    else if (m === "classic") { closeMenu(); app.classic(); }
  });
  doc.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.hidden) { e.stopPropagation(); closeMenu(true); } }, true);

  // ---- mini-player
  const art = mini.querySelector(".ink-mini__art");
  const drawMini = (label) => {
    mini.classList.toggle("is-idle", label.idle);
    mini.classList.toggle("is-playing", !label.idle && label.playing);
    mini.querySelector(".ink-mini__title").textContent = label.title;
    mini.querySelector(".ink-mini__detail").textContent = label.detail;
    mini.querySelector(".ink-mini__open").setAttribute("aria-label", label.idle ? "Open the Mirror" : `Open the Mirror: ${label.title}${label.detail ? `, ${label.detail}` : ""}`);
    if (label.artwork) {
      if (art.dataset.src !== label.artwork) {
        art.dataset.src = label.artwork;
        art.style.backgroundImage = `url("${label.artwork.replace(/"/g, "%22")}")`;
      }
      art.classList.remove("is-empty");
    } else { art.classList.add("is-empty"); art.style.backgroundImage = ""; delete art.dataset.src; }
  };
  const player = createMiniPlayer({
    sources: () => ({ spotify: !!getSpotifyConfig()?.clientId && isSpotifyConnected(), android: !!getReadSecret() }),
    start: startListeningProvider,
    stop: stopListeningProvider,
    onLabel: drawMini,
  });

  // ---- the Mirror, full screen
  let closeMirrorStep = null;
  let mirrorReturn = null;
  const behind = () => [doc.querySelector("body > header.masthead"), main, lenses, mini, nav].filter(Boolean);
  function openMirror() {
    if (!mirrorPanel || html.classList.contains("ink-mirror-open")) return;
    mirrorReturn = doc.activeElement;
    player.stop();
    html.classList.add("ink-mirror-open");
    for (const n of behind()) n.inert = true;
    mirrorPanel.classList.add("active");
    let bar = doc.getElementById("ink-mirror-bar");
    if (!bar) {
      bar = doc.createElement("div");
      bar.id = "ink-mirror-bar";
      bar.className = "ink-mirror-bar";
      bar.innerHTML = `<button type="button" class="ix-bar__btn" aria-label="Close the Mirror">${ICON("close")}</button><span class="ink-mirror-bar__title">Mirror</span>`;
      bar.querySelector("button").addEventListener("click", () => history.back());
    }
    app.renderMirror(mirrorPanel);
    mirrorPanel.prepend(bar);
    if (!mirrorPanel.querySelector(".ink-mirror-land")) {
      mirrorPanel.insertAdjacentHTML("beforeend", `<div class="ink-mirror-land ix-art" aria-hidden="true"><span class="ix-art__layer ix-art__layer--accent ix-l-sky"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-far"></span><span class="ix-art__layer ix-art__layer--ink ix-l-far"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-mid"></span><span class="ix-art__layer ix-art__layer--ink ix-l-mid"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-fg"></span><span class="ix-art__layer ix-art__layer--ink ix-l-fg"></span></div>`);
    }
    bar.querySelector("button").focus({ preventScroll: true });
    watchWave();
    closeMirrorStep = app.overlayOpened(closeMirror);
  }
  function closeMirror() {
    if (!html.classList.contains("ink-mirror-open")) return;
    app.stopMirrorPolling();
    html.classList.remove("ink-mirror-open");
    mirrorPanel.classList.remove("active");
    for (const n of behind()) n.inert = false;
    closeMirrorStep = null;
    waveWatch?.disconnect(); waveWatch = null;
    player.start();
    (mirrorReturn?.isConnected ? mirrorReturn : mini.querySelector("button"))?.focus({ preventScroll: true });
  }
  // One shape per track: re-seeded only when the title or artist text changes.
  let waveWatch = null;
  let waveKey = null;
  function drawWave() {
    const name = mirrorPanel.querySelector(".mirror-track-name")?.textContent || "";
    const artist = mirrorPanel.querySelector(".mirror-track-artist")?.textContent || "";
    const key = `${name}\u0000${artist}`;
    if (key === waveKey) return;
    waveKey = key;
    mirrorPanel.style.setProperty("--ink-wave", waveformFor(key));
  }
  function watchWave() {
    drawWave();
    if (waveWatch || typeof MutationObserver !== "function") return;
    let queued = false;
    waveWatch = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; drawWave(); });
    });
    waveWatch.observe(mirrorPanel, { childList: true, subtree: true, characterData: true });
  }
  mini.querySelector(".ink-mini__open").addEventListener("click", openMirror);
  doc.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && html.classList.contains("ink-mirror-open") && !doc.getElementById("settings-modal-root")?.childElementCount) {
      e.preventDefault();
      history.back();
    }
  });

  // ---- following the app's tabs
  let todayDrawn = false, storyDrawn = false;
  function tabChanged(name) {
    const section = sectionOf(name);
    for (const b of nav.querySelectorAll("[data-section]")) {
      const on = b.dataset.section === section;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    }
    lenses.hidden = section !== "story";
    for (const b of lenses.querySelectorAll("[data-lens]")) {
      const on = b.dataset.lens === name;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    }
    if (section === "story") writeLens(name);
    const title = doc.querySelector(".masthead-name");
    if (title) title.textContent = section === "today" ? "Today" : section === "live" ? "Live" : section === "story" ? "Story" : title.textContent;
    if (name === "today" && !todayDrawn) { todayDrawn = true; app.renderToday(today); }
    if (name === "story" && !storyDrawn) { storyDrawn = true; app.renderStory(story); }
  }

  player.start();
  return {
    tabChanged,
    openMirror,
    closeMirror,
    refreshToday() { if (todayDrawn) app.renderToday(today); if (storyDrawn) app.renderStory(story); },
    get mirrorOpen() { return html.classList.contains("ink-mirror-open"); },
    startOn: () => readStartOn(),
    setStartOn: (v) => writeStartOn(v),
    reasons: (c, ctx, esc) => reasonsHTML(decisionReasons(c, ctx), esc),
    player,
  };
}
