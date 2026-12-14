// shell.js — the Ink & Strata shell (Listening Mirror 2.0).
//
//   TODAY · LIVE · ◉ MIRROR · SELF · STORY, with one segment bar under the
//   masthead for the sections that have views (Live, Self, Story) and a
//   mini-player that appears only while something is playing.
//
// Nothing is rebuilt: LIVE is today's Live panel, SELF today's Self panel
// (its parts shown one view at a time), STORY the Archive panel, the
// Landscape (Time) and Places (the lived atlas and the Realm in one place).
// The Mirror is today's Mirror panel, a section of its own. app.js keeps
// owning every tab (setActiveTab) and calls tabChanged() so the shell can
// follow.
//
// Loaded only with Ink & Strata on (dynamic import from app.js).

import { createMiniPlayer } from "./mini-player.js";
import { loadInkStyles } from "./styles.js";
import { decisionReasons, reasonsHTML } from "./reasons.js";
import { startListeningProvider, stopListeningProvider } from "../listening-source-provider.js";
import { getSpotifyConfig, isSpotifyConnected } from "../spotify-auth.js";
import { getReadSecret } from "../relay-config.js";

export const START_KEY = "lm_ink_start";
export const SEG_KEY = "lm_ink_seg";
const OLD_LENS_KEY = "lm_ink_lens";

/** The five places of the bottom bar, in order. */
export const SECTIONS = Object.freeze([["today", "Today"], ["live", "Live"], ["mirror", "Mirror"], ["self", "Self"], ["story", "Story"]]);
/** Self's views. History and Discover need the listening data; the app says which it has. */
export const SELF_SEGMENTS = Object.freeze([["overview", "Overview"], ["artists", "Artists & Tracks"], ["history", "History"], ["discover", "Discover"]]);
/** Story's views and the app tab behind each. */
export const STORY_SEGMENTS = Object.freeze([["archive", "Archive", "archive"], ["time", "Time", "story"], ["places", "Places", "places"]]);
const STORY_TAB = new Map(STORY_SEGMENTS.map(([seg, , tab]) => [tab, seg]));

/** "today" or "deciding": where the app opens. */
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

/** Which of the five sections a tab belongs to. */
export function sectionOf(tab) {
  if (tab === "today") return "today";
  if (tab === "concerts") return "live";
  if (tab === "mirror") return "mirror";
  if (tab === "identity") return "self";
  if (STORY_TAB.has(tab) || tab === "realm") return "story";
  return null;
}

/**
 * The remembered view of Self and Story. The earlier Story lens is carried
 * over once: Landscape → Time, Archive → Archive, Realm → Places.
 */
export function readSegments(storage = globalThis.localStorage) {
  const out = { self: "overview", story: "archive" };
  try {
    const saved = JSON.parse(storage?.getItem(SEG_KEY) || "null");
    if (saved && typeof saved === "object") {
      if (SELF_SEGMENTS.some(([s]) => s === saved.self)) out.self = saved.self;
      if (STORY_SEGMENTS.some(([s]) => s === saved.story)) out.story = saved.story;
      return out;
    }
    const lens = storage?.getItem(OLD_LENS_KEY);
    const carried = { story: "time", archive: "archive", realm: "places" }[lens];
    if (carried) out.story = carried;
    if (lens !== null && lens !== undefined) {
      storage?.setItem(SEG_KEY, JSON.stringify(out));
      storage?.removeItem?.(OLD_LENS_KEY);
    }
  } catch { /* defaults */ }
  return out;
}
export function writeSegment(section, seg, storage = globalThis.localStorage) {
  const cur = readSegments(storage);
  if (section === "self" && SELF_SEGMENTS.some(([s]) => s === seg)) cur.self = seg;
  else if (section === "story" && STORY_SEGMENTS.some(([s]) => s === seg)) cur.story = seg;
  else return cur;
  try { storage?.setItem(SEG_KEY, JSON.stringify(cur)); } catch { /* this session only */ }
  return cur;
}
/** The app tab that shows a Story view. */
export const storyTab = (seg) => (STORY_SEGMENTS.find(([s]) => s === seg) || STORY_SEGMENTS[0])[2];

const ICON = (name) => `<svg class="ix-icon" aria-hidden="true" focusable="false"><use href="assets/ink/icons.svg#ix-${name}"></use></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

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

/**
 * @param {object} app
 * @param {(name: string, o?: object) => void} app.setActiveTab
 * @param {(panel: Element) => void} app.renderMirror
 * @param {() => void} app.stopMirrorPolling
 * @param {(host: Element) => void} app.renderToday
 * @param {(host: Element) => void} app.renderStory     Story › Time
 * @param {(host: Element) => void} app.renderPlaces    Story › Places
 * @param {() => {id: string, label: string, badge?: number, aria?: string}[]} app.liveSegments
 * @param {() => string} app.liveView                    the Live view on screen
 * @param {(id: string) => void} app.showLive
 * @param {() => string[]} app.selfAvailable            Self views the data allows
 * @param {(id: string) => void} app.showSelf
 */
export async function mountShell(app, doc = document) {
  const html = doc.documentElement;
  html.classList.add("ink-shell");
  doc.body.classList.add("ink-strata");
  await loadInkStyles(doc, [["css/ink-shell.css", "ink-shell-css"]]);

  const main = doc.querySelector("body > main");
  const mirrorPanel = doc.getElementById("panel-mirror");
  const panel = (id, label, cls, after) => {
    let p = doc.getElementById(id);
    if (!p) {
      p = doc.createElement("section");
      p.id = id;
      p.className = `tab-panel ${cls}`;
      p.setAttribute("aria-label", label);
      if (after) after.after(p); else main.prepend(p);
    }
    return p;
  };
  // TODAY first in <main>; Story's Time and Places views are panels of their own.
  const today = panel("panel-today", "Today", "ink-today");
  const story = panel("panel-story", "Story, time", "ink-story-panel", today);
  const places = panel("panel-places", "Story, places", "ink-places-panel", story);
  mirrorPanel?.classList.add("ink-mirror");

  // The segment bar, under the masthead.
  const seg = doc.createElement("nav");
  seg.id = "ink-seg";
  seg.className = "ink-seg";
  seg.hidden = true;
  main.before(seg);

  // Mini-player and navigation.
  const mini = doc.createElement("div");
  mini.id = "ink-mini";
  mini.className = "ink-mini";
  mini.hidden = true;
  mini.innerHTML = `<button type="button" class="ink-mini__open" aria-label="Open the Mirror">
      <span class="ink-mini__art is-empty" aria-hidden="true"></span>
      <span class="ink-mini__text"><span class="ink-mini__title">Mirror</span><span class="ink-mini__detail"></span></span>
      <span class="ink-mini__pulse" aria-hidden="true"></span>
      ${ICON("chevron")}
    </button>`;
  const nav = doc.createElement("nav");
  nav.className = "ink-nav";
  nav.setAttribute("aria-label", "Sections");
  const NAV_ICON = { today: "today", live: "live", mirror: "mirror", self: "self", story: "story" };
  nav.innerHTML = SECTIONS.map(([s, label]) => `<button type="button" data-section="${s}"${s === "mirror" ? ' class="ink-nav__mirror"' : ""}>${ICON(NAV_ICON[s])}<span>${label}</span></button>`).join("");
  doc.body.append(mini, nav);

  let segments = readSegments();
  const tabOf = (s) => (s === "today" ? "today" : s === "live" ? "concerts" : s === "mirror" ? "mirror" : s === "self" ? "identity" : storyTab(segments.story));
  nav.addEventListener("click", (e) => {
    const b = e.target.closest("[data-section]");
    if (b) app.setActiveTab(tabOf(b.dataset.section), { record: true });
  });
  mini.querySelector(".ink-mini__open").addEventListener("click", () => app.setActiveTab("mirror", { record: true }));

  // ---- segments
  let section = null;
  function drawSegments() {
    let items = [], current = null, label = "";
    if (section === "live") {
      items = app.liveSegments();
      current = app.liveView();
      label = "Live views";
    } else if (section === "self") {
      const have = new Set(app.selfAvailable());
      items = SELF_SEGMENTS.filter(([s]) => have.has(s)).map(([id, l]) => ({ id, label: l }));
      if (!items.some((i) => i.id === segments.self)) segments.self = "overview";
      current = segments.self;
      label = "Self views";
    } else if (section === "story") {
      items = STORY_SEGMENTS.map(([id, l]) => ({ id, label: l }));
      current = segments.story;
      label = "Story views";
    }
    seg.hidden = items.length < 2;
    html.classList.toggle("ink-has-seg", !seg.hidden);
    if (seg.hidden) { seg.replaceChildren(); return; }
    seg.setAttribute("aria-label", label);
    seg.dataset.section = section;
    seg.innerHTML = `<div class="ink-seg__track">${items.map((i) => `<button type="button" data-seg="${esc(i.id)}"${i.aria ? ` aria-label="${esc(i.aria)}"` : ""}${i.id === current ? ' class="active" aria-current="true"' : ""}>${esc(i.label)}${i.badge ? `<i class="ink-seg__badge" aria-hidden="true">${Number(i.badge)}</i>` : ""}</button>`).join("")}</div>`;
  }
  seg.addEventListener("click", (e) => {
    const b = e.target.closest("[data-seg]");
    if (!b || b.classList.contains("active")) return;
    const id = b.dataset.seg;
    if (section === "live") { app.showLive(id); drawSegments(); }
    else if (section === "self") { segments = writeSegment("self", id); app.showSelf(id); drawSegments(); doc.defaultView?.scrollTo?.({ top: 0, behavior: "instant" }); }
    else if (section === "story") { segments = writeSegment("story", id); app.setActiveTab(storyTab(id), { record: true }); }
  });

  // ---- mini-player: only while something plays, and never over the Mirror
  const art = mini.querySelector(".ink-mini__art");
  let playing = false;
  const showMini = () => {
    const on = playing && section !== "mirror";
    mini.hidden = !on;
    html.classList.toggle("ink-mini-on", on);
  };
  const drawMini = (label) => {
    playing = !label.idle && label.playing;
    mini.classList.toggle("is-playing", !label.idle && label.playing);
    mini.querySelector(".ink-mini__title").textContent = label.title;
    mini.querySelector(".ink-mini__detail").textContent = label.detail;
    mini.querySelector(".ink-mini__open").setAttribute("aria-label", `Open the Mirror: ${label.title}${label.detail ? `, ${label.detail}` : ""}`);
    if (label.artwork) {
      if (art.dataset.src !== label.artwork) {
        art.dataset.src = label.artwork;
        art.style.backgroundImage = `url("${label.artwork.replace(/"/g, "%22")}")`;
      }
      art.classList.remove("is-empty");
    } else { art.classList.add("is-empty"); art.style.backgroundImage = ""; delete art.dataset.src; }
    showMini();
  };
  const player = createMiniPlayer({
    sources: () => ({ spotify: !!getSpotifyConfig()?.clientId && isSpotifyConnected(), android: !!getReadSecret() }),
    start: startListeningProvider,
    stop: stopListeningProvider,
    onLabel: drawMini,
  });

  // ---- the Mirror, a section: its own polling while on screen, the
  // mini-player's reading everywhere else (never both).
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
  function enterMirror() {
    player.stop();
    if (!mirrorPanel) return;
    if (!mirrorPanel.querySelector(".ink-mirror-land")) {
      mirrorPanel.insertAdjacentHTML("beforeend", `<div class="ink-mirror-land ix-art" aria-hidden="true"><span class="ix-art__layer ix-art__layer--accent ix-l-sky"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-far"></span><span class="ix-art__layer ix-art__layer--ink ix-l-far"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-mid"></span><span class="ix-art__layer ix-art__layer--ink ix-l-mid"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-fg"></span><span class="ix-art__layer ix-art__layer--ink ix-l-fg"></span></div>`);
    }
    // After the app has drawn the Mirror (it does so right after this call).
    queueMicrotask(() => {
      drawWave();
      if (waveWatch || typeof MutationObserver !== "function") return;
      let queued = false;
      waveWatch = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; drawWave(); });
      });
      waveWatch.observe(mirrorPanel, { childList: true, subtree: true, characterData: true });
    });
  }
  function leaveMirror() {
    app.stopMirrorPolling();
    waveWatch?.disconnect(); waveWatch = null;
    player.start();
  }

  // ---- following the app's tabs
  let todayDrawn = false, storyDrawn = false, placesDrawn = false;
  function tabChanged(name) {
    const next = sectionOf(name);
    const prev = section;
    section = next;
    if (next === "story" && STORY_TAB.has(name) && segments.story !== STORY_TAB.get(name)) segments = writeSegment("story", STORY_TAB.get(name));
    for (const b of nav.querySelectorAll("[data-section]")) {
      const on = b.dataset.section === next;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    }
    const title = doc.querySelector(".masthead-name");
    const label = SECTIONS.find(([s]) => s === next)?.[1];
    if (title && label) title.textContent = label;
    drawSegments();
    if (next === "self" && prev !== "self") app.showSelf(segments.self);
    if (prev === "mirror" && next !== "mirror") leaveMirror();
    if (next === "mirror" && prev !== "mirror") enterMirror();
    showMini();
    if (name === "today" && !todayDrawn) { todayDrawn = true; app.renderToday(today); }
    if (name === "story" && !storyDrawn) { storyDrawn = true; app.renderStory(story); }
    if (name === "places" && !placesDrawn) { placesDrawn = true; app.renderPlaces(places); }
  }

  player.start();
  return {
    tabChanged,
    /** Live's counts or Self's available views changed: redraw the bar. */
    segmentsChanged() { if (section === "live" || section === "self") drawSegments(); },
    selfSegment: () => segments.self,
    /** Choose a Self view from elsewhere (a door to Self › Discover). */
    setSelfSegment(id) { segments = writeSegment("self", id); if (section === "self") { app.showSelf(segments.self); drawSegments(); } },
    /** Where you are, as the page bar names it: "Story · Archive", "Today". */
    origin() {
      const label = SECTIONS.find(([s]) => s === section)?.[1] || "";
      const on = seg.hidden ? null : seg.querySelector("button.active");
      const part = on ? [...on.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim() : "";
      return part ? `${label} · ${part}` : label;
    },
    refreshToday() {
      if (todayDrawn) app.renderToday(today);
      if (storyDrawn) app.renderStory(story);
      if (placesDrawn) app.renderPlaces(places);
    },
    section: () => section,
    startOn: () => readStartOn(),
    setStartOn: (v) => writeStartOn(v),
    reasons: (c, ctx, escape) => reasonsHTML(decisionReasons(c, ctx), escape),
    player,
  };
}
