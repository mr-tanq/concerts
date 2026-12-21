import { clearWatchConnection, readWatchConnection, saveWatchConnection } from './ticket-watch-store.js';
import { renderTicketWatchList } from './ticket-watch-panel.js';
import { warmupArtists } from "./warmup-setlist-model.js?v=festival-discovery-20261031";
import {canShowFestivalRevisit,hasVisitedFestival} from "./festival-revisit-model.js?v=festival-visit-20261203";
import {festivalArtworkMatchesEdition} from "./festival-artwork.js?v=festival-images-20261111";
import {usableConcertImage,usableConcertImageForArtists} from "./concert-image-quality.js?v=portrait-lineup-20261218";
import { mountWarmupSetlist } from "./warmup-setlists.js?v=play-20261211";
import { setlistTrackNames, createSetlistPlaylist } from "./warmup-spotify-playlist.js";
import { applySetlistEdit, restoreSetlist } from "./setlist-edit.js";
import { removeArchiveRecord, mountArchiveRemoval } from "./archive-remove.js?v=archive-remove-20261025";
import { mutateJSONFiles } from "./github-transaction.js?v=fast-save-20261219";
import { isTributeBilling, normalizeSupportNames } from "./artist-lineup.js";
import { bundledArtistPhoto, mountSupportDiscovery, privateDiscoveryNotice } from "./concert-discovery.js?v=discovery-status-20261218";
import { shareConcertImage } from "./concert-share.js?v=share-photos-20261028";
import { mountTicketSwap, ticketSwapHint, mountTicketSwapCheck } from "./concert-ticketswap.js?v=premium-ticket-intelligence";
import { seasonSummary, listeningWindow } from "./going-season.js?v=season-20261021";

function mountConcertShare(heading, concert) {
  if (!heading || heading.parentElement.classList.contains("concert-share-heading")) return;
  const row = document.createElement("div");
  row.className = "concert-share-heading";
  row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:16px";
  heading.before(row);
  row.append(heading);
  heading.style.minWidth = "0";
  row.append(shareConcertImage(
    { ...concert, artist: displayPlannedArtist(concert.artist, concert) },
    fullDate(concert.date),
    imageFor(concert)
  ));
}

import { mountPractical, updatePractical } from "./concert-practical.js?v=night-details-20261025";
import { mountSchedule, clearScheduleClock, syncScheduleClock, scheduleCountdown, artistLabel } from "./concert-schedule.js?v=013-sets-20261103";
import { buildArchiveView, filterConcerts, searchArchiveConcerts, artistsOf, actuallySeenArtistsOf, venueKey, venueSearchNames } from "./archive-stats.js?v=archive-search-20261016";
import { getGithubConfig, saveGithubConfig, getFile, putFile, putBinaryFile, testConnection, isConflictError } from "./github-api.js";
import { getReadSecret, saveReadSecret, clearReadSecret } from "./relay-config.js";
import { getSpotifyConfig, saveSpotifyConfig, isSpotifyConnected, beginSpotifyLogin, disconnectSpotify } from "./spotify-auth.js";
import { fetchRelayState } from "./relay-client.js";
import { openConcertSearch } from "./concert-search.js?v=discovery-status-20261218";
import { concertSearchState, sameSearchConcert } from "./concert-search-model.js?v=festival-browse-20261031";
import { overlayOpened, pageChanged, startPage, watchSheetRoot } from "./back-nav.js";
import { initSheetGestures } from "./sheet-gestures.js";
import { initMirror, renderMirror, stopPolling as stopMirrorPolling } from "./mirror.js?v=lyrics-match-20261212";
import { makePlayable, playSong } from "./spotify-play.js";
import { initIdentity, renderHero, renderExplore as renderIdentityExplore, openArtistSheet, artistPortrait } from "./identity.js";
import { initRealm, renderRealm } from "./realm.js";
import { computeListeningLife, selectEditorialMoments, renderListeningLife, renderEditorialMoments } from "./self-timeline.js?v=self-20261004-rotation";
import { applyLdeModeFromHash } from "./listening-data/flags.js";
import { applyInkPreviewFromHash, writeInkPreview, writeAppearance, parseRoute } from "./ink/preview.js";
import { captureVaultAuthCallback, landingStatus, sweepHandoff, CALLBACK_TEXT, HANDOFF_TTL_MS } from "./lde/auth-callback.js";

// Listening Vault Magic Link landing: strip the one-time code (and any auth
// parameter) from the address before anything else reads it, including the
// Spotify login handler, which also looks for ?code=. See auth-callback.js.
const vaultCallback = captureVaultAuthCallback();
sweepHandoff();

// ---------- global error visibility ----------
//
// This app is used exclusively on a phone, where the JS console is never
// actually seen. Without this, any uncaught error just fails silently —
// the screen goes blank or stops updating and there's no way to tell why.
// Registered as the very first thing this module does, so it's active
// before any click handler or async chain gets a chance to throw.
let fatalErrors = [];
function showFatalError(text) {
  console.error("Listening Mirror:", text);
  fatalErrors.push(text);
  document.getElementById("fatal-error-bar")?.remove();
  // In the app's own style: a calm card with the details folded away (still
  // there to copy on a phone, where there is no console).
  const bar = document.createElement("div");
  bar.id = "fatal-error-bar";
  bar.className = "error-card";
  bar.setAttribute("role", "alert");
  const title = document.createElement("p");
  title.className = "error-card-title";
  title.textContent = "Something went wrong. Try again.";
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "error-card-dismiss";
  dismiss.textContent = "Dismiss";
  dismiss.addEventListener("click", () => { fatalErrors = []; bar.remove(); });
  bar.append(title, dismiss);
  document.body.appendChild(bar);
}
window.addEventListener("error", (e) => {
  showFatalError((e.error?.stack || e.message || String(e)).slice(0, 2000));
});
window.addEventListener("unhandledrejection", (e) => {
  showFatalError(("Unhandled promise: " + (e.reason?.stack || e.reason?.message || String(e.reason))).slice(0, 2000));
});

const TABS = ["mirror", "realm", "concerts", "identity", "archive"];

// Deck state. Swipes are OPTIMISTIC: the card leaves immediately and the
// GitHub commit runs in the background, because waiting ~2s per swipe for
// three sequential API round-trips made the deck feel broken. If a commit
// fails we surface it and push the card back onto the deck.
let deckQueue = [];
let privateDiscoverySnapshot=null,privateDiscoveryLoad=null,privateDiscoveryAt=0,privateDiscoveryFailed=false;
let privateHidden=[],privatePassed=[],privateSuppressed=[];
const privatePending=new Set();
let privateDecisionRevision=0;
let discoveryMeta = null;
let plannedConcerts = [];
function loadGoingLayout() {
  try {
    return localStorage.getItem("lm_going_layout") === "calendar" ? "calendar" : "list";
  } catch { return "list"; }
}
let goingLayout = loadGoingLayout();
// Going is split by what you've actually committed to: "tickets" (bought),
// "interested" (planned, no ticket yet) or "all". Remembered per browser;
// first visit opens on tickets when there are any.
const GOING_FILTERS = ["tickets", "interested", "all"];
let goingFilter = null;
function loadGoingFilter() {
  try {
    const saved = localStorage.getItem("lm_going_filter");
    if (GOING_FILTERS.includes(saved)) return saved;
  } catch {}
  return ticketedUpcoming().length ? "tickets" : "all";
}
function interestedUpcoming() {
  const now = Date.now();
  const today = dutchToday(now);
  return plannedConcerts.filter(c =>
    c.practical?.ticketBought !== true &&
    ((c.endDate || c.date) >= today ||
      (c.schedule?.date === c.date &&
       Date.parse(c.schedule.end?.at) > now))
  ).sort((a,b) => a.date.localeCompare(b.date));
}
function goingVisible() {
  if (goingFilter === "tickets") return ticketedUpcoming();
  if (goingFilter === "interested") return interestedUpcoming();
  return plannedConcerts;
}
let goingSearchQuery = "";
let goingBody = null;
function ticketedUpcoming() {
  const now = Date.now();
  const today = dutchToday(now);
  return plannedConcerts.filter(c =>
    c.practical?.ticketBought === true &&
    ((c.endDate || c.date) >= today ||
      (c.schedule?.date === c.date &&
       Date.parse(c.schedule.end?.at) > now))
  ).sort((a,b) => a.date.localeCompare(b.date));
}
let goingCalendarMonth = null;
let goingCalendarSelectedDate = null;
let archiveConcerts = [];
let archiveSubjectIndex = new Map();
let archiveView = null;
let archiveSpineDirty = false;
let archiveViewData = null;
// Normal personal listening views use the private Vault only.
// Explicit legacy rollback/comparison remains available for diagnostics.
let listeningData = null;
let vaultStartFailed = false;
const ldeMode = applyLdeModeFromHash();
// Appearance (Settings): Classic Mirror or Ink & Strata (js/ink/preview.js;
// the variable keeps its first name). Classic: nothing of Ink & Strata loads.
// Ink & Strata: entity pages (#/artist, #/night, …) open over the app. A deep
// link is taken off the address now and opened once the data it needs has
// loaded (only in Ink & Strata).
let inkPreview = applyInkPreviewFromHash();
// In Ink & Strata, the shell (TODAY · LIVE · STORY, mini-player,
// full-screen Mirror) replaces the rail; it is decided once, at start.
const inkShellOn = inkPreview;
if (inkShellOn) document.documentElement.classList.add("ink-shell");
let inkShell = null;          // the shell's API once mounted (js/ink/shell.js)
const inkDeepLink = (() => {
  const route = parseRoute(location.hash);
  if (route) { try { history.replaceState(history.state, "", location.pathname + location.search); } catch {} }
  return route;
})();
function selfData() {
  if (ldeMode === "lde") return vaultConcertData();
  return { identityData: archiveViewData?.identityData, timeseriesData: archiveViewData?.timeseriesData };
}
// Concert listening features never read the legacy snapshot, even during
// explicit diagnostic rollback. Missing sections remain unavailable.
function vaultConcertData() {
  const view = listeningData?.view;
  return {
    identityData: view?.sections?.hero === "lde" ? view.identity : null,
    timeseriesData: view?.sections?.timeline === "lde" ? view.timeseries : null,
  };
}
// The vault is read from the start of the page (owner mode only), alongside
// the public files, instead of after them; the views still attach it at the
// same moment as before, so nothing renders earlier or in another order.
let vaultEarly = null;        // Promise of the controller started at init
let vaultChangeWaiting = false;
function beginVaultRead() {
  if (ldeMode !== "lde" || listeningData) return null;
  if (!vaultEarly) {
    vaultEarly = import("./listening-data/app-bridge.js").then(({ createAppListeningData }) => {
      const controller = createAppListeningData({ mode: ldeMode, onChange: onVaultListeningChange });
      // Owner mode never shows the public snapshot; keep an empty placeholder
      // until the user requests the private comparison report.
      controller.setSnapshot(null, null);
      controller.maybeRefresh();
      return controller;
    });
    vaultEarly.catch(() => {});
  }
  return vaultEarly;
}
function onVaultListeningChange() {
  // Data that arrives before the views attach the vault is shown when they do.
  if (!listeningData) { vaultChangeWaiting = true; return; }
  if(!privateSessionCurrent())document.querySelector("dialog.concert-search[data-private-search]")?.close();
  if (archiveViewData) renderSelfPanel();
  // Refresh only the caught-up support suggestions, not the concert deck.
  const support = document.querySelector("#panel-concerts .support-discovery");
  if (support && !deckQueue.length) mountVaultSupport(support);
  // Remove private values from an already-open sheet on sign-out as well.
  for (const section of document.querySelectorAll(".night-warmup")) updateWarmupListening(section);
  refreshPrivateDiscovery(true);
  inkRouter?.refresh();
  inkTodayRefresh();
}
async function startListeningData() {
  if (ldeMode === "off" || listeningData || !archiveViewData) return;
  try {
    const early = beginVaultRead();
    let controller;
    if (early) controller = await early;
    else {
      const { createAppListeningData } = await import("./listening-data/app-bridge.js");
      controller = createAppListeningData({ mode: ldeMode, onChange: onVaultListeningChange });
    }
    if (listeningData) return;
    listeningData = controller;
    listeningData.setSnapshot(archiveViewData.identityData, archiveViewData.timeseriesData);
    listeningData.maybeRefresh();
    if (vaultChangeWaiting) { vaultChangeWaiting = false; onVaultListeningChange(); }
    inkRouter?.refresh();
  } catch (err) {
    // Personal views remain unavailable; only a code-free message is logged.
    console.warn("Listening Vault unavailable");
    listeningData = null;
    vaultStartFailed = true;
    if (archiveViewData) renderSelfPanel();
    inkRouter?.refresh();
  }
}
// Only the explicit Settings comparison needs the legacy snapshot in owner
// mode. Keep a single successful read for this page; a failed read can retry.
let comparisonSnapshotRead = null;
async function loadComparisonSnapshot() {
  if (ldeMode !== "lde" || !listeningData) return;
  if (!comparisonSnapshotRead) {
    const controller = listeningData;
    comparisonSnapshotRead = Promise.all([
      loadJSON("data/identity.json"),
      loadJSON("data/listening-timeseries.json"),
    ]).then(([identity, timeseries]) => {
      controller.setSnapshot(identity, timeseries);
    }).catch(err => {
      comparisonSnapshotRead = null;
      throw err;
    });
  }
  await comparisonSnapshotRead;
}
let exploreFilter = { mode: "all", value: null };
let archiveExploreQuery = "";
// Archive layout: the timeline ("list") or a photo grid. Remembered on this device.
const ARCHIVE_LAYOUT_KEY = "lm_archive_layout";
// "grid" keeps its stored name from the first version: it is the large tiles.
const ARCHIVE_LAYOUTS = [
  { id: "list", label: "Timeline", hint: "Photos along the thread",
    icon: `<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>` },
  { id: "grid", label: "Large tiles", hint: "Two per row, with room and city",
    icon: `<rect x="4" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2"/>` },
  { id: "grid-small", label: "Small tiles", hint: "Three per row, artist and date",
    icon: `<rect x="3.5" y="3.5" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="3.5" width="4.5" height="4.5" rx="1"/><rect x="16" y="3.5" width="4.5" height="4.5" rx="1"/><rect x="3.5" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="16" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="3.5" y="16" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="16" width="4.5" height="4.5" rx="1"/><rect x="16" y="16" width="4.5" height="4.5" rx="1"/>` },
  { id: "wall", label: "Photo wall", hint: "Four per row, photos first",
    icon: `<path d="M3.5 3.5h17v17h-17zM3.5 7.75h17M3.5 12h17M3.5 16.25h17M7.75 3.5v17M12 3.5v17M16.25 3.5v17"/>` },
];
const archiveLayoutInfo = (id) => ARCHIVE_LAYOUTS.find((l) => l.id === id) || ARCHIVE_LAYOUTS[0];
let archiveLayout = (() => { try { return archiveLayoutInfo(localStorage.getItem(ARCHIVE_LAYOUT_KEY)).id; } catch { return "list"; } })();
let dismissedConcerts = [];
let legacyDismissedIds = [];
let pendingWrites = 0;
let syncError = null;

let concertImageBySourceId = new Map();
let concertImageByVenueDate = new Map();
let concertImageByArtist = new Map();
let artistImages = new Map();
let festivalImages = new Map();
let setlists = new Map();

// ---------- tiny helpers ----------

// Required files must never be mistaken for an empty collection.
async function loadRequiredJSON(path, requiredArray) {
  const data = await loadJSON(path);
  if (!data || typeof data !== "object" || Array.isArray(data)
      || !Array.isArray(data[requiredArray])) {
    throw new Error(`Invalid data in ${path}`);
  }
  if (requiredArray === "dismissedIds") {
    for (const key of ["dismissed", "plannedIds", "notAttendedIds"]) {
      if (data[key] != null && !Array.isArray(data[key])) {
        throw new Error(`Invalid ${key} in ${path}`);
      }
    }
  }
  return data;
}

function showTabLoadError(tabs, label) {
  for (const tab of tabs) {
    const root = document.getElementById(`panel-${tab}`);
    root.innerHTML = "";
    const message = el(`<div style="padding:48px var(--gutter)">
      <p class="lede" role="status">Couldn't load ${esc(label)}.</p>
      <p class="footnote">Try loading the page again.</p>
      <button class="plain-act" style="min-height:44px">Try again</button>
    </div>`);
    message.querySelector("button").addEventListener("click", (event) => {
      if (pendingWrites > 0 || queuedWrites > 0) {
        message.querySelector(".footnote").textContent = "Wait for saving to finish, then try again.";
        return;
      }
      event.currentTarget.disabled = true;
      event.currentTarget.textContent = "Reloading";
      location.reload();
    });
    root.appendChild(message);
  }
}

async function loadJSON(path) {
  // "no-cache" = ask the server whether the file changed (ETag) and reuse
  // the stored copy when it didn't: same freshness as "no-store", but an
  // unchanged 1 MB file costs a few hundred bytes instead of 1 MB.
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`Failed to load ${path}: ${res.status}`);
  return res.json();
}

function el(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (m) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]
  ));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayMonth(iso) {
  const [, m, d] = String(iso || "").split("-");
  return m ? `${d} ${MONTHS[Number(m) - 1]}` : "";
}
function fullDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  return y ? `${d} ${MONTHS[Number(m) - 1]} ${y}` : "";
}
function weekdayShort(iso) {
  const dt = new Date(iso + "T00:00:00");
  return dt.toLocaleDateString("en-GB", { weekday: "short" });
}
function yearOf(iso) { return String(iso || "").slice(0, 4); }

function daysUntil(iso) {
  return calendarDaysBetween(dutchToday(), String(iso || ""));
}
function countdownWord(iso) {
  const d = daysUntil(iso);
  if (d < 0) return "Passed";
  if (d === 0) return "Tonight";
  if (d === 1) return "Tomorrow";
  if (d < 7) return `In ${d} days`;
  if (d < 14) return "Next week";
  if (d < 60) return `In ${Math.round(d / 7)} weeks`;
  return `In ${Math.round(d / 30)} months`;
}

// Ten-day work cycle: 30 Sep 2026 was the second evening shift.
const WORK_DAYS = [
  ["1st morning", "orange"], ["2nd morning", "green"],
  ["1st evening", "red"], ["2nd evening", "red"],
  ["1st night", "red"], ["2nd night", "red"],
  ["1st free day", "green"], ["2nd free day", "green"],
  ["3rd free day", "green"], ["4th free day", "orange"],
];
const WORK_COLORS = { green: "#63c786", orange: "#e9a64c", red: "#e86b69" };

function workDayDetails(iso) {
  const [year, month, day] = String(iso || "").split("-").map(Number);
  if (!year || !month || !day) return null;
  const days = Math.round((Date.UTC(year, month - 1, day) - Date.UTC(2026, 8, 30)) / 86400000);
  const index = ((3 + days) % 10 + 10) % 10;
  const [label, category] = WORK_DAYS[index];
  return { label, category };
}

// quiet: lists only flag nights that clash with work (orange / red and not
// yet arranged); a plain free day needs no badge on every row.
function workDayBadge(concert, { quiet = false } = {}) {
  const shift = workDayDetails(concert.date);
  if (!shift) return "";
  const kind = shift.category === "red" ? "freeDay" : shift.category === "orange" ? "lateStart" : null;
  const confirmed = kind && concert.workArrangement?.kind === kind
    && concert.workArrangement?.status === "yes";
  if (quiet && (shift.category === "green" || confirmed)) return "";
  const color = WORK_COLORS[confirmed ? "green" : shift.category];
  const label = confirmed && kind === "freeDay" ? "Free" : shift.label;
  const sticker = confirmed && kind === "lateStart"
    ? '<span style="border:1px solid currentColor;border-radius:999px;padding:1px 6px;font-size:11px">+2</span>'
    : "";
  return `<span class="work-shift" style="--shift-color:${color}">
    <span class="work-shift-dot" aria-hidden="true"></span>${label}${sticker}
  </span>`;
}

// Spell small numbers out. "Twenty-five years" belongs in a sentence about a
// life; "25 years" belongs in a spreadsheet.
const WORDS = ["zero","one","two","three","four","five","six","seven","eight","nine","ten",
  "eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen","twenty",
  "twenty-one","twenty-two","twenty-three","twenty-four","twenty-five","twenty-six","twenty-seven",
  "twenty-eight","twenty-nine","thirty"];
function spell(n) { return WORDS[n] || String(n); }
function titleCase(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

// ---------- images ----------

function normalizeKey(s) {
  return (s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

// The image Podiuminfo exposes is the ARTIST's photo, not concert artwork
// (the URL is literally /img/artist/<id>/...). So the artist name is the
// natural key, and any cached concert featuring that artist yields it —
// which is what rescues records saved before the schema carried sourceId.
function imageFor(rec) {
  if (!rec) return null;
  if (rec.isFestival) {
    const cached=festivalImages.get(rec.sourceUrl);
    if(cached && festivalArtworkMatchesEdition(cached,rec.date)) return cached;
    if(festivalArtworkMatchesEdition(rec.image,rec.date))return rec.image;
    // Last-resort photo of a named, matched lineup artist—not a random
    // stock festival poster or a falsely labelled previous edition.
    const artists=rec.matchedArtists || rec.match?.matchedArtists || [];
    for(const artist of artists){
      const photo=artistImages.get(normalizeKey(artist));
      if(usableConcertImageForArtists(photo,[artist]))return photo;
    }
    return null;
  }

  // Deezer's curated 1000px photo must be checked FIRST. rec.image (set
  // directly from the concert's own source page — Podiuminfo's artist
  // thumbnails run around ~100px) used to be checked before this, which
  // meant it permanently won even when a far better Deezer photo existed
  // for the exact same artist — that mismatch between this comment and the
  // actual order was the real cause of "blurry" (upscaled tiny thumbnail)
  // photos on the Tonight/Discover stage.
  const billedArtists = [rec.artist, ...(Array.isArray(rec.lineup)?rec.lineup:[])];
  const validPhoto = url => usableConcertImageForArtists(url,billedArtists);
  const byName = artistImages.get(normalizeKey(rec.artist));
  if (validPhoto(byName)) return byName;

  if (validPhoto(rec.image)) return rec.image;

  const cached = concertImageByArtist.get(normalizeKey(rec.artist));
  if (validPhoto(cached)) return cached;

  let sid = (!rec.source || rec.source === "podiuminfo") && rec.sourceId ? String(rec.sourceId) : null;
  if (!sid) {
    const m = String(rec.id || "").match(/podiuminfo-(\d+)/) ||
              String(rec.recommendationId || "").match(/podiuminfo-(\d+)/);
    if (m) sid = m[1];
  }
  if (sid && validPhoto(concertImageBySourceId.get(sid))) return concertImageBySourceId.get(sid);

  if (rec.venue && rec.date) {
    const hit = concertImageByVenueDate.get(`${normalizeKey(rec.venue)}|${rec.date}`);
    if (validPhoto(hit)) return hit;
  }
  return null;
}

// Photos are applied from JS rather than inlined into the markup so a URL
// containing quotes can never break out of a style attribute.
// Photos load when they come near the screen, not all at once: opening the
// Archive used to request ~100 photos for a screen that shows five.
const lazyPhotos = typeof IntersectionObserver === "function"
  ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const node = entry.target;
        lazyPhotos.unobserve(node);
        if (node.dataset.lazyBg) {
          node.style.backgroundImage = node.dataset.lazyBg;
          node.style.setProperty("--photo", node.dataset.lazyBg);
          delete node.dataset.lazyBg;
        }
      }
    }, { rootMargin: "700px 0px" })
  : null;

function setPhoto(node, url, record=null) {
  if(!node)return false;
  if(record?.artist&&!record.isFestival)
    node.dataset.photoArtist=normalizeKey(record.artist);
  // No observer (older browser, or this function run on its own in a test):
  // paint straight away, as before.
  const observer=typeof lazyPhotos==="undefined"?null:lazyPhotos;
  const safe=usableConcertImage(url);
  if(!safe){
    node.classList.add('is-empty');
    node.style.removeProperty('background-image');
    node.style.removeProperty('--photo');
    delete node.dataset.lazyBg;
    observer?.unobserve(node);
    return false;
  }
  node.classList.remove('is-empty');
  const css='url("'+safe.replace(/"/g,'%22')+'")';
  if(!observer||node.style.backgroundImage===css){
    node.style.backgroundImage=css;
    node.style.setProperty?.('--photo',css);
    return true;
  }
  node.dataset.lazyBg=css;
  observer.observe(node);
  return true;
}

// Deezer enrichment is a separate GitHub Action. A newly planned concert
// can appear ~10-30s *before* its new artist photo is committed. Refresh a
// bounded number of times, and update mounted cards/sheets in-place rather
// than forcing the user to reload (or resetting their open details view).
let artistPhotoTimer=null;
let artistPhotoAttempts=0;
let artistPhotoRequest=null;
let lastArtistPhotoFetch=0;
const ARTIST_PHOTO_RETRY_LIMIT=8;
const ARTIST_PHOTO_RETRY_MS=20_000;
function hasPendingPlannedPhoto() {
  return plannedConcerts.some(c=>!c.isFestival&&c.artist
    &&!usableConcertImage(artistImages.get(normalizeKey(c.artist))));
}
function repaintNewArtistPhotos(){
  document.querySelectorAll('[data-photo-artist]').forEach(node=>{
    const photo=usableConcertImageForArtists(artistImages.get(node.dataset.photoArtist),[node.dataset.photoArtist]);
    if(photo) setPhoto(node,photo);
  });
}
async function refreshArtistImages() {
  if(document.hidden||artistPhotoRequest||!hasPendingPlannedPhoto())return;
  if(Date.now()-lastArtistPhotoFetch<10_000)return;
  lastArtistPhotoFetch=Date.now();
  artistPhotoRequest=loadJSON('data/artist-images.json?refresh='+Date.now())
    .then(data=>{
      for(const [key,entry] of Object.entries(data?.artists||{})){
        const photo=usableConcertImageForArtists(entry?.image,[key]);
        if(photo)artistImages.set(key,photo);
      }
      repaintNewArtistPhotos();
    })
    .catch(error=>console.warn('Artist photo refresh unavailable:',error))
    .finally(()=>{artistPhotoRequest=null;});
  return artistPhotoRequest;
}
function watchForNewArtistPhotos(){
  if(artistPhotoTimer||!hasPendingPlannedPhoto())return;
  artistPhotoAttempts=0;
  artistPhotoTimer=setInterval(()=>{
    if(!hasPendingPlannedPhoto()||artistPhotoAttempts>=ARTIST_PHOTO_RETRY_LIMIT){
      clearInterval(artistPhotoTimer);artistPhotoTimer=null;return;
    }
    if(document.hidden)return;
    artistPhotoAttempts++;
    void refreshArtistImages();
  },ARTIST_PHOTO_RETRY_MS);
}

// ---------- staleness shield ----------
//
// GitHub Pages serves data/*.json through a CDN that can keep returning the
// previous version for minutes after a commit, which made freshly dismissed
// concerts reappear on refresh. Filter against history AND a short local
// record of what was just acted on, since the history file can be stale too.

const RECENT_KEY = "lm_recently_handled";
const RECENT_TTL_MS = 30 * 60 * 1000;

function loadRecentlyHandled() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "{}");
    const now = Date.now();
    return Object.fromEntries(Object.entries(raw).filter(([, t]) => now - t < RECENT_TTL_MS));
  } catch { return {}; }
}
function markRecentlyHandled(id) {
  const map = loadRecentlyHandled();
  map[id] = Date.now();
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(map)); } catch {}
}
function clearRecentlyHandled(ids) {
  const map = loadRecentlyHandled();
  for (const id of ids) delete map[id];
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(map)); } catch {}
}
function filterStaleRecommendations(concerts, historyData) {
  const dismissed = new Set(historyData?.dismissedIds || []);
  const planned = new Set(historyData?.plannedIds || []);
  const recent = new Set(Object.keys(loadRecentlyHandled()));
  const today=dutchToday();
  return concerts.filter(c=>!isTributeBilling(c)&&(c.endDate||c.date)>=today&&!recent.has(c.id)&&!planned.has(c.id)
    &&(!dismissed.has(c.id)||canShowFestivalRevisit(c,historyData)));
}

// ---------- serialized, conflict-safe repo writes ----------
//
// Swipes are optimistic, so several writes can fire within a second. Running
// them concurrently meant they all read the same file sha, the first PUT won
// and the rest failed. Every mutation goes through one serial queue, and
// each attempt re-reads state and re-applies its change, so a conflict is
// resolved by rebasing rather than overwriting.

let writeChain = Promise.resolve();
let queuedWrites = 0;

function enqueue(task) {
  queuedWrites++;
  const run = writeChain.then(task, task).finally(() => { queuedWrites--; });
  writeChain = run.catch(() => {});
  return run;
}

async function mutate(paths, applyFn, message, attempts = 4) {
  return mutateJSONFiles(getGithubConfig(), paths, applyFn, message, attempts);
}

// ---------- remote writes ----------

function plannedRecordFrom(rec) {
  return {
    id: `planned-${String(rec.id).replace(/^rec-/, "")}`,
    source: rec.source || "podiuminfo",
    sourceId: rec.sourceId ?? null,
    artist: rec.artist,
    lineup: rec.lineup || [],
    supportingArtists: rec.supportingArtists || [],
    date: rec.date,
    time: rec.time || null,
    venue: rec.venue,
    city: rec.city,
    country: rec.country,
    isFestival: rec.isFestival || false,
    ...(rec.isFestival ? {festivalName:rec.festivalName || rec.artist,endDate:rec.endDate || rec.date} : {}),
    image: rec.image || null,
    ticketUrl: rec.ticketUrl || null,
    sourceUrl: rec.sourceUrl || null,
    ...(rec.manualSearch ? { manualSearch: rec.manualSearch } : {}),
    ...(rec.officialUrl ? { officialUrl: rec.officialUrl } : {}),
    recommendationId: rec.id,
    planning: { plannedAt: new Date().toISOString(), originalScore: rec.match?.score ?? null },
  };
}

async function addSearchConcertRemote(concert) {
  const RECS = "data/recommendations.json", PLANNED = "data/planned.json";
  const HIST = "data/recommendation-history.json", ARCHIVE = "data/archive.json";
  if (!concert.id || !concert.artist || !concert.venue || !concert.city || !/^\d{4}-\d{2}-\d{2}$/.test(concert.date) || (concert.endDate || concert.date) < dutchToday()) throw new Error("This concert is no longer upcoming. Please search again.");
  pendingWrites++; renderSaving();
  try {
    const saved = await enqueue(() => mutate([RECS, PLANNED, HIST, ARCHIVE], files => {
      const history = files[HIST];
      const existing = concertSearchState(concert, {
        recommendations: files[RECS].concerts, planned: files[PLANNED].concerts,
        dismissed: history.dismissed || [], archived: files[ARCHIVE].concerts,
        dismissedIds: history.dismissedIds || [], plannedIds: history.plannedIds || [],
      });
      if (existing) {
        const error = new Error(existing === "In Set aside" ? "This is in Set aside. Bring it back from there." : existing);
        error.concertState = existing;
        throw error;
      }
      const now = new Date().toISOString();
      files[RECS].concerts.unshift({ ...concert, discoveredAt: now, lastSeenAt: now });
      files[RECS].meta.lastUpdated = now;
      return [RECS];
    }, `chore: add ${concert.id} to Deciding (app)`));
    clearRecentlyHandled([concert.id]);
    deckQueue = filterStaleRecommendations(saved[RECS].concerts, saved[HIST]);
    privateSuppressed=[];
    applyPrivateDeck();
    document.querySelector('#panel-concerts [data-v="stage"] i')?.replaceChildren(String(deckQueue.length));
  } finally { pendingWrites--; renderSaving(); }
}

async function planConcertRemote(rec) {
  const RECS = "data/recommendations.json";
  const PLANNED = "data/planned.json";
  const HIST = "data/recommendation-history.json";

  await mutate([RECS, PLANNED, HIST], (f) => {
    const recs = f[RECS], planned = f[PLANNED], history = f[HIST];

    const idx = recs.concerts.findIndex((c) => c.id === rec.id);
    if (idx !== -1) {
      recs.concerts.splice(idx, 1);
      recs.meta.lastUpdated = new Date().toISOString();
    }

    const record = plannedRecordFrom(rec);
    const dup = planned.concerts.some(c => sameSearchConcert(c, record));
    // Already planned: touch nothing, so a repeated Interested makes no commit.
    if (!dup) {
      planned.concerts.push(record);
      planned.meta.lastUpdated = new Date().toISOString();
    }

    if (!history.plannedIds.includes(rec.id)) history.plannedIds.push(rec.id);
    // Revisited festivals leave Set aside when explicitly planned.
    history.dismissedIds=(history.dismissedIds||[]).filter(id=>id!==rec.id);
    history.dismissed=(history.dismissed||[]).filter(d=>d.id!==rec.id);
  }, `chore: plan ${rec.id} (app)`);
}

async function dismissConcertRemote(rec) {
  const RECS = "data/recommendations.json";
  const HIST = "data/recommendation-history.json";

  await mutate([RECS, HIST], (f) => {
    const recs = f[RECS], history = f[HIST];

    const idx = recs.concerts.findIndex((c) => c.id === rec.id);
    if (idx !== -1) {
      recs.concerts.splice(idx, 1);
      recs.meta.lastUpdated = new Date().toISOString();
    }
    if (!history.dismissedIds.includes(rec.id)) history.dismissedIds.push(rec.id);

    // A full snapshot, not just the id — otherwise a set-aside concert is
    // unreviewable and unrestorable.
    if (!Array.isArray(history.dismissed)) history.dismissed = [];
    // A second Pass snapshots the new lineup, so the same artists never
    // automatically bring this festival back a second time.
    history.dismissed=history.dismissed.filter(d=>d.id!==rec.id);
    const {festivalUpdate,...clean}=rec;
    history.dismissed.unshift({...clean,dismissedAt:new Date().toISOString()});
  }, `chore: dismiss ${rec.id} (app)`);
}

async function restoreConcertsRemote(recsToRestore, legacyIdsToRestore = []) {
  const RECS = "data/recommendations.json";
  const HIST = "data/recommendation-history.json";
  const restoringIds = new Set([...recsToRestore.map((r) => r.id), ...legacyIdsToRestore]);

  await mutate([RECS, HIST], (f) => {
    const recs = f[RECS], history = f[HIST];

    history.dismissedIds = (history.dismissedIds || []).filter((id) => !restoringIds.has(id));
    history.dismissed = (history.dismissed || []).filter((d) => !restoringIds.has(d.id));

    for (const rec of recsToRestore) {
      if (recs.concerts.some((c) => c.id === rec.id)) continue;
      const { dismissedAt, festivalUpdate, ...clean } = rec;
      recs.concerts.push(clean);
    }
    recs.concerts.sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));
    recs.meta.lastUpdated = new Date().toISOString();
  }, `chore: restore ${restoringIds.size} concert(s) (app)`);
  clearRecentlyHandled(restoringIds);
}

async function unplanConcertRemote(plannedRec) {
  const RECS = "data/recommendations.json";
  const PLANNED = "data/planned.json";
  const HIST = "data/recommendation-history.json";
  const recId = plannedRec.recommendationId || String(plannedRec.id || "").replace(/^planned-/, "rec-");

  await mutate([RECS, PLANNED, HIST], (f) => {
    const recs = f[RECS], planned = f[PLANNED], history = f[HIST];

    const idx = planned.concerts.findIndex((c) => c.id === plannedRec.id);
    if (idx !== -1) {
      planned.concerts.splice(idx, 1);
      planned.meta.lastUpdated = new Date().toISOString();
    }

    // Drop it from the exclude-list, otherwise discovery keeps filtering it
    // out and it can never come back.
    history.plannedIds = (history.plannedIds || []).filter((id) => id !== recId);

    if (!recs.concerts.some((c) => c.id === recId)) {
      recs.concerts.push({
        id: recId,
        source: plannedRec.source || "podiuminfo",
        sourceId: plannedRec.sourceId ?? null,
        artist: plannedRec.artist,
        lineup: plannedRec.lineup || [],
        supportingArtists: plannedRec.supportingArtists || [],
        matchedArtists: [plannedRec.artist],
        date: plannedRec.date,
        time: plannedRec.time || null,
        venue: plannedRec.venue,
        city: plannedRec.city,
        country: plannedRec.country || "??",
        isFestival: plannedRec.isFestival || false,
        image: plannedRec.image || null,
        ticketUrl: plannedRec.ticketUrl || null,
        sourceApis: plannedRec.sourceApis || ["podiuminfo"],
        sourceUrl: plannedRec.sourceUrl || null,
        ...(plannedRec.manualSearch ? { manualSearch: plannedRec.manualSearch } : {}),
        ...(plannedRec.officialUrl ? { officialUrl: plannedRec.officialUrl } : {}),
        match: {
          score: plannedRec.planning?.originalScore ?? 50,
          label: "Strong match",
          matchedBy: "direct",
          reason: `Known artist: ${plannedRec.artist}`,
          matchedArtists: [plannedRec.artist],
        },
        discoveredAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      });
      recs.concerts.sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));
      recs.meta.lastUpdated = new Date().toISOString();
    }
  }, `chore: unplan ${plannedRec.id} (app)`);

  clearRecentlyHandled([recId]);
  return recId;
}

async function saveConcertNoteRemote(concert, text) {
  const ARCH = "data/archive.json";
  const saved = await mutate([ARCH], (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    row.notes = text || null;
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
  }, `chore: note on ${concert.id} (app)`);
  return saved[ARCH];
}

// A hand-picked photo for a night (and, for a regular show, for the artist):
// fixes the automatic lookup choosing someone else with the same name.
// Marked source "manual" so the enrichment job never replaces it. A null url
// means "no photo" — better a quiet card than the wrong person.
async function saveConcertPhotoRemote(concert, url) {
  const ARCH = "data/archive.json", IMAGES = "data/artist-images.json";
  const forArtist = !concert.isFestival && concert.artist;
  const paths = forArtist ? [ARCH, IMAGES] : [ARCH];
  const saved = await mutate(paths, (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    row.image = url || null;
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
    if (forArtist) {
      const images = f[IMAGES];
      images.artists ||= {};
      images.artists[normalizeKey(concert.artist)] = {
        name: concert.artist, image: url || null, source: "manual",
        note: "Chosen in the app.", checkedAt: new Date().toISOString(),
      };
    }
  }, `chore: ${url ? "set" : "clear"} photo for ${concert.id} (app)`);
  return saved[ARCH];
}

async function saveSeenArtistsRemote(concert, seenNames) {
  const ARCH = "data/archive.json";
  const saved = await mutate([ARCH], (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    row.seenArtists = seenNames;
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
  }, `chore: update who was seen at ${concert.id} (app)`);
  return saved[ARCH];
}

// For the night the archive simply didn't record everyone who played —
// most often a support act that never made it into the source data.
// Added into lineup (festivals) or supportingArtists (everything else),
// and into seenArtists too: adding someone here already means you
// remember them being there.
async function addLineupArtistRemote(concert, name) {
  const ARCH = "data/archive.json";
  const saved = await mutate([ARCH], (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    if (row.isFestival) {
      if (!Array.isArray(row.lineup)) row.lineup = [];
      if (!row.lineup.includes(name)) row.lineup.push(name);
    } else {
      if (!Array.isArray(row.supportingArtists)) row.supportingArtists = [];
      if (!row.supportingArtists.includes(name)) row.supportingArtists.push(name);
    }
    if (Array.isArray(row.seenArtists) && !row.seenArtists.includes(name)) row.seenArtists.push(name);
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
  }, `chore: add ${name} to ${concert.id} (app)`);
  return saved[ARCH];
}

// ---------- saving indicator ----------

// Saving feedback as a small toast above the rail: "Saving…" while writes
// are in flight, a brief "Saved" when they finish, the error when one fails.
let savingWasShown = false;
let savedTimer = null;
function renderSaving() {
  const show = (kind, text) => {
    let node = document.getElementById("saving");
    if (!node) {
      node = el(`<div class="saving" id="saving" role="status" aria-live="polite"></div>`);
      document.body.appendChild(node);
    }
    node.className = `saving is-${kind}`;
    node.textContent = text;
  };
  clearTimeout(savedTimer);
  if (syncError) {
    show("bad", syncError);
    savingWasShown = false;
    setTimeout(() => { syncError = null; renderSaving(); }, 6000);
    return;
  }
  if (pendingWrites > 0) {
    show("busy", "Saving…");
    savingWasShown = true;
    return;
  }
  if (savingWasShown) {
    savingWasShown = false;
    show("done", "Saved");
    savedTimer = setTimeout(() => document.getElementById("saving")?.remove(), 1600);
    return;
  }
  document.getElementById("saving")?.remove();
}

// ==========================================================================
// ARCHIVE — the spine
// ==========================================================================

function refreshArchiveViews(archiveData) {
  renderArchive(archiveData);
  inkTodayRefresh();
  if (!archiveViewData) return;
  renderSelfPanel();
  renderRealmPanel();
}

function renderSelfPanel() {
  const { identityData, timeseriesData } = selfData();
  initIdentity({ el, esc, openArtistPage: inkPreview ? (name) => openInk(inkArtistRoute(name)) : null,
    // Ink & Strata: an artist opens their page instead of the sheet.
    artistPage: (name) => { if (!inkShell || !name) return false; openInk(inkArtistRoute(name)); return true; } }, artistImages, archiveConcerts);
  const selfPanel = document.getElementById("panel-identity");
  // A refresh (including sign-out) invalidates any deferred private draw.
  selfPanel._pendingTimelineRender = null;
  selfPanel.innerHTML = "";

  const heroRoot = el(`<div id="self-hero-root"></div>`);
  selfPanel.appendChild(heroRoot);
  const loadingIdentity = ldeMode === "lde" && !vaultStartFailed && !identityData &&
    (!listeningData || (listeningData.auth.isSignedIn() && listeningData.vaultState === "unknown"));
  const hasIdentity = renderHero(heroRoot, identityData, { loading: loadingIdentity });
  // Classic shows Wrapped under the hero. In Ink the same player lives in
  // Story's Years: inkOpenWrapped mounts it on demand, not in hidden Self.
  if (!inkShell) mountSelfWrapped(selfPanel);

  // Stories first (what this week says about you), then the long view, then
  // the plain rankings. "Recent listening" is left to Mirror, which shows
  // what's playing live.
  if (hasIdentity && timeseriesData) {
    const momentsRoot = el(`<div id="self-moments-root"></div>`);
    selfPanel.appendChild(momentsRoot);
    selfPanel.appendChild(el(`<div class="section-heading">Your listening life</div>`));
    const lifeRoot = el(`<div id="self-life-root"></div>`);
    selfPanel.appendChild(lifeRoot);

    const renderTimeline = () => {
      const life = computeListeningLife(timeseriesData, archiveConcerts, { maxTraces: 10 });
      const moments = selectEditorialMoments(life.traces, { storyWeek: life.storyWeek });
      renderEditorialMoments(momentsRoot, moments,
        { el, esc, photoFor: (name) => usableConcertImage(artistImages.get(normalizeKey(name))) },
        (name) => openArtistSheet(name));
      renderListeningLife(lifeRoot, life, { el, esc }, (name) => openArtistSheet(name));
    };
    // Ink groups the same roots into Overview below. Don't compute or
    // request editorial artwork until that segment is actually visible.
    if (inkShell) selfPanel._pendingTimelineRender = renderTimeline;
    else renderTimeline();
  }
  if (hasIdentity) {
    const exploreRoot = el(`<div id="self-explore-root"></div>`);
    selfPanel.appendChild(exploreRoot);
    renderIdentityExplore(exploreRoot, identityData);
  }

  // The long view ends where it is most detailed: every play, newest first.
  mountSelfHistory(selfPanel);
  if (inkShell) arrangeInkSelf(selfPanel, hasIdentity);
}

// Ink & Strata: Self in four views, the same parts as above, one view at a
// time (Overview · Artists & Tracks · History · Discover). Classic keeps
// the single long page.
let inkSelfHas = { artists: false };
let inkSelfDiscoverRoot = null;
function inkSelfAvailable() {
  return ["overview", inkSelfHas.artists && "artists", ldeMode !== "off" && "history", ldeMode !== "off" && "discover"].filter(Boolean);
}
function arrangeInkSelf(selfPanel, hasIdentity) {
  inkSelfHas = { artists: !!hasIdentity };
  const group = (id, nodes) => {
    const g = el(`<div class="ink-self-view" data-self-view="${id}"></div>`);
    for (const n of nodes) if (n) g.appendChild(n);
    return g;
  };
  const explore = selfPanel.querySelector("#self-explore-root");
  // The Year in Record plays from Story's Years here (Self keeps it in Classic).
  const overview = [...selfPanel.children].filter((n) => n !== explore && n !== selfHistoryRoot && n !== selfWrappedRoot);
  const views = [group("overview", overview)];
  if (explore) views.push(group("artists", [explore]));
  if (selfHistoryRoot) views.push(group("history", [selfHistoryRoot]));
  // Discover has no persistent controls. A new root per Self refresh
  // detaches any previous private results and invalidates their async draw.
  if (ldeMode !== "off") {
    inkSelfDiscoverRoot = el(`<div class="ink-self-discover"></div>`);
    views.push(group("discover", [inkSelfDiscoverRoot]));
  }
  selfPanel.replaceChildren(...views);
  showInkSelf(inkShell.selfSegment());
  inkShell.segmentsChanged();
}
function showInkSelf(id) {
  const panel = document.getElementById("panel-identity");
  const have = inkSelfAvailable();
  const want = have.includes(id) ? id : "overview";
  for (const v of panel.querySelectorAll(":scope > .ink-self-view")) v.hidden = v.dataset.selfView !== want;
  if (want === "overview" && panel.classList.contains("active") && panel._pendingTimelineRender) {
    const render = panel._pendingTimelineRender;
    panel._pendingTimelineRender = null;
    render();
  }
  if (want === "history" && panel.classList.contains("active")) startSelfHistory();
  if (want === "discover" && panel.classList.contains("active")) renderInkSelfDiscover();
}
// Music discovery, from the listening and the similarity cache in the vault.
function renderInkSelfDiscover() {
  const host = inkSelfDiscoverRoot;
  const visible = () => host && host === inkSelfDiscoverRoot && host.isConnected
    && host.parentElement?.hidden === false
    && document.getElementById("panel-identity").classList.contains("active");
  if (!visible() || host._discoverLoading) return;
  // Share the pending module load and check visibility again after each
  // await: switching away must not start a hidden similarity read.
  host._discoverLoading = true;
  loadInk().then(() => visible() ? import("./ink/discover.js") : null).then((mod) => {
    if (mod && visible()) mod.renderMusicDiscover(host, { ...inkContext(), openRoute: (route) => openInk(route) });
  }).catch((err) => {
    if (visible()) { console.error(err); host.textContent = "Discover could not load."; }
  }).finally(() => { host._discoverLoading = false; });
}

// LDE.6c: the owner's listening history, play by play, from the vault. Only
// with the LDE flag on (the bridge is never loaded otherwise). The element
// persists across Self re-renders so its pages and filters survive them.
let selfHistoryRoot = null;
let selfHistoryReady = null;
let historyArtwork = null;
let historyArtworkPending = null;
function mountSelfHistory(selfPanel) {
  if (ldeMode === "off") return;
  if (!selfHistoryRoot) {
    selfHistoryRoot = el(`<section id="self-history-root" class="history" aria-labelledby="history-heading"></section>`);
  }
  selfPanel.appendChild(selfHistoryRoot);
  // Classic shows History inline. In Ink, the root exists for the segment
  // but its reader starts only when that segment is actually on screen.
  if (!inkShell) startSelfHistory();
}

function startSelfHistory() {
  if (!selfHistoryRoot || selfHistoryReady) return;
  selfHistoryReady = Promise.all([import("./listening-data/app-bridge.js"), loadHistoryArtwork(), import("./artwork-lookup.js")])
    .then(([{ mountListeningHistory }, , lookup]) => {
      // Covers missing from the bundled set come from the public catalogues
      // (iTunes, then MusicBrainz / Cover Art Archive), as in Wrapped and Mirror.
      const coverFor = ({ artist, album, track }) => (album ? lookup.findAlbumArtwork({ artist, album }) : lookup.findArtwork({ artist, track }));
      return mountListeningHistory(selfHistoryRoot, { el, esc, artworkFor: localHistoryArtwork, coverFor, playSong });
    })
    .catch(() => { selfHistoryRoot.innerHTML = ""; });
}

// LDE.7: Wrapped, one story deck per year, from the vault. Only with the LDE
// flag on (Compare only or Vault); Self's own statistics are untouched. The
// element persists across Self re-renders, like the history.
let selfWrappedRoot = null;
let selfWrappedReady = null;   // the Wrapped view's API (open a year's deck), once loaded
const WRAPPED_HOME = "GR";
function mountSelfWrapped(selfPanel) {
  if (ldeMode === "off") return;
  if (!selfWrappedRoot) {
    selfWrappedRoot = el(`<section id="self-wrapped-root" class="wrapped" aria-labelledby="wrapped-heading"></section>`);
    // The same local thumbnails as the history (public catalog, this site only).
    selfWrappedReady = Promise.all([import("./listening-data/app-bridge.js"), loadHistoryArtwork(), import("./artwork-lookup.js")])
      .then(([{ mountWrapped }, , lookup]) => {
        // Album and song covers come from the public catalogues (iTunes, then
        // MusicBrainz / Cover Art Archive), the same lookup as Mirror's.
        const coverFor = ({ artist, album, track }) => (album ? lookup.findAlbumArtwork({ artist, album }) : lookup.findArtwork({ artist, track }));
        // Song facts (a 30-second preview, the release year) and artist
        // countries, from the same public catalogues. "Home" in Home and away
        // is Greece, the owner's country (not config.json's map location).
        return mountWrapped(selfWrappedRoot, { el, esc, artworkFor: localHistoryArtwork, coverFor, live: wrappedLiveData,
          songFor: lookup.findSongInfo, playSong, countryFor: lookup.findArtistCountry, home: WRAPPED_HOME });
      })
      .catch(() => { selfWrappedRoot.innerHTML = ""; return null; });
  }
  selfPanel.appendChild(selfWrappedRoot);
}

// The Year in Record's encore: the concert archive and artist origins this
// app already shows (public site data), read when a deck opens.
function wrappedLiveData() {
  return { concerts: archiveConcerts, origins: archiveViewData?.originsData?.artists || {}, setlists, planned: plannedConcerts };
}

async function loadHistoryArtwork() {
  if (historyArtwork) return historyArtwork;
  // History and Wrapped can mount concurrently. Share the fetch and decode,
  // keep successful artwork for this page, and allow a later retry on failure.
  if (!historyArtworkPending) {
    historyArtworkPending = (async () => {
      try {
        const response = await fetch("data/history-artwork.json", {
          cache: "no-cache", redirect: "error", signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) return null;
        const artwork = await response.json();
        if (artwork) historyArtwork = artwork;
        return artwork;
      } catch { return null; }
    })().finally(() => { historyArtworkPending = null; });
  }
  return historyArtworkPending;
}

// Translate a public catalog match into a local static thumbnail path.
function localHistoryArtwork({ artist, album }) {
  if (!artist) return {};
  const key = normalizeKey(artist);
  const release = normalizeKey(album);
  const thumbnail = (file) => typeof file === "string" && /^[a-f0-9]{32}\.webp$/.test(file)
    ? `assets/history-artwork/${file}` : null;
  return {
    album: thumbnail(historyArtwork?.albums?.[key]?.[release]),
    artist: thumbnail(historyArtwork?.artists?.[key]) || bundledArtistPhoto(key) || artistImages.get(key),
  };
}

function renderRealmPanel() {
  const { originsData } = archiveViewData;
  initRealm({ el, esc }, archiveConcerts);
  const confidentlySeenArtists = new Set();
  for (const c of archiveConcerts) {
    for (const name of actuallySeenArtistsOf(c)) {
      confidentlySeenArtists.add(normalizeKey(name));
    }
  }
  renderRealm(document.getElementById("panel-realm"), originsData, confidentlySeenArtists);
}

function renderArchive(archiveData) {
  archiveConcerts = archiveData.concerts || [];
  archiveSubjectIndex = buildArchiveSubjectIndex(archiveConcerts);
  const visitNotice = document.querySelector("#panel-concerts .stage .festival-visit-notice");
  if (visitNotice) visitNotice.style.display = hasVisitedFestival(deckQueue[0], archiveConcerts) ? "" : "none";
  const inkReasons = document.querySelector("#panel-concerts .stage .ink-reasons");
  if (inkReasons && deckQueue[0]) inkReasons.outerHTML = inkStageReasons(deckQueue[0]);
  archiveView = buildArchiveView(archiveConcerts, new Date(dutchToday() + "T12:00:00"));
  const root = document.getElementById("panel-archive");
  root.innerHTML = "";

  root.appendChild(openingStatement(archiveView));

  const anniversary = anniversaryLine(archiveView) || forgottenMemoryLine();
  if (anniversary) root.appendChild(anniversary);

  root.appendChild(el(`<div id="explore-root"></div>`));
  root.appendChild(el(`<div id="spine-root"></div>`));
  renderExplore();
}

// The archive's headline numbers written as a sentence. Four stat tiles say
// "here is some data"; a sentence says "here is your life".
function openingStatement(view) {
  const {
    totalConcerts, festivals, venues, cities,
    uniqueArtists, artistAppearances, reviewedConcerts
  } = view.overview;
  const firstYear = yearOf(view.milestones.first?.date);
  const lastYear = yearOf(view.milestones.latest?.date);
  const span = firstYear && lastYear ? Number(lastYear) - Number(firstYear) + 1 : 0;
  const firstCity = view.milestones.first?.city;
  const topCity = view.patterns.topCities[0]?.name;

  const journey = firstCity && topCity && firstCity !== topCity
    ? `From ${esc(firstCity)} to ${esc(topCity)}.`
    : firstCity ? `It started in ${esc(firstCity)}.` : "";

  const node = el(`
    <div class="opening">
      <p class="lede">
        ${totalConcerts} nights.<br>
        ${span ? `${titleCase(spell(span))} years.<br>` : ""}
        <em>${journey}</em>
      </p>
      <dl class="opening-stats">
        <div><dt>Artists</dt><dd>${uniqueArtists}</dd></div>
        <div><dt>Rooms</dt><dd>${venues}</dd></div>
        <div><dt>Cities</dt><dd>${cities}</dd></div>
        <div><dt>Festivals</dt><dd>${festivals}</dd></div>
      </dl>
      <dl class="opening-signature">
        ${view.signature.topArtist ? `<div><dt>Most seen</dt><dd><b>${esc(view.signature.topArtist.name)}</b><span>${view.signature.topArtist.count}×</span></dd></div>` : ""}
        ${view.signature.topVenue ? `<div><dt>Your room</dt><dd><b>${esc(view.signature.topVenue.name)}</b><span>${view.signature.topVenue.count}×</span></dd></div>` : ""}
      </dl>
      <details class="archive-counts">
        <summary class="archive-counts-toggle" aria-label="About these counts" title="About these counts">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".6" fill="currentColor"/></svg>
        </summary>
        <p class="opening-figures">
          ${artistAppearances} performances in all${view.peakYear ? `; the busiest year was ${esc(view.peakYear.name)} with ${view.peakYear.count} nights` : ""}.
          An ember dot in the timeline marks the first time you saw an artist.
          Each artist counts once per show, including support and festival acts marked as seen.
          You've reviewed who you saw at ${reviewedConcerts} of ${totalConcerts} shows.
          ${reviewedConcerts < totalConcerts ? "Other shows use their listed lineup until you review them." : ""}
        </p>
      </details>
    </div>
  `);
  return node;
}

// The single most affecting thing the archive knows: that tonight is an
// anniversary. Given its own line rather than buried under a heading.
function anniversaryLine(view) {
  const hits = view.onThisDay;
  if (!hits.length) return null;
  const node = el('<div class="anniversary"><p class="whisper">On this day</p></div>');
  for (const c of hits) {
    const line = el(`<p class="anniversary-line" role="button" tabindex="0">
      ${titleCase(spell(c.yearsAgo))} year${c.yearsAgo === 1 ? "" : "s"} ago tonight —
      ${esc(c.festivalName || displayPlannedArtist(c.artist, c))}<span>, ${esc(venueKey({ venue: c.venue }))}</span>
    </p>`);
    line.addEventListener("click", () => openNight(c));
    line.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openNight(c);
      }
    });
    node.appendChild(line);
  }
  return node;
}

// Most days aren't anniversaries — this is what fills that space instead,
// so the archive resurfaces something every time rather than only on the
// rare exact date. Picked deterministically from the day (stable if you
// reopen the tab, different tomorrow), and weighted toward concerts with
// no notes attached — the ones you genuinely never wrote a word about are
// the ones actually worth being reminded of.
function forgottenMemoryLine() {
  if (!archiveConcerts.length) return null;
  const todaySeed = dutchToday();
  const seed = [...todaySeed].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 0);

  const undocumented = archiveConcerts.filter((c) => !(c.notes && c.notes.trim()));
  const pool = undocumented.length ? undocumented : archiveConcerts;
  const c = pool[seed % pool.length];

  const yearsAgo = Number(yearOf(todaySeed)) - Number(yearOf(c.date));
  const whenPhrase = yearsAgo > 0 ? `${titleCase(spell(yearsAgo))} year${yearsAgo === 1 ? "" : "s"} ago` : "Earlier this year";

  const node = el(`
    <div class="anniversary">
      <p class="whisper">From the archive</p>
      <p class="anniversary-line">
        ${whenPhrase} —
        ${esc(c.festivalName || displayPlannedArtist(c.artist, c))}<span>, ${esc(venueKey({ venue: c.venue }))}</span>
      </p>
    </div>
  `);
  node.addEventListener("click", () => openNight(c));
  return node;
}

// The Archive is searched from one field. Tapping it opens a command palette
// (artists, rooms, cities, years and nights, grouped); choosing a group value
// filters the timeline and leaves a removable chip, choosing a night opens
// it, and Enter filters by the typed text.
function renderExplore() {
  const host = document.getElementById("explore-root");
  if (!host || !archiveView) return;
  host.innerHTML = "";

  const bar = el(`<div class="explore"></div>`);
  const trigger = el(`<button type="button" class="archive-search-trigger" aria-label="Search the archive">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>
    <span>${archiveExploreQuery ? esc(archiveExploreQuery) : "Search nights, artists, rooms, years"}</span>
  </button>`);
  trigger.addEventListener("click", () => openArchivePalette());
  const row = el(`<div class="archive-search-row"></div>`);
  row.appendChild(trigger);
  const current = archiveLayoutInfo(archiveLayout);
  const layoutIcon = (l, size) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">${l.icon}</svg>`;
  const layout = el(`<button type="button" class="archive-layout-toggle" aria-haspopup="menu" aria-expanded="false" aria-label="Layout: ${current.label}" title="Layout">${layoutIcon(current, 18)}</button>`);
  const menu = el(`<div class="archive-layout-menu" role="menu" aria-label="Archive layout" hidden>
    ${ARCHIVE_LAYOUTS.map((l) => `<button type="button" role="menuitemradio" aria-checked="${l.id === current.id}" data-layout="${l.id}">
      ${layoutIcon(l, 20)}<span><b>${l.label}</b><small>${l.hint}</small></span></button>`).join("")}
  </div>`);
  const closeMenu = () => {
    menu.hidden = true;
    layout.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const outside = (e) => { if (!menu.contains(e.target) && !layout.contains(e.target)) closeMenu(); };
  const onKey = (e) => { if (e.key === "Escape") { closeMenu(); layout.focus(); } };
  layout.addEventListener("click", () => {
    if (!menu.hidden) { closeMenu(); return; }
    menu.hidden = false;
    layout.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey, true);
    menu.querySelector('[aria-checked="true"]')?.focus();
  });
  menu.querySelectorAll("[data-layout]").forEach((item) => item.addEventListener("click", () => {
    closeMenu();
    archiveLayout = archiveLayoutInfo(item.dataset.layout).id;
    try { localStorage.setItem(ARCHIVE_LAYOUT_KEY, archiveLayout); } catch {}
    renderExplore();
  }));
  row.appendChild(menu);
  row.appendChild(layout);
  const add = el(`<button type="button" class="archive-layout-toggle" aria-label="Add past concert" title="Add past concert">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
  </button>`);
  add.addEventListener("click", async () => {
    if (!getGithubConfig()) { openSettings(); return; }
    add.disabled = true;
    try {
      const { openArchiveAdd, appendManualArchiveRecord } = await import("./archive-add.js?v=archive-add-20261220");
      if (!add.isConnected) return;
      openArchiveAdd({
        root: document.getElementById("settings-modal-root"),
        today: dutchToday(),
        trigger: add,
        save: record => inkWrite(async () => {
          const ARCH = "data/archive.json";
          const saved = await mutate([ARCH], files => {
            appendManualArchiveRecord(files[ARCH], record, record.addedAt);
          }, `chore: add past concert ${record.id} (app)`);
          return saved[ARCH];
        }),
        onSaved: (archive, id) => {
          refreshArchiveViews(archive);
          const concert = archive.concerts.find(c => c.id === id);
          if (concert) openNight(concert);
        },
      });
    } catch (error) {
      console.error(error);
      syncError = "Could not open Add past concert. Please try again.";
      renderSaving();
    } finally { add.disabled = false; }
  });
  row.appendChild(add);
  bar.appendChild(row);

  const active = exploreFilter.mode !== "all" && exploreFilter.value
    ? { label: ARCHIVE_FILTER_LABELS[exploreFilter.mode] || "Filter", value: exploreFilter.value }
    : archiveExploreQuery ? { label: "Search", value: archiveExploreQuery } : null;
  if (active) {
    const chip = el(`<button type="button" class="archive-chip" aria-label="Clear ${esc(active.label)} ${esc(active.value)}">
      <span>${esc(active.label)}</span><b>${esc(active.value)}</b><i aria-hidden="true">×</i></button>`);
    chip.addEventListener("click", () => setArchiveQuery(""));
    bar.appendChild(chip);
  }

  host.appendChild(bar);
  // Archive statistics and search controls are ready immediately, but the
  // timeline cards and their photos are only needed on the visible Archive.
  archiveSpineDirty = true;
  renderArchiveSpineIfVisible();
}

function renderArchiveSpineIfVisible() {
  if (!archiveSpineDirty || !document.getElementById("panel-archive")?.classList.contains("active")) return;
  if (!document.getElementById("spine-root")) return;
  renderSpine();
  archiveSpineDirty = false;
}

const ARCHIVE_FILTER_LABELS = { year: "Year", artist: "Artist", city: "City", venue: "Room" };

function setArchiveFilter(mode, value) {
  exploreFilter = { mode, value };
  archiveExploreQuery = "";
  renderExplore();
}

function setArchiveQuery(text) {
  exploreFilter = { mode: "all", value: null };
  archiveExploreQuery = text;
  renderExplore();
}

function archiveYearSummary(concerts, year) {
  const { overview, signature, explore } = buildArchiveView(concerts);
  const highest = signature.topArtist?.count || 0;
  const leaders = highest > 1
    ? explore.artist.filter(artist => artist.count === highest) : [];
  const {
    totalConcerts, uniqueArtists, artistAppearances,
    festivals, venues, cities
  } = overview;

  return el(`
    <section class="archive-year-summary" aria-label="${esc(year)} summary">
      <p class="filter-note">
        ${esc(year)} · ${totalConcerts} show${totalConcerts === 1 ? "" : "s"}
      </p>
      <p class="opening-figures">
        <b>${uniqueArtists}</b> artist${uniqueArtists === 1 ? "" : "s"} ·
        <b>${artistAppearances}</b> performance${artistAppearances === 1 ? "" : "s"}<br>
        <b>${festivals}</b> festival${festivals === 1 ? "" : "s"} ·
        <b>${venues}</b> room${venues === 1 ? "" : "s"} ·
        <b>${cities}</b> ${cities === 1 ? "city" : "cities"}<br>
        ${leaders.length
          ? `Most often: <b>${leaders.map(artist => esc(artist.name)).join(", ")}</b>, ${highest} times${leaders.length > 1 ? " each" : ""}`
          : ""}
      </p>
    </section>
  `);
}

function archiveArtistSummary(concerts, artist) {
  const summary = archiveArtistSummaryNode(concerts, artist);
  if (inkPreview) summary.appendChild(inkDoor("Artist Journey", inkArtistRoute(artist)));
  return summary;
}
function archiveArtistSummaryNode(concerts, artist) {
  const { overview, milestones } = buildArchiveView(concerts);
  const { totalConcerts, venues, cities } = overview;
  const place = concert =>
    [concert?.venue, concert?.city].filter(Boolean).join(", ");
  const memory = concert =>
    [fullDate(concert?.date), place(concert)].filter(Boolean).join(" · ");

  return el(`
    <section class="archive-artist-summary" aria-label="${esc(artist)} summary">
      <p class="filter-note">
        ${esc(artist)} · ${totalConcerts} time${totalConcerts === 1 ? "" : "s"} seen
      </p>
      <p class="opening-figures">
        <b>${venues}</b> room${venues === 1 ? "" : "s"} ·
        <b>${cities}</b> ${cities === 1 ? "city" : "cities"}<br>
        ${totalConcerts === 1 ? "Seen on" : "First time"}: ${esc(memory(milestones.first))}
        ${totalConcerts > 1 ? `<br>Most recent: ${esc(memory(milestones.latest))}` : ""}
      </p>
    </section>
  `);
}

function archivePlaceSummary(concerts, label, mode) {
  const { overview, signature, milestones, explore } = buildArchiveView(concerts);
  const { totalConcerts, uniqueArtists, artistAppearances, venues, cities } = overview;
  const highest = signature.topArtist?.count || 0;
  const leaders = highest > 1
    ? explore.artist.filter(artist => artist.count === highest) : [];

  const memory = concert => [
    fullDate(concert?.date),
    [concert?.venue, concert?.city].filter(Boolean).join(", ")
  ].filter(Boolean).join(" · ");

  const locations = mode === "city"
    ? `<b>${venues}</b> room${venues === 1 ? "" : "s"}`
    : `<b>${cities}</b> ${cities === 1 ? "city" : "cities"}`;

  return el(`
    <section class="archive-place-summary" aria-label="${esc(label)} summary">
      <p class="filter-note">${esc(label)} · ${totalConcerts} show${totalConcerts === 1 ? "" : "s"}</p>
      <p class="opening-figures">
        <b>${uniqueArtists}</b> artist${uniqueArtists === 1 ? "" : "s"} ·
        <b>${artistAppearances}</b> performance${artistAppearances === 1 ? "" : "s"} · ${locations}<br>
        ${totalConcerts === 1 ? "Visited on" : "First visit"}: ${esc(memory(milestones.first))}
        ${totalConcerts > 1 ? `<br>Most recent: ${esc(memory(milestones.latest))}` : ""}
        ${leaders.length ? `<br>Most often: <b>${leaders.map(artist => esc(artist.name)).join(", ")}</b>, ${highest} times${leaders.length > 1 ? " each" : ""}` : ""}
      </p>
    </section>
  `);
}

function renderSpine() {
  const host = document.getElementById("spine-root");
  if (!host) return;
  host.innerHTML = "";

  const filtered = filterConcerts(archiveConcerts, exploreFilter);
  const list = (exploreFilter.mode === "all"
    ? searchArchiveConcerts(filtered, archiveExploreQuery) : filtered)
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));

  if (exploreFilter.mode === "all" && archiveExploreQuery.trim()) {
    host.appendChild(el(`<p class="filter-note" role="status">${list.length} show${list.length === 1 ? "" : "s"} found · ${esc(archiveExploreQuery.trim())}</p>`));
  } else if (exploreFilter.mode === "year" && exploreFilter.value && list.length) {
    host.appendChild(archiveYearSummary(list, exploreFilter.value));
  } else if (exploreFilter.mode === "artist" && exploreFilter.value && list.length) {
    host.appendChild(archiveArtistSummary(list, exploreFilter.value));
  } else if (["city", "venue"].includes(exploreFilter.mode) && exploreFilter.value && list.length) {
    host.appendChild(archivePlaceSummary(list, exploreFilter.value, exploreFilter.mode));
  } else if (exploreFilter.value) {
    host.appendChild(el(`<p class="filter-note">${list.length} night${list.length === 1 ? "" : "s"} · ${esc(exploreFilter.value)}</p>`));
  }

  if (!list.length) {
    host.appendChild(el(`<p class="void">Nothing here.</p>`));
    return;
  }

  const gridClass = { grid: " is-grid", "grid-small": " is-grid is-grid-small", wall: " is-grid is-wall" }[archiveLayout] || "";
  const spine = el(`<div class="spine${gridClass}"></div>`);

  // Group by year so the spine reads as chapters. Newest first: the archive
  // is something you walk backwards into.
  let currentYear = null;
  let band = null;
  for (const c of list) {
    const y = yearOf(c.date);
    if (y !== currentYear) {
      currentYear = y;
      const count = list.filter((x) => yearOf(x.date) === y).length;
      band = el(`
        <div class="year-band">
          <div class="year-mark"><b>${esc(y)}</b><span>${count} night${count === 1 ? "" : "s"}</span></div>
        </div>
      `);
      spine.appendChild(band);
    }
    band.appendChild(archiveEntry(c));
  }

  host.appendChild(spine);
}

function archiveEntry(c) {
  // The timeline is for recognising a night at a glance: headliner and room.
  // Support acts stay in the night's sheet; only festivals list a few names,
  // because there the name of the festival alone says little.
  const support = c.isFestival ? (c.supportingArtists || []).filter(Boolean) : [];
  const withLine = support.length
    ? `<div class="entry-with">with ${esc(support.slice(0, 3).join(", "))}${support.length > 3 ? ` +${support.length - 3}` : ""}</div>`
    : "";
  const firstTimeTag = isFirstTimeSeeing(c) ? `<span class="entry-first" title="First time"><span class="sr-only">First time</span></span>` : "";

  const node = el(`
    <article class="entry ${c.isFestival ? "is-festival" : ""}">
      <div class="entry-text">
        <div class="entry-date">${weekdayShort(c.date)} · ${dayMonth(c.date)}${firstTimeTag}</div>
        <h3 class="entry-artist">${esc(c.festivalName || displayPlannedArtist(c.artist, c))}</h3>
        ${withLine}
        <div class="entry-place"><span class="entry-venue">${esc(venueKey({ venue: c.venue }))}</span><span class="dot">·</span><span class="entry-city">${esc(c.city)}</span></div>
      </div>
      <div class="entry-photo"></div>
    </article>
  `);
  setPhoto(node.querySelector(".entry-photo"), imageFor(c), c);
  node.addEventListener("click", () => openNight(c));
  return node;
}

// Command palette for the Archive.
function openArchivePalette() {
  document.querySelector(".palette-root")?.remove();
  const root = el(`
    <div class="palette-root">
      <div class="palette" role="dialog" aria-modal="true" aria-label="Search the archive">
        <div class="palette-field">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>
          <input type="search" placeholder="Artist, room, city, year…" autocomplete="off" spellcheck="false" aria-label="Search the archive" role="combobox" aria-expanded="true" aria-controls="palette-results">
          <button type="button" class="palette-cancel">Cancel</button>
        </div>
        <div class="palette-results" id="palette-results" role="listbox"></div>
      </div>
    </div>`);
  document.body.appendChild(root);
  const input = root.querySelector("input");
  const results = root.querySelector(".palette-results");
  input.value = archiveExploreQuery || "";
  let options = [], cursor = -1;

  let releaseBack = null;
  const close = (fromBack = false) => {
    root.remove();
    if (!fromBack) releaseBack?.();
  };
  releaseBack = overlayOpened(() => close(true));

  const key = (t) => normalizeKey(String(t)).replace(/['’‘ʼ]/g, "");
  const groups = (q) => {
    const k = key(q);
    const pick = (mode, limit) => (archiveView.explore[mode] || [])
      .filter(({ name }) => !k || (mode === "venue" ? venueSearchNames(name) : [String(name)]).some((n) => key(n).includes(k)))
      .slice(0, limit)
      .map(({ name, count }) => ({ kind: mode, name: String(name), count }));
    if (!k) {
      return [
        ["Most seen", pick("artist", 5)],
        ["Years", [...(archiveView.explore.year || [])].sort((a, b) => String(b.name).localeCompare(String(a.name))).slice(0, 6).map(({ name, count }) => ({ kind: "year", name: String(name), count }))],
      ];
    }
    const nights = searchArchiveConcerts(archiveConcerts, q).slice(0, 6)
      .map((c) => ({ kind: "night", name: c.festivalName || displayPlannedArtist(c.artist, c), meta: `${fullDate(c.date)} · ${venueKey({ venue: c.venue })}`, concert: c }));
    return [["Artists", pick("artist", 5)], ["Rooms", pick("venue", 4)], ["Cities", pick("city", 4)], ["Years", pick("year", 4)], ["Nights", nights]];
  };

  const choose = (option) => {
    close();
    if (option.kind === "night") { openNight(option.concert); return; }
    setArchiveFilter(option.kind, option.name);
    document.getElementById("explore-root")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const draw = () => {
    results.innerHTML = "";
    options = [];
    cursor = -1;
    const q = input.value.trim();
    for (const [title, items] of groups(q)) {
      if (!items.length) continue;
      results.appendChild(el(`<p class="palette-group">${esc(title)}</p>`));
      for (const item of items) {
        const i = options.length;
        const row = el(`<button type="button" class="palette-option" role="option" id="palette-opt-${i}">
          <span class="palette-option-name">${esc(item.name)}</span>
          <span class="palette-option-meta">${item.kind === "night" ? esc(item.meta) : `${ARCHIVE_FILTER_LABELS[item.kind]} · ${item.count} ${item.count === 1 ? "night" : "nights"}`}</span>
        </button>`);
        row.addEventListener("click", () => choose(item));
        results.appendChild(row);
        options.push({ item, row });
      }
    }
    if (q && !options.length) results.appendChild(el(`<p class="palette-empty">Nothing in the archive matches “${esc(q)}”.</p>`));
    if (q) {
      const all = el(`<button type="button" class="palette-all">Show every night matching “${esc(q)}” <span aria-hidden="true">↵</span></button>`);
      all.addEventListener("click", () => { close(); setArchiveQuery(q); });
      results.appendChild(all);
    }
  };
  const move = (delta) => {
    if (!options.length) return;
    options[cursor]?.row.classList.remove("is-active");
    cursor = (cursor + delta + options.length) % options.length;
    options[cursor].row.classList.add("is-active");
    options[cursor].row.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", options[cursor].row.id);
  };

  input.addEventListener("input", draw);
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
    else if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (event.key === "Enter") {
      event.preventDefault();
      if (cursor >= 0) choose(options[cursor].item);
      else { close(); setArchiveQuery(input.value.trim()); }
    }
  });
  root.querySelector(".palette-cancel").addEventListener("click", () => close());
  root.addEventListener("click", (event) => { if (event.target === root) close(); });
  draw();
  // The previous search is pre-filled but selected: typing replaces it.
  input.focus();
  input.select();
}

// ==========================================================================
// DETAIL — a full page for one night
// ==========================================================================

const ORDINALS = ["first","second","third","fourth","fifth","sixth","seventh","eighth","ninth","tenth",
  "eleventh","twelfth","thirteenth","fourteenth","fifteenth"];

// Every concert in the archive that shares this one's "subject" (its own
// headliner, or its own festival name) — support-slot and festival-lineup
// appearances count too, the same broad matching artistsOf() already uses
// everywhere else. Shared by the memory statement and the spine's
// first-time marker so the two can never disagree with each other.
// Index all subjects once per archive refresh, not once per timeline row.
// The stable ascending sort matches the previous per-subject ordering;
// deduping the keys keeps a concert that matches twice in the list once.
function buildArchiveSubjectIndex(concerts) {
  const index = new Map();
  const ordered = [...concerts].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const concert of ordered) {
    const keys = new Set([
      normalizeKey(concert.festivalName || concert.artist),
      ...actuallySeenArtistsOf(concert).map(normalizeKey),
    ]);
    for (const key of keys) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(concert);
    }
  }
  return index;
}

function concertsForSubject(c) {
  return archiveSubjectIndex.get(normalizeKey(c.festivalName || c.artist)) || [];
}

// Not a fact — a memory. "The third of four times you've seen them" reads
// completely differently from a visit counter, even though it's the exact
// same number underneath.
function timesSeenStatement(c) {
  // A name is never split across lines ("PRO-" / "PAIN").
  const subject = c.festivalName || c.artist;
  const name = `<span class="nobreak">${esc(subject)}</span>`;
  const all = concertsForSubject(c);
  const total = all.length;
  if (total <= 1) return `The only time you've seen ${name} — so far.`;
  const index = all.findIndex((x) => x.id === c.id) + 1;
  const ord = ORDINALS[index - 1] || `${index}th`;
  return `The ${ord} of ${spell(total)} times you've seen ${name}.`;
}

// Marks the earliest night with this subject as a discovery, not just
// another row — the spine should feel like walking backward into moments
// that were once new, not a flat list where every night looks equally routine.
function isFirstTimeSeeing(c) {
  const all = concertsForSubject(c);
  return all.length > 0 && all[0].id === c.id;
}

// Ink & Strata: a night opens its page, which holds everything the sheet
// does. Classic (and a night that is in neither list) keeps the sheet.
function openNight(c) {
  if (inkShell && c?.id && inkFindNight(c.id)) { openInk({ kind: "night", id: c.id }); return; }
  openSheet(c);
}

function openSheet(c) {
  const root = document.getElementById("settings-modal-root");
  const photo = imageFor(c);
  const lineup = artistsOf(c);
  const room = venueKey(c);
  const planned = plannedConcerts.find((p) => p.id === c.id) || null;

  root.innerHTML = "";
  const sheet = el(`
    <div class="sheet-root${planned ? " sheet-going" : ""}">
      <div class="sheet-toolbar">
        <button type="button" class="sheet-more" aria-label="More actions" aria-haspopup="menu" hidden><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg></button>
        <button type="button" class="sheet-close" aria-label="Close"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="sheet-inner">
        <div class="sheet-photo ${photo ? "" : "is-empty"}"></div>
        <div class="sheet-head">
          <h2 class="sheet-artist">${esc(c.festivalName || displayPlannedArtist(c.artist, c))}${planned?ticketMark(planned):""}</h2>
          <div class="sheet-when">
            ${weekdayShort(c.date)} ${fullDate(c.date)}${c.isFestival && c.endDate && c.endDate !== c.date ? ` → ${fullDate(c.endDate)}` : ""}<br>
            ${esc(venueKey({ venue: c.venue }))}, ${esc(c.city)}
            ${planned ? `<br>${workDayBadge(c)}` : ""}
          </div>
          <p class="lede sheet-memory-line">${planned ? countdownWord(c.date) : timesSeenStatement(c)}</p>
          ${planned && isTributeBilling(c) ? `<p class="footnote" role="note">Tribute billing — original artist not confirmed. Check the event before booking.</p>` : ""}
        </div>

        ${!planned && room && room !== venueKey({ venue: c.venue }) ? `<dl class="facts">
          <div class="fact"><dt>Part of</dt><dd>${esc(room)}</dd></div>
        </dl>` : ""}

        ${planned ? `
          <div class="sheet-section">
            <div class="sheet-going-schedule"></div>
            <div class="sheet-practical"></div>
            <details class="night-disclosure">
              <summary>Warm-up <span aria-hidden="true">⌄</span></summary>
              <div class="sheet-warmup"></div>
            </details>
            <div class="sheet-going-ticketswap"></div>
          </div>
        ` : `
          <details class="sheet-section night-disclosure sheet-lineup"${lineup.length > 1 && !Array.isArray(c.seenArtists) ? " open" : ""}>
            <summary>Who you saw <i class="sheet-lineup-count"></i><span aria-hidden="true">⌄</span></summary>
            <div id="sheet-lineup"></div>
            <p class="status" id="lineup-status"></p>
          </details>
          <div class="sheet-section sheet-note-section">
            <div id="sheet-note"></div>
          </div>
          <div id="sheet-setlist"></div>
          <details class="sheet-section night-disclosure sheet-edit-night" hidden>
            <summary>Edit this night <span aria-hidden="true">⌄</span></summary>
            <div id="sheet-photo-fix"></div>
          </details>
        `}

        ${planned ? `
          <details class="sheet-section night-disclosure sheet-change-plan" hidden>
            <summary>Change of plan <span aria-hidden="true">⌄</span></summary>
            <div class="act-row" style="padding-left:0;padding-right:0">
              <button class="plain-act" id="sheet-unplan">Not going after all</button>
            </div>
          </details>` : ""}
      </div>
    </div>
  `);
  root.appendChild(sheet);
  if (inkPreview && inkFindNight(c.id)) sheet.querySelector(".sheet-head")?.appendChild(inkDoor("Night page", { kind: "night", id: c.id }));

  // Unplan is reachable from any planned concert, not just whichever one
  // happens to be next — a mistake buried three deep still has to be undoable.
  if (planned) {
    mountWarmup(sheet.querySelector(".sheet-warmup"), planned);
    const scheduleHost = sheet.querySelector(".sheet-going-schedule");
    scheduleHost.addEventListener("concert-schedule-updated", event => {
      Object.assign(planned, event.detail);
      syncPlannedHeading(sheet, planned);
    });
    mountSchedule(scheduleHost, { ...planned, artist: displayPlannedArtist(planned.artist, planned) });
    refreshGoingSchedule(planned, scheduleHost);
    const swapHost = sheet.querySelector(".sheet-going-ticketswap");
    mountTicketSwap(swapHost, planned, imageFor(planned));
    mountPractical(sheet.querySelector(".sheet-practical"), planned, async changes => {
      const practical = await saveConcertPractical(planned, changes);
      planned.practical = practical;
      swapHost.replaceChildren();
      mountTicketSwap(swapHost, planned, imageFor(planned));
      return practical;
    });
    if (planned.date >= dutchToday()) {
      mountConcertShare(sheet.querySelector(".sheet-artist"), planned);
    }
    const changePlan = sheet.querySelector(".sheet-change-plan");
    mountSheetMenu(sheet, [
      { label: "Refresh times", run: () => sheet.querySelector("[data-refresh-schedule]")?.click(),
        available: () => !!sheet.querySelector("[data-refresh-schedule]") },
      { label: "Not going after all", danger: true, run: () => {
          changePlan.hidden = false;
          changePlan.open = true;
          requestAnimationFrame(() => changePlan.scrollIntoView({ behavior: "smooth", block: "center" }));
        } },
    ]);
    const un = sheet.querySelector("#sheet-unplan");
    un.addEventListener("click", async () => {
      if (!getGithubConfig()) { openSettings(); return; }
      un.disabled = true; un.textContent = "Removing";
      pendingWrites++; renderSaving();
      try {
        const recId = await enqueue(() => unplanConcertRemote(planned));
        plannedConcerts = plannedConcerts.filter((x) => x.id !== planned.id);
        if (!deckQueue.some((d) => d.id === recId)) {
          deckQueue.push({
            ...planned, id: recId,
            match: { score: planned.planning?.originalScore ?? 50, label: "Strong match",
                     reason: `Known artist: ${planned.artist}`, matchedArtists: [planned.artist] },
          });
        }
        root.innerHTML = "";
        renderConcertsShell("going");
      } catch (err) {
        console.error(err);
        syncError = err.message;
        un.disabled = false; un.textContent = "Not going after all";
        renderSaving();
      } finally { pendingWrites--; renderSaving(); }
    });
  }

  setPhoto(sheet.querySelector(".sheet-photo"), photo, c);
  sheet.querySelector(".sheet-close").addEventListener("click", () => {
    root.innerHTML = "";
    if (planned) {
      clearScheduleClock();
      renderConcertsShell("going");
      const host = document.querySelector("#panel-concerts .schedule-host");
      const next = plannedConcerts.find(item => item.id === host?.dataset.concertId);
      if (host && next) mountSchedule(host, { ...next, artist: displayPlannedArtist(next.artist, next) });
    }
  });

  if (!planned) {
    // Rare actions live behind the "…" menu; picking one reveals its panel.
    mountPhotoFix(sheet.querySelector("#sheet-photo-fix"), sheet.querySelector(".sheet-photo"), c);
    const editNight = sheet.querySelector(".sheet-edit-night");
    const reveal = (selector) => {
      editNight.hidden = false;
      editNight.open = true;
      editNight.querySelector(selector)?.click();
      requestAnimationFrame(() => editNight.scrollIntoView({ behavior: "smooth", block: "center" }));
    };
    mountSheetMenu(sheet, [
      { label: "Change photo", run: () => reveal(".photo-fix-open") },
      { label: "Remove from archive", danger: true, run: () => reveal(".archive-removal [data-start]") },
    ]);
    mountArchiveRemoval(sheet.querySelector(".sheet-edit-night"), c, {
      connected: () => !!getGithubConfig(),
      connect: openSettings,
      remove: () => enqueue(async () => {
        const path = "data/archive.json";
        const result = await mutate([path], files => {
          removeArchiveRecord(files[path], c.id);
        }, `chore: remove archive entry ${c.id} (app)`);
        return result[path];
      }),
      saved: archive => {
        refreshArchiveViews(archive);
        root.innerHTML = "";
      },
    });
    renderNote(sheet.querySelector("#sheet-note"), c);
    renderSetlist(sheet.querySelector("#sheet-setlist"), c);
    renderLineupPicker(sheet.querySelector("#sheet-lineup"), sheet.querySelector("#lineup-status"), c, lineup);
  }
}

// The sheet's "…" menu: a small popover of rare actions, closed by a tap
// outside, Escape, or the phone's Back button.
function mountSheetMenu(sheet, items) {
  const button = sheet.querySelector(".sheet-more");
  if (!button || !items.length) return;
  button.hidden = false;
  button.addEventListener("click", () => openMenu(button, items.filter((i) => !i.available || i.available())));
}

function openMenu(anchor, items) {
  document.querySelector(".menu-pop")?.remove();
  if (!items.length) return;
  const pop = el(`<div class="menu-pop" role="menu"></div>`);
  let releaseBack = null;
  const cleanup = () => {
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", onKey);
    anchor.setAttribute("aria-expanded", "false");
  };
  const close = () => { pop.remove(); cleanup(); releaseBack?.(); };
  const outside = (event) => { if (!pop.contains(event.target) && !anchor.contains(event.target)) close(); };
  const onKey = (event) => { if (event.key === "Escape") { close(); anchor.focus(); } };
  for (const item of items) {
    const b = el(`<button type="button" role="menuitem" class="menu-item${item.danger ? " is-danger" : ""}">${esc(item.label)}</button>`);
    b.addEventListener("click", () => { close(); item.run(); });
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = `${Math.round(r.bottom + 8)}px`;
  pop.style.right = `${Math.round(window.innerWidth - r.right)}px`;
  anchor.setAttribute("aria-expanded", "true");
  releaseBack = overlayOpened(() => { pop.remove(); cleanup(); });
  setTimeout(() => {
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey);
  });
  pop.querySelector("button")?.focus({ preventScroll: true });
}

// "Wrong photo?" — paste a link to the right picture (long-press an image on
// the band's site → copy image address), or choose no photo at all.
function mountPhotoFix(host, photoNode, c) {
  if (!host) return;
  const who = c.festivalName || displayPlannedArtist(c.artist, c);
  const closed = () => {
    host.innerHTML = "";
    const open = el(`<button type="button" class="plain-act photo-fix-open">Wrong photo?</button>`);
    open.addEventListener("click", expanded);
    host.appendChild(open);
  };
  const expanded = () => {
    host.innerHTML = "";
    const form = el(`
      <div class="photo-fix">
        <p class="whisper">Photo</p>
        <p class="footnote">Paste a link to a photo of ${esc(who)} — on the band's page, long-press the picture and copy its image address.</p>
        <div class="field"><label for="photo-fix-url">Image link</label>
          <input id="photo-fix-url" type="url" inputmode="url" placeholder="https://…" autocomplete="off" spellcheck="false" /></div>
        <p class="status" id="photo-fix-status"></p>
        <div class="act-row" style="padding-left:0;padding-right:0;gap:24px;flex-wrap:wrap">
          <button type="button" class="plain-act is-primary" data-save>Use this photo</button>
          <button type="button" class="plain-act" data-none>No photo</button>
          <button type="button" class="plain-act" data-cancel>Cancel</button>
        </div>
      </div>`);
    host.appendChild(form);
    const input = form.querySelector("input");
    const status = form.querySelector("#photo-fix-status");
    const say = (text, bad = false) => { status.textContent = text; status.className = bad ? "status bad" : "status"; };
    const buttons = [...form.querySelectorAll("button")];
    const busy = (on) => buttons.forEach((b) => { b.disabled = on; });
    const store = async (url) => {
      if (!getGithubConfig()) { openSettings(); return; }
      busy(true); say("Saving…");
      try {
        const savedArchive = await enqueue(() => saveConcertPhotoRemote(c, url));
        Object.assign(c, savedArchive.concerts.find((x) => x.id === c.id));
        if (!c.isFestival && c.artist) {
          if (url) artistImages.set(normalizeKey(c.artist), url);
          else artistImages.delete(normalizeKey(c.artist));
        }
        refreshArchiveViews(savedArchive);
        setPhoto(photoNode, url, c);
        closed();
      } catch (err) {
        console.error(err);
        say(err.message || "Couldn't save the photo.", true);
        busy(false);
      }
    };
    form.querySelector("[data-cancel]").addEventListener("click", closed);
    form.querySelector("[data-none]").addEventListener("click", () => store(null));
    form.querySelector("[data-save]").addEventListener("click", async () => {
      let url;
      try { url = new URL(input.value.trim()); } catch { say("That isn't a link.", true); return; }
      if (url.protocol !== "https:") { say("The link must start with https://", true); return; }
      busy(true); say("Checking the picture…");
      const ok = await new Promise((resolve) => {
        const img = new Image();
        const timer = setTimeout(() => resolve(false), 10000);
        img.onload = () => { clearTimeout(timer); resolve(img.naturalWidth > 50); };
        img.onerror = () => { clearTimeout(timer); resolve(false); };
        img.src = url.href;
      });
      busy(false);
      if (!ok) { say("That link doesn't open as a picture. Copy the image address, not the page.", true); return; }
      await store(url.href);
    });
    input.focus();
  };
  closed();
}

// Lets the person mark exactly which names on the bill they actually
// watched — a festival lineup or a support slot is a claim about who
// PLAYED, not about who this person SAW, and those two things have been
// quietly conflated everywhere the app counts "times seen" until now.
// Local toggle state, explicit Save — same pattern as the note editor, so
// ten taps cost one write instead of ten.
function renderLineupPicker(host, status, c, lineup) {
  host.innerHTML = "";
  const seenNow = new Set(actuallySeenArtistsOf(c).map(normalizeKey));
  const pending = new Set(seenNow);

  const list = el(`<div></div>`);
  lineup.forEach((name) => {
    const key = normalizeKey(name);
    const row = el(`
      <div class="lineup-row ${pending.has(key) ? "is-seen" : ""}">
        <span class="lineup-name">${esc(name)}</span>
        <span class="lineup-state">${pending.has(key) ? "Seen" : "Missed"}</span>
      </div>
    `);
    row.addEventListener("click", () => {
      if (pending.has(key)) pending.delete(key); else pending.add(key);
      row.classList.toggle("is-seen", pending.has(key));
      row.querySelector(".lineup-state").textContent = pending.has(key) ? "Seen" : "Missed";
    });
    list.appendChild(row);
  });
  host.appendChild(list);

  const saveRow = el(`<div class="act-row" style="padding-left:0;padding-right:0" hidden><button class="plain-act is-primary" id="lineup-save">Save</button></div>`);
  host.appendChild(saveRow);
  const saveBtn = saveRow.querySelector("#lineup-save");
  // Save appears only once something differs from what's stored, and the
  // disclosure's summary always says "n of m" so it reads closed.
  const countEl = host.closest("details")?.querySelector(".sheet-lineup-count");
  const sync = () => {
    const dirty = pending.size !== seenNow.size || [...pending].some((k) => !seenNow.has(k));
    saveRow.hidden = !dirty;
    if (countEl) countEl.textContent = lineup.length > 1 ? `${lineup.filter((n) => pending.has(normalizeKey(n))).length} of ${lineup.length}` : "";
  };
  list.addEventListener("click", sync);
  sync();

  saveBtn.addEventListener("click", async () => {
    if (!getGithubConfig()) { openSettings(); return; }
    saveBtn.disabled = true; saveBtn.textContent = "Saving";
    const namesToSave = lineup.filter((n) => pending.has(normalizeKey(n)));
    try {
      const savedArchive = await enqueue(() => saveSeenArtistsRemote(c, namesToSave));
      Object.assign(c, savedArchive.concerts.find((x) => x.id === c.id));
      refreshArchiveViews(savedArchive);
      renderSetlist(document.getElementById("sheet-setlist"), c);
      seenNow.clear(); pending.forEach((k) => seenNow.add(k)); sync();
      status.textContent = "Saved.";
      status.className = "status";
    } catch (err) {
      console.error(err);
      status.textContent = err.message;
      status.className = "status bad";
    } finally {
      saveBtn.disabled = false; saveBtn.textContent = "Save";
    }
  });

  // The source data missed someone — most often a support act that was
  // never in the crawled lineup. Kept as small and out of the way as
  // possible at rest: a single quiet line, not a form sitting open.
  const addTrigger = el(`<button class="lineup-add-trigger">+ Someone missing?</button>`);
  host.appendChild(addTrigger);

  addTrigger.addEventListener("click", () => {
    const addRow = el(`
      <div class="lineup-add">
        <input type="text" class="lineup-add-input" placeholder="Who else played?" />
        <button class="plain-act is-secondary" id="lineup-add-btn">Add</button>
      </div>
    `);
    addTrigger.replaceWith(addRow);
    const addInput = addRow.querySelector(".lineup-add-input");
    const addBtn = addRow.querySelector("#lineup-add-btn");
    addInput.focus();

    async function addArtist() {
      const name = addInput.value.trim();
      if (!name) return;
      if (lineup.some((n) => normalizeKey(n) === normalizeKey(name))) {
        status.textContent = "Already on the list.";
        status.className = "status bad";
        return;
      }
      if (!getGithubConfig()) { openSettings(); return; }
      addBtn.disabled = true; addBtn.textContent = "Adding";
      try {
        const savedArchive = await enqueue(() => addLineupArtistRemote(c, name));
        Object.assign(c, savedArchive.concerts.find((x) => x.id === c.id));
        refreshArchiveViews(savedArchive);
        status.textContent = `Added ${name}.`;
        status.className = "status";
        renderLineupPicker(host, status, c, artistsOf(c));
      } catch (err) {
        console.error(err);
        status.textContent = err.message;
        status.className = "status bad";
        addBtn.disabled = false; addBtn.textContent = "Add";
      }
    }
    addBtn.addEventListener("click", addArtist);
    addInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addArtist(); } });
  });
              }
function renderNote(host, c) {
  host.innerHTML = "";
  const has = !!(c.notes && c.notes.trim());

  const view = el(has ? `
    <div>
      <p class="whisper">Note to self</p>
      <p class="note-body">${esc(c.notes)}</p>
      <button class="plain-act">Edit</button>
    </div>
  ` : `
    <div>
      <button class="plain-act note-add">+ Add a note</button>
    </div>
  `);
  view.querySelector(".plain-act").addEventListener("click", () => {
    const editor = el(`
      <div>
        <textarea class="note-field" rows="3" placeholder="What do you remember?">${esc(c.notes || "")}</textarea>
        <p class="status" id="note-status"></p>
        <div style="display:flex;gap:26px;margin-top:6px">
          <button class="plain-act is-primary" id="note-save">Save</button>
          <button class="plain-act" id="note-cancel">Cancel</button>
        </div>
      </div>
    `);
    host.innerHTML = "";
    host.appendChild(editor);

    const status = editor.querySelector("#note-status");
    editor.querySelector("#note-cancel").addEventListener("click", () => renderNote(host, c));
    editor.querySelector("#note-save").addEventListener("click", async (e) => {
      if (!getGithubConfig()) { openSettings(); return; }
      const text = editor.querySelector(".note-field").value.trim();
      e.target.disabled = true;
      e.target.textContent = "Saving";
      try {
        const savedArchive = await enqueue(() => saveConcertNoteRemote(c, text));
        Object.assign(c, savedArchive.concerts.find((x) => x.id === c.id));
        refreshArchiveViews(savedArchive);
        renderNote(host, c);
      } catch (err) {
        console.error(err);
        status.textContent = err.message;
        status.className = "status bad";
        e.target.disabled = false;
        e.target.textContent = "Save";
      }
    });
  });
  host.appendChild(view);
}

// Only rendered when a setlist was actually matched. An empty "Setlist"
// heading on every concert would imply data is missing rather than simply
// not existing — most small shows are never submitted to setlist.fm.
function renderSetlist(host, c) {
  if (!host) return;
  host.innerHTML = "";
  const entry = setlists.get(c.id);
  if (!entry) return;
  const seen = new Set(actuallySeenArtistsOf(c).map(normalizeKey));
  const results = entry.artists ? Object.values(entry.artists) : [entry];
  const available = results.filter(result =>
    result?.sets?.length && seen.has(normalizeKey(result.artist))
    && (!result.targetIdentity || result.targetIdentity ===
      JSON.stringify([result.artist,c.date,c.venue,c.city,c.country]))
  );

  for (const result of available) {
    const total = result.songCount
      || result.sets.reduce((n, set) => n + set.songs.length, 0);
    const similar = result.matchType === "similar-show";
    const reference = similar || result.matchType === "tour-reference";
    const unverified = result.matchType === "unverified";
    const many = available.length > 1 ? ` · ${result.artist}` : "";
    const title = reference ? `≈ Likely setlist${many}`
      : unverified ? `Saved setlist${many}`
      : `What ${result.artist} played`;
    const wrap = el(`
      <div class="sheet-section">
        <p class="whisper setlist-title"><span>${esc(title)}</span><span>${total} songs</span></p>
      </div>
    `);

    if (reference) {
      const source = result.sourceEvent || {};
      const place = [source.date, source.venue, source.city]
        .filter(Boolean).join(" · ");
      // Your night is on setlist.fm, but with only a few songs noted.
      const partial = result.exactPartial;
      const partialSongs = partial?.sets?.flatMap((set) => set.songs || []).filter(Boolean) || [];
      wrap.appendChild(el(`<details class="whisper setlist-why">
        <summary>${partial ? `≈ Fuller setlist · your night has only ${esc(partial.songCount)} song${partial.songCount === 1 ? "" : "s"} noted`
          : similar ? "≈ Similar show · nearby date" : "≈ Same tour · another show"}</summary>
        <p>${esc(place)}${source.tour ? `<br>Tour: ${esc(source.tour)}` : ""}</p>
        ${partial ? `<p>Noted for your night: ${partialSongs.map(esc).join(", ")}.</p>
        <p>This fuller setlist is from ${similar ? "a nearby show" : "another show of the same tour"}; it will be replaced when the setlist of your night is complete.</p>`
        : `<p>${similar ? "The tour for your concert is unconfirmed. This is a nearby show by the same artist." : "This is a reference, not the confirmed setlist for your concert."}
        It will be replaced when the exact setlist is found.</p>`}
      </details>`));
    } else if (unverified) {
      wrap.appendChild(el(
        `<p class="whisper">Setlist not yet confirmed for this concert.</p>`
      ));
    }

    // Long setlists open folded: the first eight songs, then "all n".
    const FOLD = 8;
    const fold = total > FOLD + 2;
    let shown = 0, folded = false;
    for (const set of result.sets) {
      const hideBlock = fold && shown >= FOLD;
      const block = el(`<div class="setlist-block${hideBlock ? " is-folded" : ""}"></div>`);
      if (result.sets.length > 1 || /encore/i.test(set.name))
        block.appendChild(el(
          `<div class="setlist-name">${esc(set.name)}</div>`
        ));
      const ol = el(`<ol class="setlist-songs"></ol>`);
      for (const song of set.songs) {
        const hide = fold && ++shown > FOLD;
        if (!fold) shown++;
        folded = folded || hide;
        ol.appendChild(makePlayable(el(`<li${hide ? ' class="is-folded"' : ""}>${esc(song)}</li>`), song, result.artist));
      }
      block.appendChild(ol);
      wrap.appendChild(block);
    }
    const actions = el(`<div class="setlist-actions"></div>`);
    if (folded) {
      const more = el(`<button type="button" class="plain-act setlist-more">All ${total} songs</button>`);
      more.addEventListener("click", () => {
        wrap.querySelectorAll(".is-folded").forEach((n) => n.classList.remove("is-folded"));
        more.remove();
      });
      actions.appendChild(more);
    }

    let sourceURL = null;
    try {
      const url = new URL(result.sourceUrl);
      if (url.protocol === "https:" && !url.username && !url.password
        && ["setlist.fm", "www.setlist.fm"].includes(url.hostname))
        sourceURL = url.href;
    } catch {}
    if (sourceURL) {
      const link = el(`<button class="plain-act">Source: setlist.fm</button>`);
      link.addEventListener("click", () =>
        window.open(sourceURL, "_blank", "noopener,noreferrer"));
      actions.appendChild(link);
    }
    // One tap: this exact setlist as a private Spotify playlist.
    const names = setlistTrackNames(result.sets);
    if (names.length) {
      const status = el(`<p class="whisper setlist-spotify-status" role="status" aria-live="polite"></p>`);
      const btn = el(`<button type="button" class="plain-act warmup-spotify setlist-spotify" aria-label="Create a Spotify playlist from this setlist">${SPOTIFY_MARK} <span>Spotify playlist</span></button>`);
      btn.addEventListener("click", async (event) => {
        event.stopPropagation();
        btn.disabled = true;
        status.textContent = "Creating Spotify playlist…";
        try {
          const place = [c.venue, c.city].filter(Boolean).join(", ");
          const day = c.date ? fullDate(c.date) : "";
          const r = await createSetlistPlaylist(names, result.artist, fetch, {
            name: `${result.artist} – ${[place, day].filter(Boolean).join(" · ")}`.slice(0, 100),
            description: `${reference ? "Likely setlist" : "Setlist"} of ${result.artist}${place ? " at " + place : ""}${day ? ", " + day : ""}.`.slice(0, 300),
          });
          status.textContent = `Playlist created with ${r.added} of ${names.length} songs.`;
          if (r.url) window.open(r.url, "_blank", "noopener");
        } catch (e) {
          status.textContent = e.message;
        } finally {
          btn.disabled = false;
        }
      });
      actions.appendChild(btn);
      wrap.appendChild(actions);
      wrap.appendChild(status);
    } else wrap.appendChild(actions);
    host.appendChild(wrap);
  }
}

const SPOTIFY_MARK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#1db954"/><path d="M5.5 9.2c4.2-1.2 9-.9 13 1.4M6.2 12.6c3.5-1 7.3-.7 10.5 1.2M7 15.8c2.8-.8 5.6-.5 8.2.9" fill="none" stroke="#000" stroke-width="1.6" stroke-linecap="round"/></svg>';

// ==========================================================================
// TONIGHT — stage, upcoming, set aside
// ==========================================================================

function renderConcerts(recsData, plannedData, historyData) {
  discoveryMeta = recsData.meta || null;
  deckQueue = filterStaleRecommendations(recsData.concerts || [], historyData);
  plannedConcerts = [...(plannedData.concerts || [])];
  inkTodayRefresh();
  const savedDismissed = [...(historyData?.dismissed || [])];
  const snapshotIds = new Set(savedDismissed.map((d) => d.id));
  const today = dutchToday();
  const activeUpdates=new Set(deckQueue.filter(c=>c.festivalUpdate).map(c=>c.id));
  dismissedConcerts = savedDismissed.filter((c) =>
    (!c.date || calendarDaysBetween(c.date, today) < 3)
    && !activeUpdates.has(c.id)
  );
  legacyDismissedIds = (historyData?.dismissedIds || []).filter((id) => !snapshotIds.has(id));

  renderConcertsShell();
  watchForNewArtistPhotos();
}

function concertsShellReady() {
  return !!document.querySelector("#panel-concerts .switch");
}

function renderConcertsShell(view = "stage") {
  clearNextNightClock();
  clearScheduleClock();
  const root = document.getElementById("panel-concerts");
  root.innerHTML = "";

  const aside = dismissedConcerts.length + legacyDismissedIds.length + privatePassed.length;
  const bar = el(`
    <div class="switch">
      <button data-v="stage" class="${view === "stage" ? "on" : ""}">Deciding${deckQueue.length ? `<i class="switch-new">${deckQueue.length}</i>` : ""}</button>
      <button data-v="going" class="${view === "going" ? "on" : ""}" aria-label="Going: ${ticketedUpcoming().length} with tickets, ${plannedConcerts.length} planned">Going</button>
      <button data-v="aside" class="${view === "aside" ? "on" : ""}" aria-label="Set aside: ${aside}">Set aside</button>
      ${inkShell ? `<button data-v="discover" class="${view === "discover" ? "on" : ""}">Discover</button>` : ""}
    </div>
  `);
  root.appendChild(bar);

  const body = el(`<div></div>`);
  root.appendChild(body);

  bar.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.v !== view) pageChanged({ tab: "concerts", view: b.dataset.v });
      renderConcertsShell(b.dataset.v);
    })
  );

  if (view === "stage") renderStage(body);
  else if (view === "going") renderUpcoming(body);
  else if (view === "discover" && inkShell) renderInkLiveDiscover(body);
  else renderAside(body);
  inkShell?.segmentsChanged();
}

function privateSessionCurrent() {
  return ldeMode==="lde"&&listeningData?.auth.isSignedIn()&&
    listeningData.view?.sections?.timeline==="lde";
}
function activeConcertView(){return document.querySelector("#panel-concerts .switch .on")?.dataset.v;}
function currentPrivateDiscoveryNotice(){
  return privateDiscoveryNotice({
    enabled:ldeMode==="lde",
    signedIn:listeningData?listeningData.auth.isSignedIn():null,
    ready:privateSessionCurrent(),loading:!!privateDiscoveryLoad,
    failed:privateDiscoveryFailed,snapshot:privateDiscoverySnapshot
  });
}
function updatePrivateDiscoveryNotice(){
  const status=document.querySelector("#panel-concerts .caughtup .discovery-status");
  if(status){
    const text=currentPrivateDiscoveryNotice();
    if(status.textContent!==text)status.textContent=text;
  }
}
function applyPrivateDeck() {
  if(!privateSessionCurrent()||!privateDiscoverySnapshot||
      privateDiscoverySnapshot.epoch!==listeningData.auth.epoch())return;
  const state=listeningData.privateDeckState(privateDiscoverySnapshot,[...deckQueue,...privateSuppressed],{
    planned:plannedConcerts,dismissed:dismissedConcerts,archived:archiveConcerts,dismissedIds:legacyDismissedIds,
  },privateHidden,[...privatePending]);
  deckQueue=state.queue;privateSuppressed=state.suppressed;privatePassed=state.passed;
}
function clearPrivateDeck() {
  privateDiscoverySnapshot=null;privateDiscoveryLoad=null;privateDiscoveryAt=0;privateDiscoveryFailed=false;
  privateHidden=[];privatePassed=[];privatePending.clear();privateDecisionRevision++;
  deckQueue=[...deckQueue.filter(c=>!c.privateDiscovery),...privateSuppressed];privateSuppressed=[];
}
function refreshPrivateDiscovery(force=false) {
  const view=activeConcertView();
  if(!privateSessionCurrent()||(privateDiscoverySnapshot&&privateDiscoverySnapshot.epoch!==listeningData.auth.epoch())){
    const hadPrivate=!!privateDiscoverySnapshot||deckQueue.some(c=>c.privateDiscovery);
    clearPrivateDeck();
    if(hadPrivate&&(view==="stage"||view==="aside"))renderConcertsShell(view);
    if(!privateSessionCurrent()){updatePrivateDiscoveryNotice();return;}
  }
  if(privateDiscoveryLoad||(!force&&Date.now()-privateDiscoveryAt<5*60_000)){
    updatePrivateDiscoveryNotice();return;
  }
  const data=listeningData,epoch=data.auth.epoch(),revision=privateDecisionRevision;
  const token={};privateDiscoveryLoad=token;privateDiscoveryAt=Date.now();privateDiscoveryFailed=false;
  const current=()=>privateDiscoveryLoad===token&&privateSessionCurrent()&&
    epoch===data.auth.epoch()&&revision===privateDecisionRevision;
  updatePrivateDiscoveryNotice();
  void data.loadPrivateDiscovery(dutchToday()).then(snapshot=>{
    if(!current())return;
    if(!snapshot){privateDiscoveryAt=0;privateDiscoveryFailed=true;return;}
    const oldHead=deckQueue[0]?.id,oldCount=deckQueue.length,oldPassed=privatePassed.length;
    privateDiscoverySnapshot=snapshot;privateHidden=[...snapshot.hidden];
    applyPrivateDeck();
    const active=activeConcertView();
    if(active==="stage"&&(oldHead!==deckQueue[0]?.id||oldCount!==deckQueue.length||oldPassed!==privatePassed.length))
      renderConcertsShell("stage");
    else if(active==="aside"&&oldPassed!==privatePassed.length)renderConcertsShell("aside");
  }).catch(()=>{
    if(current())privateDiscoveryFailed=true;
  }).finally(()=>{
    if(privateDiscoveryLoad===token){privateDiscoveryLoad=null;updatePrivateDiscoveryNotice();}
  });
}
function renderStage(body) {
  body.innerHTML = "";
  if (deckQueue.length === 0) body.appendChild(caughtUp());
  else body.appendChild(stageCard(deckQueue[0]));
  refreshPrivateDiscovery();
}
// Ink & Strata: TicketSwap on a suggestion, as a helper only. A quiet line
// when the saved snapshot already knows the event, and a manual check
// (the Going request queue, by hand only). Never on a private suggestion:
// a check writes the concert into the public request queue.
function mountInkTicketSwap(stage, c) {
  if (c.privateDiscovery) return;
  if (![c.id, c.artist, c.date, c.venue, c.city, c.country].every((v) => typeof v === "string" && v.trim())) return;
  const host = el(`<div class="ink-swap"><p class="ink-swap__hint" hidden></p><div class="ink-swap__check"></div></div>`);
  stage.querySelector(".stage-copy")?.appendChild(host);
  host.addEventListener("pointerdown", (e) => e.stopPropagation());
  const hint = host.querySelector(".ink-swap__hint");
  const draw = async () => {
    const h = await ticketSwapHint(c);
    if (!host.isConnected || !h) return;
    const what = h.available ? `${h.available}${h.complete ? "" : "+"} available` : "none available";
    hint.innerHTML = `TicketSwap · ${esc(what)}${h.checkedAt ? ` · checked ${esc(h.checkedAt)}` : ""}${h.url ? ` <a href="${esc(h.url)}" target="_blank" rel="noopener noreferrer">Open ↗</a>` : ""}`;
    hint.hidden = false;
  };
  void draw();
  mountTicketSwapCheck(host.querySelector(".ink-swap__check"), c, draw);
}

function privateCardImage(c) {
  // Avoid even an incidental external image request for an unacted-on match.
  try {const image=imageFor(c);if(!image)return null;const url=new URL(image,document.baseURI);return url.origin===location.origin?url.href:null;}catch{return null;}
}

function stageCard(c) {
  const support = (c.isFestival ? c.matchedArtists || c.match?.matchedArtists || [] : c.supportingArtists || []).filter(Boolean);
  const time = c.time ? ` · ${esc(c.time)}` : "";
  // On a festival, "your matches" that are just the festival's own name say nothing.
  const title = displayPlannedArtist(c.artist, c);
  const stageSupport = support.filter((name) => normalizeKey(name) !== normalizeKey(title));

  const added=c.festivalUpdate?.newMatchingArtists||[];
  const newNames=added.slice(0,3).join(", ")+(added.length>3?` +${added.length-3} more`:"");

  const hasEditionArtwork=c.isFestival&&(festivalArtworkMatchesEdition(festivalImages.get(c.sourceUrl),c.date)
    ||festivalArtworkMatchesEdition(c.image,c.date));
  const fallbackArtist=c.isFestival&&!hasEditionArtwork
    ?(c.matchedArtists||c.match?.matchedArtists||[]).find(name=>artistImages.has(normalizeKey(name))):null;

  const stage = el(`
    <div class="stage${c.isFestival ? " is-festival" : ""}">
      <div class="stage-photo"></div>
      <div class="stage-veil"></div>
      ${fallbackArtist ? `<div class="festival-artist-photo-credit">Artist photo: ${esc(fallbackArtist)}</div>` : ""}
      <div class="verdict yes">Interested</div>
      <div class="verdict no">Not this one</div>
      <div class="stage-score">${esc(stageReason(c))}</div>
      <div class="stage-copy">
        <div class="stage-when">${weekdayShort(c.date)} ${dayMonth(c.date)} ${yearOf(c.date)}${c.isFestival && c.endDate && c.endDate !== c.date ? ` → ${fullDate(c.endDate)}` : ""}${time}</div>
        <h2 class="stage-artist">${esc(displayPlannedArtist(c.artist, c))}</h2>
        ${c.discoveryStale === true ? `<div class="festival-revisit-notice" role="note"><strong>PREVIOUS SUGGESTION</strong><span>Check the event details before booking.</span></div>` : ""}
        ${c.isFestival ? `<div class="festival-revisit-notice festival-visit-notice" role="note" style="display:${hasVisitedFestival(c, archiveConcerts) ? "flex" : "none"}"><strong>FESTIVAL REVISIT</strong><span>You've visited this festival before.</span></div>` : ""}
        ${added.length ? `<div class="festival-revisit-notice" role="note"><strong>BACK IN DECIDING · LINEUP UPDATED</strong><span>New since you passed: ${esc(newNames)}</span></div>` : ""}
        ${stageSupport.length ? `<div class="stage-with">${c.isFestival ? "Your matches:" : "with"} ${esc(stageSupport.slice(0, 3).join(", "))}${stageSupport.length > 3 ? ` +${stageSupport.length - 3}` : ""}</div>` : ""}
        <div class="stage-venue">${esc(placeLine(c, displayPlannedArtist(c.artist, c)))}</div>
        ${inkStageReasons(c)}
        <div class="stage-foot">${workDayBadge(c)}${c.ticketUrl ? `<a class="stage-tickets-link" target="_blank" rel="noopener">Tickets ↗</a>` : ""}</div>
      </div>
    </div>
  `);
  setPhoto(stage.querySelector(".stage-photo"), c.privateDiscovery ? privateCardImage(c) : imageFor(c), c.privateDiscovery ? null : c);
  if (inkShell) mountInkTicketSwap(stage, c);
  const ticketsLink = stage.querySelector(".stage-tickets-link");
  if (ticketsLink) {
    ticketsLink.href = c.ticketUrl;
    if(c.privateDiscovery)ticketsLink.rel="noopener noreferrer";
    ticketsLink.addEventListener("pointerdown", (e) => e.stopPropagation());
  }

  const yes = stage.querySelector(".verdict.yes");
  const no = stage.querySelector(".verdict.no");

  let dragging = false, startX = 0, startY = 0, dx = 0, locked = null;
  const threshold = 100;

  const hint = (x) => {
    yes.style.opacity = x > 20 ? String(Math.min(x / threshold, 1)) : "0";
    no.style.opacity = x < -20 ? String(Math.min(-x / threshold, 1)) : "0";
  };

  stage.addEventListener("pointerdown", (e) => {
    dragging = true; locked = null;
    startX = e.clientX; startY = e.clientY;
    stage.style.transition = "none";
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const mx = e.clientX - startX, my = e.clientY - startY;
    // Decide once whether this is a horizontal swipe or a vertical scroll,
    // so swiping never fights the page.
    if (locked === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) {
      locked = Math.abs(mx) > Math.abs(my) ? "x" : "y";
    }
    if (locked !== "x") return;
    dx = mx;
    stage.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
    hint(dx);
  });

  const release = () => {
    if (!dragging) return;
    dragging = false;
    stage.style.transition = "transform 0.4s var(--ease), opacity 0.4s var(--ease)";
    if (dx > threshold) commit("plan");
    else if (dx < -threshold) commit("dismiss");
    else { stage.style.transform = ""; hint(0); }
    dx = 0;
  };
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);

  // Optimistic: advance immediately, persist in the background.
  function commit(action) {
    if(!stage.isConnected||deckQueue[0]?.id!==c.id||stage.dataset.committed)return;
    if(c.privateDiscovery&&!privateSessionCurrent())return;
    if(c.privateDiscovery&&action==="dismiss"){
      stage.dataset.committed="true";
      stage.style.transform="translateX(-700px) rotate(-17deg)";stage.style.opacity="0";
      const data=listeningData,epoch=data.auth.epoch();
      privateDecisionRevision++;privatePending.add(c.id);
      deckQueue.shift();
      pendingWrites++;renderSaving();
      void data.hideSuggestion(c.id,c.endDate||c.date,true).then(value=>{
        if(!privateSessionCurrent()||epoch!==data.auth.epoch())return;
        if(value?.hidden!==true)throw Error("not_saved");
        privateHidden=[...new Set([...privateHidden,c.id])];
      }).catch(()=>{
        if(privateSessionCurrent()&&epoch===data.auth.epoch()){
          syncError="Couldn't save your decision";
          if(!deckQueue.some(x=>x.id===c.id))deckQueue.unshift(c);
        }
      }).finally(()=>{
        if(privateSessionCurrent()&&epoch===data.auth.epoch()){
          privatePending.delete(c.id);privateDecisionRevision++;applyPrivateDeck();
          const active=activeConcertView();
          if(active==="stage"||active==="aside")renderConcertsShell(active);
        }
        pendingWrites--;renderSaving();
      });
      setTimeout(()=>{if(activeConcertView()==="stage")renderConcertsShell("stage");},240);
      return;
    }
    const savedConcert=c.privateDiscovery?c.publicRecord:c;
    if (!getGithubConfig()) { stage.style.transform = ""; hint(0); openSettings(); return; }

    stage.dataset.committed="true";
    const fly = action === "plan" ? 700 : -700;
    stage.style.transform = `translateX(${fly}px) rotate(${fly / 40}deg)`;
    stage.style.opacity = "0";

    deckQueue.shift();
    markRecentlyHandled(c.id);
    const oldAside=dismissedConcerts.find(d=>d.id===c.id);
    if (action === "plan") {
      plannedConcerts.push(plannedRecordFrom(savedConcert));
      watchForNewArtistPhotos();
      dismissedConcerts=dismissedConcerts.filter(d=>d.id!==c.id);
    } else {
      dismissedConcerts=dismissedConcerts.filter(d=>d.id!==c.id);
      const {festivalUpdate,...clean}=c;
      dismissedConcerts.unshift({ ...clean, dismissedAt: new Date().toISOString() });
    }

    pendingWrites++; renderSaving();

    enqueue(() => (action === "plan" ? planConcertRemote(savedConcert) : dismissConcertRemote(savedConcert)))
      .catch((err) => {
        console.error(err);
        syncError = `Couldn't save ${c.artist}`;
        // Undo the optimistic change so the UI can't drift from the repo.
        clearRecentlyHandled([c.id]);
        if(!c.privateDiscovery||privateSessionCurrent())deckQueue.push(c);
        if (action === "plan") {
          const i = plannedConcerts.findIndex((p) => p.recommendationId === c.id);
          if (i !== -1) plannedConcerts.splice(i, 1);
          if(oldAside)dismissedConcerts.unshift(oldAside);
        } else {
          const i = dismissedConcerts.findIndex((d) => d.id === c.id);
          if (i !== -1) dismissedConcerts.splice(i, 1);
        }
        renderConcertsShell("stage");
      })
      .finally(() => { pendingWrites--; renderSaving(); });

    setTimeout(() => renderConcertsShell("stage"), 240);
  }

  // "Later" and "Tickets" are separate actions: a show with a ticket link
  // must still be skippable for now without deciding on it.
  const acts = el(`
    <div class="stage-acts">
      <button type="button" class="act act-no">Pass</button>
      <button type="button" class="act act-mid">Later</button>
      <button type="button" class="act act-yes">Interested</button>
    </div>
  `);
  acts.querySelector(".act-no").addEventListener("click", () => commit("dismiss"));
  acts.querySelector(".act-yes").addEventListener("click", () => commit("plan"));
  acts.querySelector(".act-mid").addEventListener("click", () => {
    if (deckQueue.length < 2) return;
    deckQueue.push(deckQueue.shift());
    renderConcertsShell("stage");
  });
  if (deckQueue.length < 2) {
    const later = acts.querySelector(".act-mid");
    later.disabled = true;
    later.title = "Nothing else to decide on yet";
  }

  const wrap = el(`<div></div>`);
  wrap.appendChild(stage);
  wrap.appendChild(acts);
  return wrap;
}

// The one line that answers "why is this here?", in plain words. Replaces
// the algorithm's score ("32 POSSIBLE MATCH"), which helps nobody decide.
// Preview shell only: the reasons, in words, on the ticket stub.
function inkStageReasons(c) {
  return inkShell ? inkShell.reasons(c, { primary: stageReason(c), archive: archiveConcerts, seenOf: actuallySeenArtistsOf, today: dutchToday() }, esc) : "";
}

function stageReason(c) {
  if (c.manualSearch) return "Added by you";
  const m = c.match || {};
  const matched = (c.matchedArtists || m.matchedArtists || []).filter(Boolean);
  if(c.privateDiscovery&&m.matchedBy==="similar"&&m.similarTo?.length)return `Because you listen to ${m.similarTo.join(", ")}`;
  if (m.matchedBy === "similar" && m.similarVia) return `Because you play ${m.similarVia}`;
  if (m.matchedBy === "similar") return m.reason || "Close to what you play";
  if (c.isFestival && matched.length && normalizeKey(matched[0]) !== normalizeKey(c.festivalName || c.artist)) {
    return matched.length > 1 ? `${matched[0]} and ${matched.length - 1} more you play` : `${matched[0]} plays here`;
  }
  return `You play ${matched[0] || c.artist}`;
}

// An empty deck is the normal state most days, so it shouldn't read as a
// dead end. Show what's genuinely next instead.
function mountVaultSupport(host) {
  const { identityData } = vaultConcertData();
  mountSupportDiscovery(host, {
    concerts: plannedConcerts,
    today: dutchToday(),
    counts: identityData?.artistCounts?.overall || null,
    countsComplete: identityData?.meta?.artistCountsComplete === true,
    imageFor,
    formatDate: fullDate,
    openConcert: openNight,
    statusText: currentPrivateDiscoveryNotice(),
  });
}
function caughtUp() {
  const wrap = el('<div class="caughtup"></div>');
  const discovery = document.createElement("section");
  wrap.appendChild(discovery);
  mountVaultSupport(discovery);

  const aside = dismissedConcerts.length + legacyDismissedIds.length + privatePassed.length;
  if (aside) {
    const row = el(`<div class="act-row"><button class="plain-act">Revisit ${aside} set aside</button></div>`);
    row.querySelector("button").addEventListener("click", () =>
      renderConcertsShell("aside"));
    wrap.appendChild(row);
  }
  return wrap;
}

function ticketMark(c) {
  return `<span data-ticket-id="${esc(c.id)}" ${c.practical?.ticketBought===true?'':'hidden'} title="Ticket bought" aria-label="Ticket bought" style="color:#9bd6e4;margin-left:8px;vertical-align:middle"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 6h18v4a2 2 0 0 0 0 4v4H3v-4a2 2 0 0 0 0-4Z"/><path d="m9 12 2 2 4-4"/></svg></span>`;
}
async function saveConcertPractical(c,changes) {
    if (!getGithubConfig()) { openSettings(); throw new Error("Connect GitHub first."); }
    pendingWrites++; renderSaving();
    try {
      const saved = await enqueue(()=>mutate(["data/planned.json"],files=>{
        updatePractical(files["data/planned.json"],c.id,changes);
      },"chore: update concert essentials (app)"));
      const practical=saved["data/planned.json"].concerts.find(x=>x.id===c.id).practical;
      const local=plannedConcerts.find(x=>x.id===c.id);
      if(local) local.practical=practical;

      document.querySelectorAll('[data-ticket-id]').forEach(el=>{
        if(el.dataset.ticketId===c.id) el.hidden=practical.ticketBought!==true;
      });
      document.querySelectorAll('[data-ticket-event]').forEach(el=>{
        if(el.dataset.ticketEvent===c.id) {
          el.style.background=practical.ticketBought===true?'#244d59':'';
          el.style.color=practical.ticketBought===true?'#d2f3fb':'';
        }
      });

      if (goingBody?.isConnected &&
          goingBody.querySelector('.going-layout')) {
        renderUpcoming(goingBody);
      }
      const goingTab = document.querySelector('#panel-concerts .switch [data-v="going"]');
      if (goingTab) {
        const booked = ticketedUpcoming().length;
        const count = goingTab.querySelector("i");
        if (count) count.textContent = `${booked}/${plannedConcerts.length}`;
        goingTab.setAttribute("aria-label", `Going: ${booked} with tickets, ${plannedConcerts.length} planned`);
      }
      return practical;

    } finally { pendingWrites--; renderSaving(); }
}

function upcomingHero(c, withSchedule = false) {
  const support = c.isFestival ? (c.supportingArtists || []).filter(Boolean) : normalizeSupportNames(c.supportingArtists,c);
  const node = el(`
    <div class="upcoming-hero${withSchedule ? " has-schedule" : ""}">
      <div class="upcoming-photo"></div>
      <div class="countdown">${withSchedule && c.date < dutchToday() ? "Tonight" : countdownWord(c.date)}</div>
      <h3 class="entry-artist">${esc(displayPlannedArtist(c.artist, c))}${ticketMark(c)}</h3>
      ${isTributeBilling(c) ? `<div class="entry-with" role="note">Tribute billing — original artist not confirmed. Check the event before booking.</div>` : support.length ? `<div class="entry-with">with ${esc(support.slice(0, 3).join(", "))}</div>` : ""}
      <div class="entry-place"><span class="event-venue">${esc(c.venue)} · ${esc(c.city)}</span><span class="event-date">${fullDate(c.date)}</span></div>
      <div>${workDayBadge(c)}</div>
      ${withSchedule ? `<div class="schedule-host" data-concert-id="${esc(c.id)}"></div><div class="practical-host"></div>` : ""}
      <div class="ticketswap-host"></div>
      <div class="act-row upcoming-actions" style="padding-left:0;padding-right:0">
        ${c.ticketUrl ? `<button class="plain-act" data-a="tickets">Tickets</button>` : ""}
        <button class="plain-act" data-a="unplan">Not going after all</button>
      </div>
    </div>
  `);
  setPhoto(node.querySelector(".upcoming-photo"), imageFor(c), c);
  mountConcertShare(node.querySelector(".entry-artist"), c);
  mountTicketSwap(node.querySelector(".ticketswap-host"), c, imageFor(c));
  if (withSchedule) mountSchedule(node.querySelector(".schedule-host"), { ...c, artist: displayPlannedArtist(c.artist, c) });

  if (withSchedule) mountPractical(node.querySelector(".practical-host"),c,changes=>saveConcertPractical(c,changes));

  node.querySelector('[data-a="tickets"]')?.addEventListener("click", (e) => {
    e.stopPropagation();
    window.open(c.ticketUrl, "_blank");
  });

  // Guarded: a missing node here used to take the whole render down with it,
  // which is a poor trade for one optional button.
  const un = node.querySelector('[data-a="unplan"]');
  un?.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!getGithubConfig()) { openSettings(); return; }
    un.disabled = true; un.textContent = "Removing";
    pendingWrites++; renderSaving();
    try {
      const recId = await enqueue(() => unplanConcertRemote(c));
      plannedConcerts = plannedConcerts.filter((p) => p.id !== c.id);
      if (!deckQueue.some((d) => d.id === recId)) {
        deckQueue.push({
          ...c, id: recId,
          match: { score: c.planning?.originalScore ?? 50, label: "Strong match",
                   reason: `Known artist: ${c.artist}`, matchedArtists: [c.artist] },
        });
      }
      renderConcertsShell("going");
    } catch (err) {
      console.error(err);
      syncError = err.message;
      un.disabled = false; un.textContent = "Not going after all";
      renderSaving();
    } finally { pendingWrites--; renderSaving(); }
  });

  return node;
}

// Actions commits do not trigger a Pages rebuild. Read fresh schedules once
// on entering Going / returning to the app, never on countdown ticks.
let scheduleFetchAt = 0;
let scheduleFetchPromise = null;
async function refreshGoingSchedule(concert, host) {
  try {
    const wait = concert.schedule?.lastCheckedAt ? 15 * 60000 : 60000;
    if (!scheduleFetchPromise && Date.now() - scheduleFetchAt > wait) {
      scheduleFetchAt = Date.now();
      scheduleFetchPromise = loadRequiredJSON(`https://raw.githubusercontent.com/mr-tanq/concerts/main/data/planned.json?schedule=${Date.now()}`, "concerts")
        .then(data => {
          for (const local of plannedConcerts) {
            const remote = data.concerts.find(c => c.id === local.id && c.date === local.date && normalizeKey(c.artist) === normalizeKey(local.artist) && normalizeKey(c.venue) === normalizeKey(local.venue));
            if (remote?.schedule?.date === local.date && (!local.schedule || Date.parse(remote.schedule.lastAttemptAt) >= Date.parse(local.schedule.lastAttemptAt || 0))) local.schedule = remote.schedule;
          }
        }).finally(() => { scheduleFetchPromise = null; });
    }
    if (scheduleFetchPromise) await scheduleFetchPromise;
    if (host?.isConnected) mountSchedule(host, { ...concert, artist: displayPlannedArtist(concert.artist, concert) });
    syncPlannedHeading(host?.closest(".sheet-going"), concert);
  } catch (err) { console.warn("Schedule snapshot unavailable", err); }
}

function syncPlannedHeading(sheet, concert) {
  const heading = sheet?.querySelector(".sheet-artist");
  const text = heading?.firstChild;
  if (text?.nodeType === Node.TEXT_NODE) {
    text.textContent = concert.festivalName || displayPlannedArtist(concert.artist, concert);
  }
  const warmup = sheet?.querySelector(".sheet-warmup");
  if (warmup && warmup.dataset.warmupArtists !== JSON.stringify([concert.date, concert.venue, concert.city, concert.country, warmupArtists(concert)])) {
    warmup.replaceChildren();
    mountWarmup(warmup, concert);
  }
}

// "Venue · City" without echoing the title (festivals are often their own
// venue) or repeating the city when the venue is named after it.
function placeLine(c, title = "") {
  const same = (a, b) => normalizeKey(a) === normalizeKey(b);
  const parts = [];
  if (c.venue && !same(c.venue, title)) parts.push(c.venue);
  if (c.city && !parts.some((p) => same(p, c.city))) parts.push(c.city);
  return parts.join(" · ");
}

function displayPlannedArtist(artist, concert = null) {
  const schedule = concert?.schedule?.date === concert?.date ? concert?.schedule : null;
  const main = schedule?.main?.name;
  if (typeof main === "string" && main.trim()) artist = main.trim();
  if (normalizeKey(artist) === "hallas") return "Hällas";
  const sameArtist = plannedConcerts.find((concert) =>
    normalizeKey(concert.artist) === normalizeKey(artist)
    && /\p{Ll}/u.test(concert.artist)
  );
  return sameArtist?.artist || artist;
}


function renderGoingCalendar(body) {
  const visibleConcerts = goingVisible();
  const today = dutchToday();
  const future = visibleConcerts.filter((c) => c.date && c.date >= today).sort((a, b) => a.date.localeCompare(b.date));
  if (!goingCalendarMonth) goingCalendarMonth = (future[0]?.date || today).slice(0, 7);
  const [year, month] = goingCalendarMonth.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const offset = (first.getUTCDay() + 6) % 7;
  const title = first.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const byDate = new Map();
  for (const c of visibleConcerts.filter((item) => item.date?.startsWith(goingCalendarMonth))) {
    if (!byDate.has(c.date)) byDate.set(c.date, []);
    byDate.get(c.date).push(c);
  }
  const selected = goingCalendarSelectedDate?.startsWith(goingCalendarMonth) ? goingCalendarSelectedDate : null;
  const calendar = el(`<section class="going-calendar" aria-label="Going calendar">
    <div class="calendar-head">
      <button class="calendar-nav" data-month="-1" aria-label="Previous month">‹</button>
      <div class="calendar-month-label">
        <h3 aria-live="polite">${esc(title)}</h3>
        <button class="calendar-today" aria-label="Show today in calendar">Today</button>
      </div>
      <button class="calendar-nav" data-month="1" aria-label="Next month">›</button>
    </div>
    <div class="calendar-weekdays" aria-hidden="true">
      <span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span>
    </div>
    <div class="calendar-grid"></div>
    <div class="calendar-agenda"></div>
  </section>`);
  calendar.querySelectorAll("[data-month]").forEach((button) => button.addEventListener("click", () => {
    const next = new Date(Date.UTC(year, month - 1 + Number(button.dataset.month), 1));
    goingCalendarMonth = next.toISOString().slice(0, 7);
    goingCalendarSelectedDate = null;
    renderUpcoming(body);
    body.querySelector(`[data-month="${button.dataset.month}"]`)?.focus({ preventScroll: true });
  }));
  calendar.querySelector(".calendar-today").addEventListener("click", () => {
    goingCalendarSelectedDate = dutchToday();
    goingCalendarMonth = goingCalendarSelectedDate.slice(0, 7);
    renderUpcoming(body);
    body.querySelector(".calendar-today")?.focus({ preventScroll: true });
  });
  const grid = calendar.querySelector(".calendar-grid");
  const cells = Math.ceil((offset + daysInMonth) / 7) * 7;
  for (let i = 0; i < cells; i++) {
    const day = i - offset + 1;
    if (day < 1 || day > daysInMonth) {
      grid.appendChild(el('<div class="calendar-day is-outside" aria-hidden="true"></div>'));
      continue;
    }
    const date = `${goingCalendarMonth}-${String(day).padStart(2, "0")}`;
    const concerts = byDate.get(date) || [];
    const shift = workDayDetails(date);
    const color = /morning/.test(shift?.label || "") ? "#83c8ed"
      : /evening/.test(shift?.label || "") ? "#e9b65e"
      : /night/.test(shift?.label || "") ? "#af98e8" : null;
    const cell = el(`<button class="calendar-day ${date === today ? "is-today" : ""} ${date === selected ? "is-selected" : ""}"
      data-date="${date}" aria-pressed="${date === selected}" ${date === today ? 'aria-current="date"' : ""}
      style="--day-shift:${color || 'transparent'}" aria-label="${esc(fullDate(date))}, ${esc(shift?.label || "")}, ${concerts.length} concerts">
      <span class="calendar-number">${day}</span>
      ${color ? `<span class="calendar-shift" title="${esc(shift?.label || "")}">${esc(shift?.label || "")}</span>` : ''}
      ${concerts.slice(0, 2).map((c) => `<span class="calendar-event" data-ticket-event="${esc(c.id)}" style="${c.practical?.ticketBought===true?'background:#244d59;color:#d2f3fb':''}">${esc(displayPlannedArtist(c.artist, c))}${ticketMark(c)}</span>`).join("")}
      ${concerts.length > 2 ? `<span class="calendar-more">+${concerts.length - 2} more</span>` : ""}
    </button>`);
    cell.addEventListener("click", () => {
      goingCalendarSelectedDate = date;
      renderUpcoming(body);
      body.querySelector(`[data-date="${date}"]`)?.focus({ preventScroll: true });
      body.querySelector(".calendar-agenda")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    grid.appendChild(cell);
  }
  const agenda = calendar.querySelector(".calendar-agenda");
  if (selected) {
    const concerts = byDate.get(selected) || [];
    agenda.appendChild(el(`<p class="whisper">${weekdayShort(selected)} ${fullDate(selected)} · ${esc(workDayDetails(selected)?.label || "")}</p>`));
    if (!concerts.length) agenda.appendChild(el('<p class="calendar-empty">No concerts on this day.</p>'));
    for (const c of concerts) {
      const row = el(`<button class="calendar-agenda-row">
        <strong>${esc(displayPlannedArtist(c.artist, c))}${ticketMark(c)}</strong>
        <span>${esc(c.venue)} · ${esc(c.city)}${c.time ? ` · ${esc(c.time)}` : ""}</span>
      </button>`);
      row.addEventListener("click", () => openNight(c));
      agenda.appendChild(row);
    }
  } else {
    agenda.appendChild(el('<p class="calendar-empty">Tap a day for concert details.</p>'));
  }
  body.appendChild(calendar);
}

let nextNightClock = null;
function clearNextNightClock() { clearInterval(nextNightClock); nextNightClock = null; }

function mountWarmup(host, concert) {
  host.dataset.warmupArtists = JSON.stringify([concert.date, concert.venue, concert.city, concert.country, warmupArtists(concert)]);
  const unique = warmupArtists(concert);
  const section = el(`<section class="night-warmup" aria-label="Listening warm-up">
    <p class="footnote" data-warmup-period hidden></p>
    <div class="warmup-artists"></div>
  </section>`);
  for (const name of unique) {
    const label = artistLabel(displayPlannedArtist(name));
    const row = el(`<div class="warmup-artist"><div><strong>${esc(label)}</strong><span data-warmup-name="${esc(name)}">Explore their music</span></div>
      <a class="plain-act" href="https://open.spotify.com/search/${encodeURIComponent(name)}" target="_blank" rel="noopener noreferrer" aria-label="Find ${esc(label)} on Spotify">Listen ↗</a></div>`);
    const entry = el('<div class="warmup-entry"></div>');
    entry.appendChild(row);
    mountWarmupSetlist(entry, concert, name, setlists);
    section.querySelector('.warmup-artists').appendChild(entry);
  }
  host.appendChild(section);
  updateWarmupListening(section);
}

function updateWarmupListening(section) {
  const window = listeningWindow(vaultConcertData().timeseriesData, dutchToday());
  const period = section.querySelector("[data-warmup-period]");
  if (period) {
    period.hidden = !window?.weeks?.length;
    period.textContent = window?.weeks?.length
      ? `${window.weeks.length} recorded weeks · weeks of ${fullDate(window.weeks[0])} – ${fullDate(window.weeks.at(-1))}` : "";
  }
  for (const row of section.querySelectorAll("[data-warmup-name]")) {
    const plays = window?.plays(row.dataset.warmupName) || 0;
    row.textContent = plays ? `${plays} recorded ${plays === 1 ? "play" : "plays"} in this period` : "Explore their music";
  }
}

function seasonOverview(concerts) {
  const s = seasonSummary(concerts, workDayDetails);
  const largest = Math.max(1, ...s.months.map(m => m.total));
  const node = el(`<details class="season-overview night-disclosure" aria-label="Your concert season">
    <summary>The season ahead <span aria-hidden="true">⌄</span></summary>
    <h2>${goingFilter === "tickets"
      ? `${s.shows} ${s.shows === 1 ? 'night' : 'nights'} booked.`
      : goingFilter === "interested"
        ? `${s.shows} ${s.shows === 1 ? 'show' : 'shows'} on your radar.<br><em>No tickets yet.</em>`
        : `${s.shows} ${s.shows === 1 ? 'show' : 'shows'} in view.<br><em>${s.booked} ${s.booked === 1 ? 'ticket' : 'tickets'} bought.</em>`}</h2>
    <p class="season-caption">${s.nights} ${s.nights === 1 ? 'date' : 'different dates'}${s.work ? ` · ${s.work} on a working evening or night${s.arranged ? `, ${s.arranged} with time off arranged` : ''}` : ''}.</p>
    <div class="season-chart">
      <div class="season-months">${s.months.map(m => `<div class="season-month">
        <span>${MONTHS[Number(m.month.slice(5,7)) - 1].toUpperCase()} ${esc(m.month.slice(2,4))}</span>
        <span class="season-track" role="img" aria-label="${m.total} shows: ${m.booked} ticket bought, ${m.planned} planned, ${m.work} without tickets on a working evening or night">
          <i class="season-booked" style="width:${m.booked / largest * 100}%"></i><i class="season-planned" style="width:${m.planned / largest * 100}%"></i><i class="season-work" style="width:${m.work / largest * 100}%"></i>
        </span><b>${m.total}</b></div>`).join('')}</div>
      <p class="season-key"><span><i class="season-booked"></i>Ticket bought</span><span><i class="season-planned"></i>Planned</span><span><i class="season-work"></i>Work · no ticket</span></p>
      <p class="footnote">Buying a ticket does not mean time off is arranged.</p>
    </div>
  </details>`);
  return node;
}

function nextNight(concert) {
  const days = daysUntil(concert.date);
  const node = el(`<section class="next-night" aria-label="Next night">
    <button type="button" class="next-night-open" aria-label="Open ${esc(displayPlannedArtist(concert.artist, concert))}: times and essentials">
      <span class="next-night-photo" aria-hidden="true"></span>
      <span class="next-night-copy">
        <span class="next-night-count" aria-hidden="true">${days > 0 ? `<b>${days}</b>` : ""}<span>${days <= 0 ? 'Tonight' : days === 1 ? 'Night to go' : 'Nights to go'}</span></span>
        <span class="next-night-date">${weekdayShort(concert.date)} · ${fullDate(concert.date)}</span>
        <strong>${esc(displayPlannedArtist(concert.artist, concert))}${ticketMark(concert)}</strong>
        <span class="next-night-venue">${esc([concert.venue,concert.city].filter(Boolean).join(', '))}</span>
      </span>
    </button>
    <div class="next-night-meta">${workDayBadge(concert)}</div>
    <p class="next-night-live" role="timer" aria-live="off" hidden></p>
  </section>`);
  setPhoto(node.querySelector('.next-night-photo'), imageFor(concert), concert);
  node.querySelectorAll('button').forEach(button => button.addEventListener('click', () => openNight(concert)));
  const tick = () => {
    if (!node.isConnected) { clearNextNightClock(); return; }
    if (document.hidden || !document.getElementById('panel-concerts')?.classList.contains('active')) return;
    const text = scheduleCountdown(concert);
    const clock = node.querySelector('.next-night-live');
    clock.textContent = text; clock.hidden = !text;
  };
  // Start after insertion, and keep the existing venue-local countdown logic.
  queueMicrotask(tick);
  nextNightClock = setInterval(tick, 15000);
  return node;
}

function renderUpcoming(body) {
  clearNextNightClock();
  goingBody = body;
  clearScheduleClock();
  body.innerHTML = "";
  // One control bar: the filter is the main choice; list/calendar and "add"
  // are small icon tools on the right.
  if (!goingFilter) goingFilter = loadGoingFilter();
  const counts = {
    tickets: ticketedUpcoming().length,
    interested: interestedUpcoming().length,
    all: plannedConcerts.length,
  };
  const labels = { tickets: "Tickets", interested: "Interested", all: "All" };
  const toCalendar = goingLayout === "list";
  const layout = el(`<div class="going-layout going-bar">
    <div class="going-filter" role="group" aria-label="Which planned concerts">
      ${GOING_FILTERS.map(f => `<button type="button" data-filter="${f}" class="${goingFilter === f ? "on" : ""}" aria-pressed="${goingFilter === f}">${labels[f]}<i>${counts[f]}</i></button>`).join("")}
    </div>
    <div class="going-tools">
      <button type="button" class="going-tool" data-layout-toggle aria-label="${toCalendar ? "Show as calendar" : "Show as list"}" title="${toCalendar ? "Calendar" : "List"}">
        ${toCalendar
          ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5.5" width="16" height="14" rx="1.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/></svg>'
          : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14"/></svg>'}
      </button>
      <button type="button" class="going-tool going-add" aria-label="Find a concert to add to Deciding" title="Add a concert">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
      </button>
    </div>
  </div>`);
  layout.querySelector("[data-layout-toggle]").addEventListener("click", () => {
    goingLayout = goingLayout === "list" ? "calendar" : "list";
    try { localStorage.setItem("lm_going_layout", goingLayout); } catch {}
    renderUpcoming(body);
    body.querySelector("[data-layout-toggle]")?.focus({ preventScroll: true });
  });
  const add = layout.querySelector(".going-add");
  add.addEventListener("click", () => openConcertSearch({
    button: add,
    connect: openSettings,
    stateFor: c => concertSearchState(c, { recommendations: deckQueue, planned: plannedConcerts, dismissed: dismissedConcerts, archived: archiveConcerts, dismissedIds: legacyDismissedIds }),
    addConcert: addSearchConcertRemote,
    privateSearch: (place)=>{
      if(!privateSessionCurrent())throw Error("Sign in to the Listening Vault and let your listening statistics load first.");
      return listeningData.searchPrivateLocation(place,dutchToday());
    },
    showDeciding: () => renderConcertsShell("stage"),
  }));
  layout.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    if (goingFilter === button.dataset.filter) return;
    goingFilter = button.dataset.filter;
    try { localStorage.setItem("lm_going_filter", goingFilter); } catch {}
    goingCalendarMonth = null; // calendar reopens on the first month with a show in this filter
    goingCalendarSelectedDate = null;
    renderUpcoming(body);
    body.querySelector(`[data-filter="${goingFilter}"]`)?.focus({ preventScroll: true });
  }));
  body.appendChild(layout);
  body.appendChild(renderTicketWatchList(plannedConcerts));
  if (goingFilter !== "all" && !counts[goingFilter]) {
    body.appendChild(el(goingFilter === "tickets"
      ? '<p class="void">No upcoming concerts with a ticket yet. Open one and tap “I have a ticket”.</p>'
      : '<p class="void">Every upcoming concert already has a ticket.</p>'));
    return;
  }

  const today = dutchToday();
  const sorted = [...goingVisible()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const stillUpcoming = c => (c.endDate || c.date) >= today || (c.schedule?.date === c.date && Date.parse(c.schedule.end?.at) > Date.now());
  const upcoming = sorted.filter(stillUpcoming);
  const past = sorted.filter(c => !stillUpcoming(c));
  // Anticipation first, statistics last: the next night and the list come
  // before the season overview, which closes the page.
  const season = upcoming.length ? seasonOverview(upcoming) : null;
  if (goingLayout === "calendar") {
    renderGoingCalendar(body);
    if (season) body.appendChild(season);
    return;
  }

  if (!sorted.length) {
    body.appendChild(el(`<p class="void">Nothing planned. Swipe right on something.</p>`));
    return;
  }

  // The next concert gets the whole stage; the rest are a quiet index.
  // A flat list of equal cards hides the only thing that matters — what's soon.
  if (upcoming.length) {
    body.appendChild(nextNight(upcoming[0]));
    refreshGoingSchedule(upcoming[0], null);
  }

  const search = el(`<input type="search" class="archive-filter-search"
    aria-label="Search planned concerts"
    placeholder="Search artist, room, city or date"
    value="${esc(goingSearchQuery)}">`);
  const results = el('<div class="going-search-results"></div>');
  // A short list needs no search box.
  if (sorted.length > 12 || goingSearchQuery) body.appendChild(search);
  body.appendChild(results);
  if (season) body.appendChild(season);

  function renderResults() {
    results.innerHTML = "";
    const searching = Boolean(goingSearchQuery.trim());
    const candidates = searching
      ? sorted : [...upcoming.slice(1), ...past];
    const matches = new Set(searchArchiveConcerts(
      candidates.map(c => ({ ...c, seenArtists: artistsOf(c) })),
      goingSearchQuery
    ).map(c => c.id));
    const rest = candidates.filter(c => matches.has(c.id));

    if (searching) results.appendChild(el(
      `<p class="filter-note" role="status">${rest.length} shows found</p>`
    ));
    if (!rest.length) {
      if (searching) results.appendChild(el(
        '<p class="void">No matching planned concerts.</p>'
      ));
      return;
    }

    const list = el('<div class="upcoming-list season-list"></div>');
    let lastGroup = null;
    for (const c of rest) {
      const group = searching ? "Search results"
        : !stillUpcoming(c) ? "Passed shows"
        : new Date(c.date + 'T12:00:00Z').toLocaleDateString('en-GB', {month:'long',year:'numeric',timeZone:'UTC'});
      if (group !== lastGroup) {
        list.appendChild(el(`<div style="padding:16px var(--gutter) 8px"><p class="whisper">${esc(group)}</p></div>`));
        lastGroup = group;
      }
      const row = el(`
        <button type="button" class="upcoming-row season-row">
          <span class="when"><span>${weekdayShort(c.date)}</span><b>${esc(String(Number(c.date.slice(8,10))))}</b></span>
          <div class="who">
            <b>${esc(displayPlannedArtist(c.artist, c))}${goingFilter === "tickets" ? "" : ticketMark(c)}</b>
            <span class="event-meta"><span class="event-venue">${esc(placeLine(c, displayPlannedArtist(c.artist, c)))}</span></span>
            ${workDayBadge(c) ? `<div>${workDayBadge(c)}</div>` : ""}
          </div>
        </button>
      `);
      row.addEventListener("click", () => openNight(c));
      list.appendChild(row);
    }
    results.appendChild(list);
  }

  search.addEventListener("input", () => {
    goingSearchQuery = search.value;
    renderResults();
  });
  renderResults();
}

function renderAside(body) {
  body.innerHTML = "";
  const total = dismissedConcerts.length + legacyDismissedIds.length + privatePassed.length;
  refreshPrivateDiscovery();
  if (!total) {
    body.appendChild(el(`<p class="void">Nothing set aside.</p>`));
    return;
  }

  const head = el(`
    <div style="padding:0 var(--gutter)">
      <p class="lede">${total} you passed on.</p>
      <p class="footnote">Nothing here is deleted. Bring any of them back.</p>
      <div class="act-row" style="padding-left:0;padding-right:0">
        <button class="plain-act" id="restore-all">Bring back all ${total}</button>
      </div>
    </div>
  `);
  const restoreAll = head.querySelector("#restore-all");
  armConfirm(restoreAll, `Tap again to bring back ${total}`, async () => {
    restoreAll.disabled = true; restoreAll.textContent = "Restoring";
    await doRestore([...dismissedConcerts,...privatePassed], [...legacyDismissedIds]);
  });
  body.appendChild(head);

  const list = el(`<div style="margin-top:34px"></div>`);
  for (const rec of [...dismissedConcerts,...privatePassed]) {
    const row = el(`
      <div class="aside-row">
        <div class="entry-photo"></div>
        <div class="who">
          <b>${esc(displayPlannedArtist(rec.artist, rec))}</b>
          <span>${esc(rec.venue)} · ${esc(rec.city)} · ${fullDate(rec.date)}</span>
        </div>
        <button class="plain-act">Back</button>
      </div>
    `);
    setPhoto(row.querySelector(".entry-photo"), rec.privateDiscovery?privateCardImage(rec):imageFor(rec), rec.privateDiscovery?null:rec);
    const btn = row.querySelector("button");
    btn.addEventListener("click", async () => {
      btn.disabled = true; btn.textContent = "…";
      await doRestore([rec], []);
    });
    list.appendChild(row);
  }

  // Legacy passes are bare ids with nothing to show, so they collapse into
  // one quiet section instead of hundreds of unreadable rows.
  if (legacyDismissedIds.length) {
    const n = legacyDismissedIds.length;
    const legacy = el(`
      <details class="aside-legacy">
        <summary>
          <span class="whisper">${n} older passes</span>
          <span class="aside-legacy-hint">Show</span>
        </summary>
        <p class="footnote">Older suggestions can be brought back with the next update.</p>
        <div class="act-row" style="padding-left:0;padding-right:0">
          <button type="button" class="plain-act" data-restore-legacy>Bring back all ${n} older</button>
        </div>
        <div class="aside-legacy-list"></div>
      </details>
    `);
    const restoreLegacy = legacy.querySelector("[data-restore-legacy]");
    armConfirm(restoreLegacy, `Tap again to bring back ${n}`, async () => {
      restoreLegacy.disabled = true; restoreLegacy.textContent = "Restoring";
      await doRestore([], [...legacyDismissedIds]);
    });
    const hint = legacy.querySelector(".aside-legacy-hint");
    const holder = legacy.querySelector(".aside-legacy-list");
    legacy.addEventListener("toggle", () => {
      hint.textContent = legacy.open ? "Hide" : "Show";
      if (!legacy.open || holder.childElementCount) return;
      // Built lazily: most visits never open this.
      for (const id of legacyDismissedIds) {
        const pretty = id.replace(/^rec-(podiuminfo-)?/, "").replace(/-/g, " ");
        const row = el(`
          <div class="aside-row">
            <div class="who"><span>${esc(pretty)}</span></div>
            <button type="button" class="plain-act">Back</button>
          </div>
        `);
        const btn = row.querySelector("button");
        btn.addEventListener("click", async () => {
          btn.disabled = true; btn.textContent = "…";
          await doRestore([], [id]);
        });
        holder.appendChild(row);
      }
    });
    list.appendChild(legacy);
  }
  body.appendChild(list);
}

// In-place "are you sure": the first tap arms the button and changes its
// label, a second tap within a few seconds runs the action. Replaces the
// browser's confirm() popup, which broke the look of the app.
function armConfirm(button, confirmLabel, action, ms = 4000) {
  const original = button.textContent;
  let timer = null;
  button.addEventListener("click", async (event) => {
    if (button.disabled) return;
    if (!button.classList.contains("is-armed")) {
      button.classList.add("is-armed");
      button.textContent = confirmLabel;
      timer = setTimeout(() => {
        button.classList.remove("is-armed");
        button.textContent = original;
      }, ms);
      return;
    }
    clearTimeout(timer);
    button.classList.remove("is-armed");
    await action(event);
  });
}

async function doRestore(recs, legacyIds) {
  pendingWrites++; renderSaving();
  try {
    const privateRows=recs.filter(r=>r.privateDiscovery);
    recs=recs.filter(r=>!r.privateDiscovery);
    if(privateRows.length){
      const data=listeningData,epoch=data?.auth.epoch();
      for(const row of privateRows){
        if(!privateSessionCurrent()||epoch!==data.auth.epoch())throw Error("Sign in to restore suggestions");
        privateDecisionRevision++;
        const result=await data.hideSuggestion(row.id,row.endDate||row.date,false);
        if(!privateSessionCurrent()||epoch!==data.auth.epoch())return;
        if(result?.hidden!==false)throw Error("Could not restore suggestion");
        privateHidden=privateHidden.filter(id=>id!==row.id);privateDecisionRevision++;
        applyPrivateDeck();
      }
    }
    if(recs.length||legacyIds.length)await enqueue(() => restoreConcertsRemote(recs, legacyIds));
    const ids = new Set([...recs.map((r) => r.id), ...legacyIds]);
    dismissedConcerts = dismissedConcerts.filter((d) => !ids.has(d.id));
    legacyDismissedIds = legacyDismissedIds.filter((id) => !ids.has(id));
    for (const r of recs) {
      const { dismissedAt, ...clean } = r;
      deckQueue.push(clean);
    }
    deckQueue.sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));
    renderConcertsShell("aside");
  } catch (err) {
    console.error(err);
    syncError = err.message;
    renderConcertsShell("aside");
  } finally { pendingWrites--; renderSaving(); }
}

// ==========================================================================
// PAST-CONCERT RECONCILIATION
// ==========================================================================
//
// A planned date passing is only a prompt to ask, never proof of attendance —
// nothing is archived without an explicit yes. Both answers remove it from
// the going list; only yes writes to the Archive, and the Archive write
// happens FIRST so a failure mid-way leaves the concert safely planned
// rather than losing it entirely.

function archiveRecordFrom(p) {
  return {
    id: `archived-${String(p.id || "").replace(/^planned-/, "")}` || `archived-${Date.now()}`,
    artist: p.artist,
    supportingArtists: p.supportingArtists || [],
    date: p.date,
    venue: p.venue,
    venueFamily: p.venueFamily || p.venue,
    city: p.city,
    country: p.country || null,
    isFestival: p.isFestival || false,
    festivalName: p.festivalName || null,
    ...(p.isFestival ? {endDate:p.endDate || p.date} : {}),
    image: p.image || imageFor(p) || null,
    urls: [p.sourceUrl, p.ticketUrl].filter(Boolean),
    genreHints: p.genreHints || [],
    notes: null,
    rating: null,
    lineup: p.lineup || [],
    source: p.source || "podiuminfo",
    sourceId: p.sourceId ?? null,
    importedFromPlannedId: p.id || null,
    addedAt: new Date().toISOString(),
  };
}

async function attendedConcertRemote(plannedRec) {
  const ARCH = "data/archive.json";
  const PLANNED = "data/planned.json";
  const saved = await mutate([ARCH, PLANNED], (f) => {
    const archive = f[ARCH], planned = f[PLANNED];
    const rec = archiveRecordFrom(plannedRec);

    const dup = archive.concerts.some(c => sameSearchConcert(c, rec));
    if (!dup) archive.concerts.push(rec);
    archive.concerts.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (archive.meta) {
      archive.meta.totalConcerts = archive.concerts.length;
      archive.meta.lastUpdated = new Date().toISOString();
    }

    const i = planned.concerts.findIndex((c) => c.id === plannedRec.id);
    if (i !== -1) {
      planned.concerts.splice(i, 1);
      planned.meta.lastUpdated = new Date().toISOString();
    }
  }, `chore: archive attended ${plannedRec.id} (app)`);
  return saved[ARCH];
}

async function notAttendedConcertRemote(plannedRec) {
  const PLANNED = "data/planned.json";
  const HIST = "data/recommendation-history.json";
  await mutate([PLANNED, HIST], (f) => {
    const planned = f[PLANNED], history = f[HIST];

    const i = planned.concerts.findIndex((c) => c.id === plannedRec.id);
    if (i !== -1) {
      planned.concerts.splice(i, 1);
      planned.meta.lastUpdated = new Date().toISOString();
    }

    if (!Array.isArray(history.notAttendedIds)) history.notAttendedIds = [];
    if (!history.notAttendedIds.includes(plannedRec.id)) history.notAttendedIds.push(plannedRec.id);

    const recId = plannedRec.recommendationId || String(plannedRec.id || "").replace(/^planned-/, "rec-");
    history.plannedIds = (history.plannedIds || []).filter((id) => id !== recId);
    if (!Array.isArray(history.dismissedIds)) history.dismissedIds = [];
    if (!history.dismissedIds.includes(recId)) history.dismissedIds.push(recId);
  }, `chore: mark not attended ${plannedRec.id} (app)`);
}

function pastPlannedConcerts(historyData) {
  const today = dutchToday();
  const settled = new Set(historyData?.notAttendedIds || []);
  return plannedConcerts
    .filter((c) => c.date && (c.endDate || c.date) < today && !settled.has(c.id))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Reuse the formatter, never the date: a long-lived phone tab must still
// see Amsterdam midnight and DST correctly without a reload.
let dutchDayFormatter;
function dutchToday(at = Date.now()) {
  const parts = (dutchDayFormatter ||= new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit"
  })).formatToParts(new Date(at));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function calendarDaysBetween(from, to) {
  const number = (iso) => {
    const [year, month, day] = iso.split("-").map(Number);
    return Date.UTC(year, month - 1, day) / 86400000;
  };
  return number(to) - number(from);
}

function workReminderFor(concert, today) {
  if (!concert.date) return null;
  const shift = workDayDetails(concert.date);
  if (!shift) return null;
  const kind = shift.category === "red" ? "freeDay"
    : shift.category === "orange" ? "lateStart" : null;
  if (!kind) return null;
  const remaining = calendarDaysBetween(today, concert.date);
  if (remaining < 0 || remaining > (kind === "freeDay" ? 40 : 30)) return null;
  const answer = concert.workArrangement;
  if (answer?.kind === kind) {
    if (answer.status === "yes") return null;
    if (answer.status === "notYet" && answer.askedOn
      && calendarDaysBetween(answer.askedOn, today) < 2) return null;
  }
  return { concert, kind, remaining };
}

async function saveWorkArrangementRemote(concert, kind, status, today) {
  const PLANNED = "data/planned.json";
  await mutate([PLANNED], (files) => {
    const planned = files[PLANNED];
    const current = planned.concerts.find((item) => item.id === concert.id);
    if (!current) throw new Error("Concert no longer in Going");
    current.workArrangement = { kind, status, askedOn: today };
    planned.meta.lastUpdated = new Date().toISOString();
  }, `chore: update work arrangement for ${concert.id} (app)`);
}

function recommendationFromPlanned(concert) {
  const id = concert.recommendationId || String(concert.id).replace(/^planned-/, "rec-");
  const now = new Date().toISOString();
  return {
    id, source: concert.source || "podiuminfo",
    sourceId: concert.sourceId ?? null,
    artist: concert.artist,
    lineup: concert.lineup || [],
    supportingArtists: concert.supportingArtists || [],
    matchedArtists: [concert.artist],
    date: concert.date, time: concert.time || null,
    venue: concert.venue, city: concert.city,
    country: concert.country || "??",
    isFestival: concert.isFestival || false,
    image: concert.image || null,
    ticketUrl: concert.ticketUrl || null,
    sourceApis: concert.sourceApis || ["podiuminfo"],
    sourceUrl: concert.sourceUrl || null,
    ...(concert.manualSearch ? { manualSearch: concert.manualSearch } : {}),
    ...(concert.officialUrl ? { officialUrl: concert.officialUrl } : {}),
    match: {
      score: concert.planning?.originalScore ?? 50,
      label: "Strong match", matchedBy: "direct",
      reason: `Known artist: ${concert.artist}`,
      matchedArtists: [concert.artist]
    },
    discoveredAt: now, lastSeenAt: now, dismissedAt: now
  };
}

async function removeGoingAfterReminderRemote(concert) {
  const PLANNED = "data/planned.json";
  const HIST = "data/recommendation-history.json";
  const recId = concert.recommendationId || String(concert.id).replace(/^planned-/, "rec-");
  let savedSnapshot;

  // Save the full snapshot before removing Going; retries can finish safely.
  await mutate([HIST, PLANNED], (files) => {
    const planned = files[PLANNED], history = files[HIST];
    const current = planned.concerts.find((item) => item.id === concert.id);
    const id = current
      ? current.recommendationId || String(current.id).replace(/^planned-/, "rec-")
      : recId;
    const previous = (history.dismissed || []).find((item) => item.id === id);
    savedSnapshot = current ? recommendationFromPlanned(current) : previous;
    if (!savedSnapshot) throw new Error("Concert no longer in Going or Set aside");
    if (previous?.dismissedAt) savedSnapshot.dismissedAt = previous.dismissedAt;

    const alreadySaved = !current
      && !(history.plannedIds || []).includes(id)
      && (history.dismissedIds || []).includes(id);
    if (alreadySaved) return [];

    history.plannedIds = (history.plannedIds || []).filter((value) => value !== id);
    if (!Array.isArray(history.dismissedIds)) history.dismissedIds = [];
    if (!history.dismissedIds.includes(id)) history.dismissedIds.push(id);
    history.dismissed = (history.dismissed || []).filter((item) => item.id !== id);
    history.dismissed.unshift(savedSnapshot);

    if (!current) return [HIST];
    planned.concerts = planned.concerts.filter((item) => item.id !== concert.id);
    planned.meta.lastUpdated = new Date().toISOString();
    return [HIST, PLANNED];
  }, `chore: move ${concert.id} to Set aside (app)`);
  return savedSnapshot;
}

function askWorkArrangements() {
  if (!getGithubConfig()) return;
  const root = document.getElementById("settings-modal-root");
  if (!root || root.childElementCount) return;

  const today = dutchToday();
  const reminder = plannedConcerts
    .map((concert) => workReminderFor(concert, today))
    .filter(Boolean)
    .sort((a, b) => a.concert.date.localeCompare(b.concert.date))[0];
  if (!reminder) return;

  const { concert, kind } = reminder;
  const question = kind === "freeDay"
    ? "Did you already ask for a free day?"
    : "Did you tell work you'll arrive two hours later the next day?";
  const veil = el(`
    <div class="veil">
      <div class="panel">
        <p class="whisper">Work and concerts</p>
        <p class="lede">${question}</p>
        <div class="prompt-photo"></div>
        <p class="lede" style="font-size:24px;margin-top:20px">${esc(displayPlannedArtist(concert.artist, concert))}</p>
        <p class="footnote" style="margin-top:8px">${weekdayShort(concert.date)} ${fullDate(concert.date)} · ${esc(concert.venue)}, ${esc(concert.city)}</p>
        <div>${workDayBadge(concert)}</div>
        <p class="status" id="work-prompt-status"></p>
        <div class="act-row" style="padding-left:0;padding-right:0;gap:20px;flex-wrap:wrap">
          <button class="plain-act" id="work-no">I will not go</button>
          <button class="plain-act" id="work-later">Not yet</button>
          <button class="plain-act" id="work-yes">Yes I did</button>
        </div>
      </div>
    </div>
  `);
  root.appendChild(veil);
  setPhoto(veil.querySelector(".prompt-photo"), imageFor(concert), concert);

  const buttons = [...veil.querySelectorAll("button")];
  const status = veil.querySelector("#work-prompt-status");
  async function answer(choice) {
    buttons.forEach((button) => { button.disabled = true; });
    status.textContent = "Saving…";
    status.className = "status";
    try {
      if (choice === "no") {
        const snapshot = await enqueue(() => removeGoingAfterReminderRemote(concert));
        plannedConcerts = plannedConcerts.filter((item) => item.id !== concert.id);
        dismissedConcerts = dismissedConcerts.filter((item) => item.id !== snapshot.id);
        dismissedConcerts.unshift(snapshot);
        legacyDismissedIds = legacyDismissedIds.filter((id) => id !== snapshot.id);
      } else {
        await enqueue(() => saveWorkArrangementRemote(concert, kind, choice, today));
        concert.workArrangement = { kind, status: choice, askedOn: today };
      }
      renderConcertsShell("going");
      root.innerHTML = "";
      askWorkArrangements();
    } catch (err) {
      console.error(err);
      status.textContent = `${err.message}. Please try again.`;
      status.className = "status bad";
      buttons.forEach((button) => { button.disabled = false; });
    }
  }
  veil.querySelector("#work-no").addEventListener("click", () => answer("no"));
  veil.querySelector("#work-later").addEventListener("click", () => answer("notYet"));
  veil.querySelector("#work-yes").addEventListener("click", () => answer("yes"));
}

function askAboutPast(queue) {
  if (!queue.length) { askWorkArrangements(); return; }
  const root = document.getElementById("settings-modal-root");
  const rec = queue[0];
  const lineup = (rec.lineup?.length ? rec.lineup : [rec.artist, ...(rec.supportingArtists || [])]).filter(Boolean);

  root.innerHTML = "";
  const veil = el(`
    <div class="veil">
      <div class="panel">
        <p class="whisper">${queue.length > 1 ? `${queue.length} nights to confirm` : "One night to confirm"}</p>
        <p class="lede">Were you there?</p>
        <div class="prompt-photo"></div>
        <p class="lede" style="font-size:24px;margin-top:20px">${esc(displayPlannedArtist(rec.artist, rec))}</p>
        <p class="footnote" style="margin-top:8px">${weekdayShort(rec.date)} ${fullDate(rec.date)} · ${esc(rec.venue)}, ${esc(rec.city)}</p>
        ${lineup.length > 1 ? `<p class="prompt-lineup">${esc(lineup.join(" · "))}</p>` : ""}
        <p class="status" id="prompt-status"></p>
        <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
          <button class="plain-act" id="p-yes">Yes, I was</button>
          <button class="plain-act" id="p-no">No, I missed it</button>
          <button class="plain-act" id="p-later">Later</button>
        </div>
        ${inkPreview ? `<div class="act-row" style="padding-left:0;padding-right:0"><button class="plain-act" id="p-ink">Open the morning after →</button></div>` : ""}
      </div>
    </div>
  `);
  root.appendChild(veil);
  setPhoto(veil.querySelector(".prompt-photo"), imageFor(rec), rec);

  const status = veil.querySelector("#prompt-status");
  const yes = veil.querySelector("#p-yes");
  const no = veil.querySelector("#p-no");

  const next = () => { root.innerHTML = ""; askAboutPast(queue.slice(1)); };

  async function answer(went) {
    yes.disabled = no.disabled = true;
    status.textContent = went ? "Adding to the archive…" : "Removing…";
    status.className = "status";
    try {
      const savedArchive = await enqueue(() => (went ? attendedConcertRemote(rec) : notAttendedConcertRemote(rec)));
      if (went) refreshArchiveViews(savedArchive);
      plannedConcerts = plannedConcerts.filter((c) => c.id !== rec.id);
      renderConcertsShell("going");
      next();
    } catch (err) {
      console.error(err);
      // Left planned on purpose — better a repeated question than a lost night.
      status.textContent = `${err.message}. Still in your list, nothing lost.`;
      status.className = "status bad";
      yes.disabled = no.disabled = false;
    }
  }

  yes.addEventListener("click", () => answer(true));
  no.addEventListener("click", () => answer(false));
  veil.querySelector("#p-later").addEventListener("click", next);
  veil.querySelector("#p-ink")?.addEventListener("click", () => openInk({ kind: "night", id: rec.id }));
}

// ==========================================================================
// LISTENING MIRROR 2.0 — Ink & Strata preview (entity pages)
// ==========================================================================
//
// Everything below runs only with the preview setting on. js/ink/ is loaded
// on first use; the app passes it one bridge object (inkContext), so the new
// pages read the same data and write through the same writer (mutate) as
// the current screens. With the preview off none of this is reached.

let inkRouter = null;
let inkLoading = null;
let inkCatalogue = null;
let inkSimilarity = null;

function inkListening() {
  if (ldeMode === "off") return { state: "off" };
  const v = vaultConcertData();
  if (v.timeseriesData) return { state: "ready", identity: v.identityData, timeseries: v.timeseriesData };
  if (!listeningData) return { state: vaultStartFailed ? "unavailable" : "loading" };
  if (!listeningData.auth?.isSignedIn?.()) return { state: "signed-out" };
  return { state: listeningData.vaultState === "error" ? "unavailable" : "loading" };
}

// Saving feedback and error reporting, as every other write in the app.
async function saveSetlistRemote(c, change, message) {
  const SETLISTS = "data/setlists.json";
  const saved = await inkWrite(() => mutate([SETLISTS], (f) => { change(f[SETLISTS]); return [SETLISTS]; }, message));
  const entry = saved[SETLISTS].setlists?.[c.id];
  if (entry) setlists.set(c.id, entry); else setlists.delete(c.id);
  inkTodayRefresh();
  return entry || null;
}

async function inkWrite(task) {
  pendingWrites++; renderSaving();
  try { return await enqueue(task); }
  catch (err) { console.error(err); syncError = err.message; renderSaving(); throw err; }
  finally { pendingWrites--; renderSaving(); }
}

// Story chapter names (Master Spec §4.7, §8.7): the owner renames a chapter;
// an empty name gives the data's own title back.
async function saveChapterNameRemote(id, name) {
  if (!/^\d{4}$/.test(String(id))) throw new Error("Unknown chapter");
  const FILE = "data/story-chapters.json";
  return mutate([FILE], (f) => {
    const doc = f[FILE] || {};
    doc.names = { ...(doc.names || {}) };
    if (name) doc.names[id] = name; else delete doc.names[id];
    doc.meta = { ...(doc.meta || {}), lastUpdated: new Date().toISOString() };
    f[FILE] = doc;
  }, `story: ${name ? `name chapter ${id}` : `reset chapter ${id}`}`);
}

async function saveConcertRatingRemote(concert, rating) {
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 5)) throw new Error("A rating is 1 to 5");
  const ARCH = "data/archive.json";
  const saved = await mutate([ARCH], (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    row.rating = rating;
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
  }, `chore: ${rating ? "rate" : "clear rating of"} ${concert.id} (app)`);
  return saved[ARCH];
}

// The Morning After photo: its own file under assets/nights/ and its own
// field (nightPhoto). It never replaces the listing photo (image) or the
// artist's photo, which saveConcertPhotoRemote manages.
async function saveNightPhotoRemote(concert, path, base64) {
  const config = getGithubConfig();
  if (!config) throw new Error("Connect GitHub in Settings first");
  await putBinaryFile(config, path, base64, `chore: photo of ${concert.id} (app)`);
  const ARCH = "data/archive.json";
  const saved = await mutate([ARCH], (f) => {
    const archive = f[ARCH];
    const row = archive.concerts.find((x) => x.id === concert.id);
    if (!row) throw new Error("Concert not found in the archive");
    row.nightPhoto = path;
    if (archive.meta) archive.meta.lastUpdated = new Date().toISOString();
  }, `chore: set photo of ${concert.id} (app)`);
  return saved[ARCH];
}

function inkFindNight(id) {
  const planned = plannedConcerts.find((c) => c.id === id);
  if (planned) return { kind: "planned", c: planned };
  const archived = archiveConcerts.find((c) => c.id === id) || archiveConcerts.find((c) => c.importedFromPlannedId === id);
  return archived ? { kind: "archive", c: archived } : null;
}

function inkContext() {
  return {
    today: dutchToday,
    archive: () => archiveConcerts,
    planned: () => plannedConcerts,
    setlist: (id) => setlists.get(id) || null,
    findNight: inkFindNight,
    listening: inkListening,
    origins: () => archiveViewData?.originsData?.artists || {},
    artistPhoto: (key) => artistImages.get(normalizeKey(key)) || bundledArtistPhoto(normalizeKey(key)) || null,
    imageFor,
    seenOf: actuallySeenArtistsOf,
    portrait: (name) => artistPortrait(name),
    displayArtist: (c) => displayPlannedArtist(c.artist, c),
    playable: makePlayable,
    catalogue: () => (inkCatalogue ||= loadJSON("data/neutral-concert-catalogue.json").catch(() => { inkCatalogue = null; return null; })),
    similarity: () => {
      if (!listeningData?.auth?.isSignedIn?.()) return Promise.resolve(null);
      if (!inkSimilarity || Date.now() - inkSimilarity.at > 5 * 60_000) {
        inkSimilarity = { at: Date.now(), p: Promise.resolve().then(() => listeningData.similarityEntries()).catch(() => null) };
      }
      return inkSimilarity.p;
    },
    // Setlist You Lived: the vault reading of songs around a night
    // (the deployed read RPC, through the app bridge). Answers null when signed out or
    // on any error: the page then shows the setlist without marks.
    // Story: chapter names the owner gave (data/story-chapters.json).
    storyNames: () => (inkStoryNames ||= loadJSON("data/story-chapters.json").then((d) => (d && typeof d.names === "object" && d.names) || {}).catch(() => { inkStoryNames = null; return {}; })),
    // Rankings of one period (all, YYYY, YYYY-MM, YYYY-MM-DD) from the vault,
    // owner only; null when listening is not ready or on any error.
    top: (kind, period, limit) => {
      if (inkListening().state !== "ready" || typeof listeningData?.top !== "function") return Promise.resolve(null);
      return Promise.resolve().then(() => listeningData.top(kind, period, limit)).catch(() => null);
    },
    tracksAround: (artists, date) => {
      if (inkListening().state !== "ready" || typeof listeningData?.tracksAround !== "function") return Promise.resolve(null);
      return Promise.resolve().then(() => listeningData.tracksAround(artists.slice(0, 8), date)).catch(() => null);
    },
    refreshSchedule: (planned) => refreshGoingSchedule(planned, null),
    mount: {
      warmup: (host, planned) => mountWarmup(host, planned),
      practical: (host, planned, swapHost) => {
        mountTicketSwap(swapHost, planned, imageFor(planned));
        mountPractical(host, planned, async (changes) => {
          const practical = await saveConcertPractical(planned, changes);
          planned.practical = practical;
          swapHost.replaceChildren();
          mountTicketSwap(swapHost, planned, imageFor(planned));
          return practical;
        });
      },
      // The classic sheet's tools, inside the Night page (the same functions,
      // so the same writes): who you saw, the listing photo, removing a night,
      // sharing a coming night.
      lineup: (host, status, c) => renderLineupPicker(host, status, c, artistsOf(c)),
      photoFix: (host, photoNode, c) => { setPhoto(photoNode, imageFor(c), c); mountPhotoFix(host, photoNode, c); },
      removal: (host, c, removed) => mountArchiveRemoval(host, c, {
        connected: () => !!getGithubConfig(),
        connect: openSettings,
        remove: () => enqueue(async () => {
          const path = "data/archive.json";
          const result = await mutate([path], (files) => { removeArchiveRecord(files[path], c.id); }, `chore: remove archive entry ${c.id} (app)`);
          return result[path];
        }),
        saved: (archive) => { refreshArchiveViews(archive); removed?.(); },
      }),
      share: (host, planned) => host.append(shareConcertImage({ ...planned, artist: displayPlannedArtist(planned.artist, planned) }, fullDate(planned.date), imageFor(planned))),
    },
    // The Year in Record (Wrapped) lives in the Years: a year's deck, or all years.
    wrapped: { available: () => ldeMode !== "off", open: (year) => inkOpenWrapped(year) },
    // What the classic sheet says about a night, for the Night page.
    nightFacts: (c) => {
      const planned = plannedConcerts.some((p) => p.id === c.id);
      const room = venueKey(c);
      return {
        seen: planned ? "" : timesSeenStatement(c),
        partOf: !planned && room && room !== venueKey({ venue: c.venue }) ? room : "",
        workDay: planned ? workDayBadge(c) : "",
        tribute: planned && isTributeBilling(c),
      };
    },
    playlist: async (result, c, reference) => {
      const names = setlistTrackNames(result.sets);
      const place = [c.venue, c.city].filter(Boolean).join(", ");
      const day = c.date ? fullDate(c.date) : "";
      const r = await createSetlistPlaylist(names, result.artist, fetch, {
        name: `${result.artist} – ${[place, day].filter(Boolean).join(" · ")}`.slice(0, 100),
        description: `${reference ? "Likely setlist" : "Setlist"} of ${result.artist}${place ? " at " + place : ""}${day ? ", " + day : ""}.`.slice(0, 300),
      });
      if (r.url) window.open(r.url, "_blank", "noopener");
      return `Playlist created with ${r.added} of ${names.length} songs.`;
    },
    // A memory on Today: the night's own setlists (every artist you saw) as
    // one private playlist.
    nightPlaylist: async (songs, c) => {
      const title = c.festivalName || displayPlannedArtist(c.artist, c);
      const place = [c.venue, c.city].filter(Boolean).join(", ");
      const day = c.date ? fullDate(c.date) : "";
      const r = await createSetlistPlaylist(songs, c.artist, fetch, {
        name: `${title} – ${[place, day].filter(Boolean).join(" · ")}`.slice(0, 100),
        description: `Setlist of ${title}${place ? " at " + place : ""}${day ? ", " + day : ""}.`.slice(0, 300),
      });
      if (r.url) window.open(r.url, "_blank", "noopener");
      return `Playlist created with ${r.added} of ${songs.length} songs.`;
    },
    write: {
      canWrite: () => !!getGithubConfig(),
      connect: () => openSettings(),
      // The owner's own setlist of a night (js/setlist-edit.js); the setlist
      // job never replaces it, and Restore brings the found one back.
      setlist: (c, artist, draft) => saveSetlistRemote(c, (store) => applySetlistEdit(store, c, artist, draft), `chore: edit setlist of ${c.id} (app)`),
      restoreSetlist: (c, artist) => saveSetlistRemote(c, (store) => restoreSetlist(store, c, artist), `chore: restore setlist of ${c.id} (app)`),
      attended: async (planned) => {
        const saved = await inkWrite(() => attendedConcertRemote(planned));
        refreshArchiveViews(saved);
        plannedConcerts = plannedConcerts.filter((c) => c.id !== planned.id);
        if (concertsShellReady()) renderConcertsShell(activeConcertView() || "going");
        return saved.concerts.find((c) => c.importedFromPlannedId === planned.id) || null;
      },
      // "Not going after all": the same steps as the classic sheet.
      unplan: async (planned) => {
        const recId = await inkWrite(() => unplanConcertRemote(planned));
        plannedConcerts = plannedConcerts.filter((x) => x.id !== planned.id);
        if (!deckQueue.some((d) => d.id === recId)) {
          deckQueue.push({
            ...planned, id: recId,
            match: { score: planned.planning?.originalScore ?? 50, label: "Strong match",
                     reason: `Known artist: ${planned.artist}`, matchedArtists: [planned.artist] },
          });
        }
        if (concertsShellReady()) renderConcertsShell(activeConcertView() || "going");
        inkTodayRefresh();
      },
      notAttended: async (planned) => {
        await inkWrite(() => notAttendedConcertRemote(planned));
        plannedConcerts = plannedConcerts.filter((c) => c.id !== planned.id);
        if (concertsShellReady()) renderConcertsShell(activeConcertView() || "going");
      },
      note: async (c, text) => {
        const saved = await inkWrite(() => saveConcertNoteRemote(c, text));
        refreshArchiveViews(saved);
        return { notes: text || null };
      },
      rating: async (c, rating) => {
        const saved = await inkWrite(() => saveConcertRatingRemote(c, rating));
        refreshArchiveViews(saved);
        return { rating };
      },
      chapterName: async (id, title) => {
        const name = String(title || "").replace(/\s+/g, " ").trim().slice(0, 80);
        await inkWrite(() => saveChapterNameRemote(id, name));
        const names = { ...(await inkContext().storyNames()) };
        if (name) names[id] = name; else delete names[id];
        inkStoryNames = Promise.resolve(names);
        inkTodayRefresh();   // the Story tab redraws with the new title
        return name;
      },
      nightPhoto: async (c, file, say) => {
        const { compressNightPhoto, blobToBase64, nightPhotoPath } = await import("./ink/night-photo.js");
        const { blob } = await compressNightPhoto(file);
        say?.(`Saving the photo (${Math.round(blob.size / 1024)} KB)…`);
        const path = nightPhotoPath(c.id);
        const base64 = await blobToBase64(blob);
        const saved = await inkWrite(() => saveNightPhotoRemote(c, path, base64));
        refreshArchiveViews(saved);
        return { row: { nightPhoto: path }, preview: URL.createObjectURL(blob) };
      },
    },
    // The page bar's "back to": the section and view the first page opened from.
    origin: () => inkShell?.origin() || "",
    redirect: (route) => inkRedirect(route),
  };
}

// The same Wrapped view as Classic's Self, played from a Year (Ink & Strata).
// Its index loads first; a deck opened before then would have no record.
async function inkOpenWrapped(year) {
  if (ldeMode === "off") return false;
  if (!selfWrappedRoot) mountSelfWrapped(document.createElement("div"));
  const api = await selfWrappedReady;
  if (!api) return false;
  for (let i = 0; i < 60 && ["idle", "loading"].includes(api.state.phase); i++) await new Promise((r) => setTimeout(r, 150));
  api.open(year === "all" ? "all" : Number(year));
  return true;
}

let inkModule = null;
let inkStoryNames = null;
function loadInk() {
  return (inkLoading ||= import("./ink/index.js?v=setlist-edit-20261221").then(async (mod) => {
    inkModule = mod;
    inkRouter = await mod.mountInk(inkContext(), { overlayOpened });
    return inkRouter;
  }).catch((err) => { inkLoading = null; throw err; }));
}

// Two collections are now views of the sections: the lived atlas is
// Story › Places, personal discovery is Self › Discover. Their old addresses
// (and any door to them) still lead there. True when the route was one.
function inkRedirect(route) {
  if (!inkShell || !route) return false;
  const atlas = route.kind === "atlas";
  if (!atlas && !(route.kind === "discover" && route.id === "me")) return false;
  // Pages close with Back steps of their own (history.back, which settles
  // later): a new step is recorded only when no page was open.
  const record = !(inkRouter?.depth() > 0);
  inkRouter?.closeAll();
  if (!atlas) inkShell.setSelfSegment("discover");
  setActiveTab(atlas ? "places" : "identity", { record });
  return true;
}

// Open an entity page. A sheet on top closes first, and its Back step is
// released before the page takes its own (back-nav keeps one per overlay).
function openInk(route) {
  if (!inkPreview || !route) return;
  if (inkRedirect(route)) return;
  const root = document.getElementById("settings-modal-root");
  const go = () => loadInk().then((router) => router.open(route)).catch((err) => {
    console.error(err);
    showFatalError("Ink & Strata could not load.");
  });
  if (!root.childElementCount) { go(); return; }
  const close = root.querySelector(".sheet-close, #set-close, [data-dismiss]");
  if (close) close.click();
  if (root.childElementCount) root.innerHTML = "";
  let done = false;
  const once = () => { if (done) return; done = true; window.removeEventListener("popstate", once); setTimeout(go, 0); };
  window.addEventListener("popstate", once);
  setTimeout(once, 700);
}

const inkArtistRoute = (name) => ({ kind: "artist", id: normalizeKey(name) });

// The door from today's sheets and summaries to an entity page.
function inkDoor(label, route) {
  const b = el(`<button type="button" class="plain-act ink-door-classic">${esc(label)} →</button>`);
  b.addEventListener("click", (e) => { e.stopPropagation(); openInk(route); });
  return b;
}

// The Ink & Strata shell's bridge to the app (js/ink/shell.js).
function inkShellApp() {
  const liveBar = () => document.querySelector("#panel-concerts > .switch");
  return {
    setActiveTab,
    renderMirror: (panel) => renderMirror(panel),
    stopMirrorPolling: () => stopMirrorPolling(),
    renderToday: (host) => renderInkToday(host),
    renderStory: (host) => renderInkStory(host),
    renderPlaces: (host) => renderInkPlaces(host),
    // Live keeps its own switch (it records the view for Back); the shell's
    // segment bar reads it and presses it.
    liveSegments: () => [...(liveBar()?.querySelectorAll("button[data-v]") || [])].map((b) => ({
      id: b.dataset.v,
      label: [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim(),
      badge: Number(b.querySelector(".switch-new")?.textContent) || 0,
      aria: b.getAttribute("aria-label") || "",
    })),
    liveView: () => activeConcertView() || "stage",
    showLive: (id) => liveBar()?.querySelector(`button[data-v="${CSS.escape(id)}"]`)?.click(),
    selfAvailable: () => inkSelfAvailable(),
    showSelf: (id) => showInkSelf(id),
  };
}

// Today (Master Spec §4.1): drawn from the same data as every other view.
let inkTodayTimer = null;
function inkTodayRefresh() {
  if (!inkShell) return;
  clearTimeout(inkTodayTimer);
  inkTodayTimer = setTimeout(() => inkShell?.refreshToday(), 250);
}
function renderInkToday(host) {
  import("./ink/today.js?v=setlist-edit-20261221").then(({ renderToday }) => renderToday(host, {
    ...inkContext(),
    ready: () => ({ planned: concertsShellReady(), archive: archiveConcerts.length > 0 }),
    openRoute: (route) => openInk(route),
    openLive: (view) => { setActiveTab("concerts", { record: true }); if (view && concertsShellReady()) renderConcertsShell(view); },
    openSheet: (c) => openNight(c),
    deciding: () => deckQueue.length,
    loadInk: () => loadInk(),
  })).catch((err) => {
    console.error(err);
    host.textContent = "Today could not load.";
  });
}

// Story › Time: the Landscape, Chapters, the Time Machine and the years.
function renderInkStory(host) {
  Promise.all([import("./ink/story-page.js?v=ink-live-20261216"), inkContext().storyNames()]).then(([{ renderStory }, names]) => renderStory(host, {
    ...inkContext(),
    names,
    ready: () => ({ archive: archiveConcerts.length > 0 }),
    openRoute: (route) => openInk(route),
  })).catch((err) => {
    console.error(err);
    host.textContent = "Story could not load.";
  });
}

// Story › Places: the lived atlas and the Realm, one place with two layers.
// The Realm is the same panel Classic draws (renderRealmPanel), moved here.
function renderInkPlaces(host) {
  Promise.all([loadInk(), inkContext().storyNames()]).then(([, names]) => import("./ink/places.js").then(({ renderPlaces }) => renderPlaces(host, {
    ...inkContext(),
    names,
    realm: document.getElementById("panel-realm"),
    ready: () => ({ archive: archiveConcerts.length > 0 }),
    openRoute: (route) => openInk(route),
  }))).catch((err) => {
    console.error(err);
    host.textContent = "Places could not load.";
  });
}

// Live › Discover: concerts to discover. Unfinished business (artists you
// play a lot and have never seen live) and the coming nights of the artists
// close to what you play and the ones you have seen.
function renderInkLiveDiscover(body) {
  body.appendChild(el(`<p class="ink-note-classic footnote" role="status">Reading your concerts…</p>`));
  loadInk().then(() => import("./ink/discover.js")).then(({ renderConcertDiscover }) => {
    if (body.isConnected) renderConcertDiscover(body, { ...inkContext(), openRoute: (route) => openInk(route) });
  }).catch((err) => { console.error(err); body.textContent = "Discover could not load."; });
}

// ==========================================================================
// SETTINGS
// ==========================================================================

function openSettings() {
  const existing = getGithubConfig() || { owner: "", repo: "", token: "" };
  const connected = !!(existing.owner && existing.repo && existing.token);
  const root = document.getElementById("settings-modal-root");
  root.innerHTML = "";

  const veil = el(`
    <div class="veil">
      <div class="panel">
        <p class="whisper">Settings</p>
        <p class="lede">Where this diary lives.</p>
        ${storageIsPersistent() ? "" : `<p class="status bad">This browser isn't keeping local storage — private windows clear it on close, which is why the token keeps disappearing.</p>`}
        <div class="settings-section">
          <p class="whisper">GitHub</p>
          <div class="settings-summary" ${connected ? "" : "hidden"}>
            <p class="settings-connected"><span class="settings-ok" aria-hidden="true"></span>Connected to <b>${esc(existing.owner)}/${esc(existing.repo)}</b></p>
            <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
              <button type="button" class="plain-act" id="set-change">Change</button>
              <button type="button" class="plain-act" id="set-link">Copy setup link</button>
            </div>
          </div>
          <div class="settings-form" ${connected ? "hidden" : ""}>
            <p class="footnote">
              A fine-grained token from github.com/settings/tokens?type=beta, scoped to
              this repository only, with Contents: read and write. It is kept in this
              browser and nowhere else.
            </p>
            <div class="field"><label for="in-owner">Owner</label><input id="in-owner" type="text" placeholder="mr-tanq" value="${esc(existing.owner)}" /></div>
            <div class="field"><label for="in-repo">Repository</label><input id="in-repo" type="text" placeholder="concerts" value="${esc(existing.repo)}" /></div>
            <div class="field"><label for="in-token">Token</label><input id="in-token" type="password" placeholder="github_pat_…" value="${esc(existing.token)}" /></div>
            <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
              <button type="button" class="plain-act is-primary" id="set-save">Connect</button>
            </div>
          </div>
          <p class="status" id="set-status"></p>
        </div>
        <div class="settings-section">
          <p class="whisper">Private Ticket Watch</p>
          <p class="footnote">Connect a separate private repository for your watch settings and alerts. Use a token scoped to that repository with Contents read and write.</p>
          <div class="field"><label for="watch-repo">Private repository</label><input id="watch-repo" placeholder="owner/private-watch" autocomplete="off" /></div>
          <div class="field"><label for="watch-token">Watch token</label><input id="watch-token" type="password" autocomplete="off" /></div>
          <div class="act-row">
            <button type="button" class="plain-act" id="watch-connect">Connect Watch storage</button>
            <button type="button" class="plain-act" id="watch-disconnect">Disconnect Watch storage</button>
          </div>
          <p class="status" id="watch-storage-status" role="status"></p>
        </div>
        <div class="settings-section">
          <p class="whisper">Spotify</p>
          <div id="spotify-settings-box"></div>
          <p class="status" id="spotify-settings-status" role="status"></p>
        </div>
        ${ldeMode !== "off" ? `<div class="settings-section">
          <p class="whisper">Listening Vault</p>
          <div id="vault-settings-box"></div>
        </div>` : ""}
        <fieldset class="settings-section settings-appearance">
          <legend class="whisper">Appearance</legend>
          <label class="settings-toggle"><input type="radio" name="set-appearance" value="classic" ${inkPreview ? "" : "checked"}> <span><b>Classic Mirror</b><br><span class="footnote">Mirror, Realm, Live, Self and Archive, as they have always been.</span></span></label>
          <label class="settings-toggle"><input type="radio" name="set-appearance" value="ink" ${inkPreview ? "checked" : ""}> <span><b>Ink &amp; Strata</b><br><span class="footnote">Today, Live, Mirror, Self and Story in engraved ink.</span></span></label>
          <p class="footnote">Both show the same data: your settings, sign-ins, listening history and concert decisions stay as they are. Switch back at any time.</p>
          ${inkPreview ? `<p class="whisper" id="set-start-label">Open the app on</p>
          <div class="settings-start" role="radiogroup" aria-labelledby="set-start-label">
            <label class="settings-toggle"><input type="radio" name="set-start" value="today"> Today</label>
            <label class="settings-toggle"><input type="radio" name="set-start" value="deciding"> Deciding</label>
          </div>` : ""}
        </fieldset>
        <div class="settings-relay">
          <p class="whisper">Android companion</p>
          <p class="footnote">
            The relay READ secret (starts with <code>lmr_</code>) lets Mirror show what
            your phone plays and switch ambient recognition. Kept in this browser only.
          </p>
          <div id="relay-box"></div>
          <p class="status" id="relay-status"></p>
          <a class="plain-act settings-apk" href="https://github.com/mr-tanq/concerts/releases/download/companion-latest/listening-mirror-companion.apk" target="_blank" rel="noopener">Download the Companion app ↗</a>
        </div>
        <div class="act-row settings-done" style="padding-left:0;padding-right:0">
          <button type="button" class="plain-act is-secondary" id="set-close">Done</button>
        </div>
      </div>
    </div>
  `);
  root.appendChild(veil);

  const status = veil.querySelector("#set-status");
  const watchRepo = veil.querySelector("#watch-repo");
  const watchToken = veil.querySelector("#watch-token");
  const watchStatus = veil.querySelector("#watch-storage-status");
  const watchConnection = readWatchConnection();
  watchRepo.value = watchConnection?.repository ?? "";
  if (watchConnection) watchStatus.textContent = "Private Watch storage is connected.";
  veil.querySelector("#watch-connect").addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    watchStatus.textContent = "Verifying private repository…";
    try {
      await saveWatchConnection({ repository: watchRepo.value.trim(), token: watchToken.value.trim() });
      watchToken.value = "";
      watchStatus.textContent = "Private Watch storage connected.";
    } catch (error) {
      watchStatus.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  veil.querySelector("#watch-disconnect").addEventListener("click", () => {
    clearWatchConnection();
    watchRepo.value = watchToken.value = "";
    watchStatus.textContent = "Private Watch storage disconnected.";
  });
  mountSpotifySettings(veil.querySelector("#spotify-settings-box"), veil.querySelector("#spotify-settings-status"));
  mountRelaySettings(veil.querySelector("#relay-box"), veil.querySelector("#relay-status"));
  const vaultBox = veil.querySelector("#vault-settings-box");
  if (vaultBox) {
    import("./listening-data/app-bridge.js").then(async ({ mountVaultSettings }) => {
      await startListeningData();
      if (listeningData && vaultBox.isConnected) await mountVaultSettings(vaultBox, { el, esc, data: listeningData, loadComparisonSnapshot });
    }).catch(() => { if (vaultBox.isConnected) vaultBox.textContent = "The Listening Vault preview could not load."; });
  }
  for (const r of veil.querySelectorAll('input[name="set-appearance"]')) r.addEventListener("change", (e) => {
    if (!e.target.checked) return;
    inkPreview = writeAppearance(e.target.value) === "ink";
    if (!inkPreview) inkRouter?.closeAll();
    // The shell is set up once, at start: reload to switch experiences.
    if (inkPreview !== inkShellOn) { location.reload(); return; }
    if (archiveViewData && archiveConcerts.length) refreshArchiveViews({ concerts: archiveConcerts });
  });
  if (inkShell) {
    const startOn = inkShell.startOn();
    for (const r of veil.querySelectorAll('input[name="set-start"]')) {
      r.checked = r.value === startOn;
      r.addEventListener("change", (e) => { if (e.target.checked) inkShell.setStartOn(e.target.value); });
    }
  }
  veil.querySelector("#set-close").addEventListener("click", () => { root.innerHTML = ""; });
  veil.addEventListener("click", (e) => { if (e.target === veil) root.innerHTML = ""; });
  const summary = veil.querySelector(".settings-summary");
  const form = veil.querySelector(".settings-form");
  veil.querySelector("#set-change").addEventListener("click", () => {
    summary.hidden = true; form.hidden = false;
    veil.querySelector("#in-token").focus();
  });
  veil.querySelector("#set-link").addEventListener("click", async (ev) => {
    const cfg = getGithubConfig();
    if (!cfg) return;
    const url = githubSetupUrl(cfg);
    try { await navigator.clipboard.writeText(url); ev.target.textContent = "Copied — bookmark it"; }
    catch { prompt("Copy this link:", url); }
  });

  veil.querySelector("#set-save").addEventListener("click", async (e) => {
    const owner = veil.querySelector("#in-owner").value.trim();
    const repo = veil.querySelector("#in-repo").value.trim();
    const token = veil.querySelector("#in-token").value.trim();
    if (!owner || !repo || !token) {
      status.textContent = "All three are needed.";
      status.className = "status bad";
      return;
    }
    e.target.disabled = true; e.target.textContent = "Checking";
    status.textContent = ""; status.className = "status";
    try {
      await testConnection({ owner, repo, token });
      saveGithubConfig({ owner, repo, token });
      markConnected();
      summary.querySelector("b").textContent = `${owner}/${repo}`;
      summary.hidden = false; form.hidden = true;
      status.textContent = "Connected. Copy the setup link to restore this instantly later.";
    } catch (err) {
      status.textContent = err.message;
      status.className = "status bad";
    } finally {
      e.target.disabled = false; e.target.textContent = "Connect";
    }
  });
}

// Spotify account authorization is separate from the Android relay.
function mountSpotifySettings(box, status) {
  const draw = () => {
    status.textContent = "";
    status.className = "status";
    const config = getSpotifyConfig();
    const connected = !!config?.clientId && isSpotifyConnected();
    box.innerHTML = `
      <p class="settings-connected">${connected ? '<span class="settings-ok" aria-hidden="true"></span>Connected' : 'Not connected'}</p>
      ${config?.clientId ? '' : `
        <p class="footnote">Use the Client ID from your <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener noreferrer">Spotify developer dashboard</a>. Register this exact Redirect URI:</p>
        <p class="footnote" id="spotify-settings-redirect" style="font-family:var(--mono);word-break:break-all"></p>
        <div class="field"><label for="spotify-settings-client">Client ID</label><input id="spotify-settings-client" type="text" autocomplete="off" /></div>`}
      <div class="act-row" style="padding-left:0;padding-right:0;gap:28px">
        <button type="button" class="plain-act is-primary" id="spotify-settings-connect">${connected ? 'Reconnect' : 'Connect Spotify'}</button>
        ${connected ? '<button type="button" class="plain-act" id="spotify-settings-disconnect">Disconnect</button>' : ''}
      </div>
      <p class="footnote">Spotify account access is independent of the Android companion.</p>`;
    const redirect = box.querySelector("#spotify-settings-redirect");
    if (redirect) redirect.textContent = location.origin + location.pathname;
    const connect = box.querySelector("#spotify-settings-connect");
    const disconnect = box.querySelector("#spotify-settings-disconnect");
    connect.addEventListener("click", async () => {
      status.textContent = ""; status.className = "status";
      const clientId = config?.clientId || box.querySelector("#spotify-settings-client")?.value.trim();
      if (!clientId) {
        status.textContent = "Paste the Client ID first.";
        status.className = "status bad";
        return;
      }
      connect.disabled = true;
      if (disconnect) disconnect.disabled = true;
      try {
        if (!config?.clientId) saveSpotifyConfig({ clientId });
        // Keep the existing tokens until a new authorization succeeds.
        await beginSpotifyLogin();
      } catch (error) {
        status.textContent = error?.message || "Couldn't start Spotify login.";
        status.className = "status bad";
        connect.disabled = false;
        if (disconnect) disconnect.disabled = false;
      }
    });
    disconnect?.addEventListener("click", () => {
      try {
        disconnectSpotify();
        refreshMirrorIfOpen();
        draw();
        status.textContent = "Spotify disconnected. Android companion unchanged.";
      } catch (error) {
        status.textContent = error?.message || "Couldn't disconnect Spotify.";
        status.className = "status bad";
      }
    });
  };
  draw();
}

// The relay read secret used to be enterable only on the hidden
// mirror-android-debug.html page; Settings is where people look for it.
function mountRelaySettings(box, status) {
  const draw = () => {
    status.textContent = ""; status.className = "status";
    const explainer = box.closest(".settings-relay")?.querySelector(".footnote");
    if (explainer) explainer.hidden = !!getReadSecret();
    if (getReadSecret()) {
      box.innerHTML = `<p class="settings-connected"><span class="settings-ok" aria-hidden="true"></span>Connected</p>
      <div class="act-row" style="padding-left:0;padding-right:0">
        <button type="button" class="plain-act" id="relay-clear">Disconnect</button>
      </div>`;
      box.querySelector("#relay-clear").addEventListener("click", () => {
        try { clearReadSecret(); } catch {}
        draw();
        refreshMirrorIfOpen();
      });
      return;
    }
    box.innerHTML = `<div class="field"><label for="in-relay">Relay read secret</label>
        <input id="in-relay" type="password" placeholder="lmr_…" autocomplete="off" /></div>
      <div class="act-row" style="padding-left:0;padding-right:0">
        <button type="button" class="plain-act is-primary" id="relay-save">Save</button>
      </div>`;
    const save = box.querySelector("#relay-save");
    save.addEventListener("click", async () => {
      const value = box.querySelector("#in-relay").value.trim();
      if (!value) { status.textContent = "Paste the secret first."; status.className = "status bad"; return; }
      save.disabled = true; save.textContent = "Checking";
      try {
        await fetchRelayState(value); // throws if the relay rejects it
        saveReadSecret(value);
        draw();
        status.textContent = "Connected. Mirror will use your phone now.";
        refreshMirrorIfOpen();
      } catch (err) {
        status.textContent = err?.code === "invalid-secret" ? "The relay didn't accept that secret." : (err?.message || "Couldn't reach the relay.");
        status.className = "status bad";
        save.disabled = false; save.textContent = "Save";
      }
    });
  };
  draw();
}

function refreshMirrorIfOpen() {
  const panel = document.getElementById("panel-mirror");
  if (panel?.classList.contains("active")) renderMirror(panel);
}

function markConnected() {
  document.getElementById("settings-dot")?.classList.toggle("live", !!getGithubConfig());
}

// Setup credentials live in the fragment and are removed after opening.
// Existing query-based bookmarks are still accepted and cleaned up.
function githubSetupUrl({ owner, repo, token }) {
  const url = new URL(location.pathname, location.origin);
  url.hash = new URLSearchParams({ gh: `${owner}/${repo}/${token}` }).toString();
  return url.href;
}

function adoptConfigFromUrl() {
  const params = new URLSearchParams(location.search);
  const fragment = new URLSearchParams(location.hash.slice(1));
  const hasFragmentConfig = fragment.has("gh");
  if (!hasFragmentConfig && !params.has("gh")) return;
  const gh = hasFragmentConfig ? fragment.get("gh") : params.get("gh");
  const [owner, repo, ...rest] = String(gh || "").split("/");
  const token = rest.join("/");

  // Clean the address before saving: storage can be blocked or full.
  params.delete("gh");
  const qs = params.toString();
  let hash = location.hash;
  if (hasFragmentConfig) {
    fragment.delete("gh");
    hash = fragment.toString() ? `#${fragment}` : "";
  }
  history.replaceState(null, "", location.pathname + (qs ? `?${qs}` : "") + hash);
  if (owner && repo && token) {
    try { saveGithubConfig({ owner, repo, token }); }
    catch {
      showFatalError("Couldn't save your GitHub connection in this browser. Open settings to reconnect.");
    }
  }
}

function storageIsPersistent() {
  try {
    localStorage.setItem("__lm_probe", "1");
    localStorage.removeItem("__lm_probe");
    return true;
  } catch { return false; }
}

// ==========================================================================
// BOOT
// ==========================================================================

// The masthead names where you are; panels no longer repeat it.
const TAB_TITLES = { mirror: "Mirror", realm: "Realm", concerts: "Live", identity: "Self", archive: "Archive", today: "Today", story: "Story", places: "Story" };

function setActiveTab(name, { record = false } = {}) {
  // Ink & Strata: the Realm lives in Story › Places, with the lived atlas.
  if (inkShell && name === "realm") name = "places";
  const tabs = inkShell ? ["today", "story", "places", ...TABS] : TABS;
  const current = tabs.find((t) => document.getElementById(`panel-${t}`)?.classList.contains("active"));
  if (record && current && current !== name) pageChanged({ tab: name });
  const title = document.querySelector(".masthead-name");
  if (title) title.textContent = TAB_TITLES[name] || "Listening Mirror";
  tabs.forEach((t) => {
    document.getElementById(`panel-${t}`)?.classList.toggle("active", t === name);
    const nav = document.getElementById(`nav-${t}`);
    if (!nav) return;
    nav.classList.toggle("active", t === name);
    if (t === name) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  });
  if (name === "archive") renderArchiveSpineIfVisible();
  inkShell?.tabChanged(name);
  window.scrollTo({ top: 0, behavior: "instant" });

  // Polling only runs while the tab is actually on screen — leaving it
  // stops the interval outright rather than relying solely on the
  // visibility API, which only covers the whole page being backgrounded,
  // not switching to a different in-app tab.
  // In Ink & Strata the shell stops the Mirror's polling when you leave it
  // (tabChanged, above) and hands the reading back to the mini-player.
  if (name === "mirror") renderMirror(document.getElementById("panel-mirror"));
  else if (!inkShell) stopMirrorPolling();
  syncScheduleClock();
  if (name === "concerts") {
    const host = document.querySelector("#panel-concerts .schedule-host");
    const next = plannedConcerts.find(c => c.id === host?.dataset.concertId);
    if (host && next) refreshGoingSchedule(next, host);
  }
}

// A short, code-free message about the vault sign-in link (never the server's text).
function showVaultNotice(text, kind = "done", ms = 12_000) {
  let node = document.getElementById("vault-notice");
  if (!node) {
    node = el(`<div class="saving" id="vault-notice" role="status" aria-live="polite"></div>`);
    node.addEventListener("click", () => node.remove());
    document.body.appendChild(node);
  }
  node.className = `saving is-${kind}`;
  node.textContent = text;
  clearTimeout(node._timer);
  if (ms) node._timer = setTimeout(() => node.remove(), ms);
}

async function handleVaultCallback() {
  const cb = vaultCallback;
  if (!cb) return;
  if (cb.error) { showVaultNotice(CALLBACK_TEXT[cb.error] || CALLBACK_TEXT.link_error, "bad", 0); return; }
  if (!cb.own) {
    if (!cb.parked) { showVaultNotice(CALLBACK_TEXT.not_parked, "bad", 0); return; }
    // The link opened in a new tab: the tab that asked for it finishes the
    // sign-in. Say so, and tell the person when it has (or hasn't).
    showVaultNotice(CALLBACK_TEXT.parked, "busy", 0);
    // "Signed in" only when that tab reports success, not when it merely
    // picks the code up.
    const until = Date.now() + HANDOFF_TTL_MS;
    const check = () => {
      const st = landingStatus(cb.id, until);
      if (st.state === "waiting") return false;
      if (st.state === "finishing") { showVaultNotice(CALLBACK_TEXT.finishing, "busy", 0); return false; }
      if (st.state === "ok") showVaultNotice(CALLBACK_TEXT.taken, "done", 0);
      else if (st.state === "failed") showVaultNotice(CALLBACK_TEXT[st.code] || CALLBACK_TEXT.failed, "bad", 0);
      else showVaultNotice(CALLBACK_TEXT.expired, "bad", 0);
      return true;
    };
    const timer = setInterval(() => { if (check()) { clearInterval(timer); window.removeEventListener("storage", onStorage); } }, 1000);
    const onStorage = () => { if (check()) { clearInterval(timer); window.removeEventListener("storage", onStorage); } };
    window.addEventListener("storage", onStorage);
    return;
  }
  // This tab asked for the link: exchange the code here.
  if (ldeMode === "off") { showVaultNotice(CALLBACK_TEXT.no_request, "bad", 0); return; }
  try {
    const { completeVaultSignIn } = await import("./listening-data/app-bridge.js");
    await completeVaultSignIn(cb.code);
    showVaultNotice("Signed in to the Listening Vault.");
    await startListeningData();
    // Before the public files land, the early reader is the one to refresh.
    await (listeningData || await beginVaultRead()?.catch(() => null))?.refreshNow();
  } catch (err) {
    showVaultNotice(CALLBACK_TEXT[err?.code] || CALLBACK_TEXT.link_error, "bad", 0);
  }
}

async function init() {
  TABS.forEach((t) => {
    document.getElementById(`nav-${t}`).addEventListener("click", () => setActiveTab(t, { record: true }));
  });
  document.getElementById("btn-settings").addEventListener("click", () => openSettings());
  document.addEventListener("lm:open-settings", () => {
    openSettings();
    // Land on the Android companion field, which is why we're here.
    queueMicrotask(() => {
      document.querySelector(".settings-relay")?.scrollIntoView({ block: "center" });
      document.querySelector("#in-relay")?.focus({ preventScroll: true });
    });
  });
  adoptConfigFromUrl();
  markConnected();
  beginVaultRead();
  void handleVaultCallback();
  // artistPhoto: Mirror's last-resort artwork when a song has no cover.
  initMirror({
    el, esc,
    artistPhoto: (name) => artistImages.get(normalizeKey(name)) || null,
    // The next night out, for Mirror's idle screen: booked first, else the
    // next show you're interested in.
    nextNight: () => {
      const c = ticketedUpcoming()[0] || interestedUpcoming()[0];
      if (!c) return null;
      const title = displayPlannedArtist(c.artist, c);
      return {
        title,
        when: `${weekdayShort(c.date)} ${dayMonth(c.date)}`,
        place: placeLine(c, title),
        countdown: countdownWord(c.date),
        image: imageFor(c),
        open: () => openNight(c),
      };
    },
  });
  // Spotify's login redirect lands back on whichever tab happens to be
  // active by default; if that round-trip is in progress, land on Mirror
  // so the person sees the result immediately instead of Concerts.
  const loginParams = new URLSearchParams(location.search);
  const spotifyReturn = loginParams.has("code") || (loginParams.has("error") && loginParams.get("state") === "mirror");
  let firstTab = spotifyReturn ? "mirror" : "concerts";
  // Start the Live reads while the Ink shell's module and stylesheet load.
  // Keep the original all-settled gate: render only after the selected
  // shell exists and the same required data and optional artwork settle.
  const liveData = Promise.allSettled([
    loadRequiredJSON("data/recommendations.json", "concerts"),
    loadRequiredJSON("data/planned.json", "concerts"),
    loadRequiredJSON("data/recommendation-history.json", "dismissedIds"),
    loadJSON("data/podiuminfo-cache.json").catch(() => ({ entries: {} })),
    loadJSON("data/artist-images.json").catch(() => ({ artists: {} })),
    loadJSON("data/festival-images.json").catch(() => ({ editions: {} })),
  ]);
  if (inkShellOn) {
    // The shell first: its Today panel and navigation must exist before the
    // first tab is chosen. If it cannot load, the classic layout carries on.
    try {
      const shellMod = await import("./ink/shell.js?v=ink-live-20261216");
      inkShell = await shellMod.mountShell(inkShellApp());
      if (!spotifyReturn) firstTab = shellMod.firstShellTab(shellMod.readStartOn());
    } catch (err) {
      console.error(err);
      document.documentElement.classList.remove("ink-shell");
      inkShell = null;
    }
  }
  setActiveTab(firstTab);
  // Phone Back: overlays close first, then earlier tabs / Live views.
  watchSheetRoot(document.getElementById("settings-modal-root"));
  initSheetGestures();
  startPage({ tab: firstTab }, (page) => {
    setActiveTab(page.tab);
    const shown = document.querySelector("#panel-concerts .switch .on")?.dataset.v;
    if (page.tab === "concerts" && concertsShellReady() && shown !== (page.view || "stage")) {
      renderConcertsShell(page.view || "stage");
    }
  });

  // A skeleton holds Live's shape while its data arrives.
  const livePanel = document.getElementById("panel-concerts");
  if (livePanel && !livePanel.childElementCount) {
    livePanel.appendChild(el(`<div class="live-skeleton" aria-busy="true" aria-label="Loading">
      <div class="sk sk-tabs"></div><div class="sk sk-line"></div><div class="sk sk-card"></div>
      <div class="sk-row"><div class="sk sk-pill"></div><div class="sk sk-pill"></div><div class="sk sk-pill"></div></div>
    </div>`));
  }

  // Two phases, so the first screen doesn't wait for everything:
  //   1. what Live needs (its lists + the photos it shows) — render Live;
  //   2. then, without competing for bandwidth, Archive / Self / Realm data.
  // Other tabs show a quiet placeholder until phase 2 lands.
  for (const tab of ["archive", "identity", "realm"]) {
    const panel = document.getElementById(`panel-${tab}`);
    if (panel && !panel.childElementCount) panel.appendChild(el(`<div class="panel-loading" role="status" aria-label="Loading"><span></span></div>`));
  }

  let concertsReady = false;
  let historyData = null;
  try {
    const [recsResult, plannedResult, historyResult, cacheResult, imagesResult, festivalImagesResult] =
      await liveData;

    const concertCache = cacheResult.value || { entries: {} };
    const artistImageData = imagesResult.value || { artists: {} };

    festivalImages = new Map(Object.entries(festivalImagesResult.value?.editions || {}).filter(([,v])=>v?.image).map(([url,v])=>[url,v.image]));

    artistImages = new Map(
      Object.entries(artistImageData.artists || {})
        .filter(([key, v]) => usableConcertImageForArtists(v?.image,[key]))
        .map(([key, v]) => [key, v.image])
    );

    concertImageBySourceId = new Map();
    concertImageByVenueDate = new Map();
    concertImageByArtist = new Map();
    for (const [id, v] of Object.entries(concertCache.entries || {})) {
      if (!v || !usableConcertImageForArtists(v.image,v.lineup)) continue;
      concertImageBySourceId.set(String(id), v.image);
      if (v.venue && v.date) concertImageByVenueDate.set(`${normalizeKey(v.venue)}|${v.date}`, v.image);
      // A valid photo may belong to a support act, not the headliner.
      // Index it only for the artist it actually identifies.
      for (const artist of (v.lineup || [])) {
        if (!usableConcertImageForArtists(v.image,[artist])) continue;
        const k = normalizeKey(artist);
        if (!concertImageByArtist.has(k)) concertImageByArtist.set(k, v.image);
      }
    }

    const concertResults = [recsResult, plannedResult, historyResult];
    if (concertResults.every((result) => result.status === "fulfilled")) {
      try {
        historyData = historyResult.value;
        renderConcerts(recsResult.value, plannedResult.value, historyData);
        concertsReady = true;
      } catch (err) { console.error(err); }
    } else {
      for (const result of concertResults) {
        if (result.status === "rejected") console.error(result.reason);
      }
    }
    if (!concertsReady) showTabLoadError(["concerts"], "Live");
  } catch (err) {
    console.error(err);
    showTabLoadError(["concerts"], "Live");
  }

  document.addEventListener("visibilitychange", () => {
    syncScheduleClock();
    if (!document.hidden) {listeningData?.maybeRefresh();refreshPrivateDiscovery();}
    if (!document.hidden && concertsReady) askWorkArrangements();
    if(!document.hidden&&concertsReady&&hasPendingPlannedPhoto()){
      watchForNewArtistPhotos();
      void refreshArtistImages();
    }
    if (!document.hidden) {
      const host = document.querySelector("#panel-concerts.active .schedule-host");
      const next = plannedConcerts.find(c => c.id === host?.dataset.concertId);
      if (host && next) refreshGoingSchedule(next, host);
    }
  });

  // Phase 2. The owner UI uses the vault, not the two legacy diagnostics
  // files. Explicit off/shadow modes retain their original snapshot reads.
  try {
    const [archiveResult, setlistsResult, identityResult, originsResult, timeseriesResult] =
      await Promise.allSettled([
        loadRequiredJSON("data/archive.json", "concerts"),
        loadJSON("data/setlists.json").catch(() => ({ setlists: {} })),
        ldeMode === "lde" ? null : loadJSON("data/identity.json").catch(() => ({ meta: {} })),
        loadJSON("data/artist-origins.json").catch(() => ({ artists: {} })),
        ldeMode === "lde" ? null : loadJSON("data/listening-timeseries.json").catch(() => ({ meta: { weekStarts: [] }, artists: {} })),
      ]);

    setlists = new Map(Object.entries((setlistsResult.value || { setlists: {} }).setlists || {}));
    archiveViewData = {
      identityData: identityResult.value || { meta: {} },
      originsData: originsResult.value || { artists: {} },
      timeseriesData: timeseriesResult.value || { meta: { weekStarts: [] }, artists: {} },
    };

    let archiveReady = false;
    if (archiveResult.status === "fulfilled") {
      try {
        refreshArchiveViews(archiveResult.value);
        archiveReady = true;
      } catch (err) { console.error(err); }
    } else { console.error(archiveResult.reason); }
    if (!archiveReady) showTabLoadError(["archive", "identity", "realm"], "your concert archive");

    // The empty-deck view suggests support acts using your listening counts,
    // which only arrive now: redraw it if it's what's on screen.
    const view = document.querySelector("#panel-concerts .switch .on")?.dataset.v;
    if (concertsReady && view === "stage" && !deckQueue.length
        && !document.getElementById("settings-modal-root").childElementCount) {
      renderConcertsShell("stage");
    }

    if (concertsReady && archiveReady && getGithubConfig()) {
      askAboutPast(pastPlannedConcerts(historyData));
    }
    if (archiveReady) void startListeningData();
    if (archiveReady && inkDeepLink && inkPreview) openInk(inkDeepLink);
  } catch (err) {
    console.error(err);
    showTabLoadError(["archive", "identity", "realm"], "your concert archive");
  }
}

init();
