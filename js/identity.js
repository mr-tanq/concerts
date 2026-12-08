// identity.js
//
// "Who you are, according to what you play." Built entirely from a single
// static data/identity.json, refreshed twice daily by a GitHub Action.
// The job status is checked separately. An identity
// built from habits is honestly a slower-moving thing than a single
// instant of playback, so a periodic snapshot is the right cadence, not a
// compromise.
//
// The one exception is tapping into an artist: that opens what you've
// actually played by them, and tapping a track there reuses the SAME
// Spotify connection Mirror already set up — no separate login, no new
// secret, just the existing session doing a search-and-play.

import { getValidAccessToken, isSpotifyConnected } from "./spotify-auth.js";
import { actuallySeenArtistsOf } from "./archive-stats.js";
import { setArtistPhoto } from "./artist-photo.js";

let renderDeps = null; // { el, esc } injected from app.js
let artistPhotos = new Map(); // reuses the same artist-images.json the rest of the app already loads
let archiveConcerts = []; // reused so the artist portrait can say "you've seen them live N times"
let mode = "overall"; // artists list: "overall" | "month"

export function initIdentity(deps, photos, concerts) {
  renderDeps = deps;
  artistPhotos = photos || new Map();
  archiveConcerts = concerts || [];
}

let currentData = null;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function timeAgo(iso) {
  const then = new Date(iso).getTime();
  const diffMs = Date.now() - then;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "Now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const d = new Date(iso);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

function withCommas(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function photoFor(artistName) {
  return artistKeys(artistName).map((key) => artistPhotos.get(key)).find(Boolean) || null;
}

function normalizeArtistKey(name) {
  return (name || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
}

// Last.fm and the Archive don't always agree on how much of a stage name
// to use — Last.fm's own artist database has "Gonzales" for the person
// this app's Archive correctly knows as "Chilly Gonzales". An exact key
// match misses this entirely. A plain substring check would be too loose
// (it would happily match "Muse" inside "Museum"), so this only accepts a
// match where the shorter name is a whole word, or whole leading/trailing
// word-sequence, of the longer one.
function keysLikelyMatch(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return longer.startsWith(shorter + " ") || longer.endsWith(" " + shorter);
}

// Explicit aliases prevent similarly named bands from sharing counts.
function artistKeys(name) {
  const key = normalizeArtistKey(name);
  return key === "gonzales" || key === "chilly gonzales"
    ? ["chilly gonzales", "gonzales"] : [key];
}

function artistCountFor(name, period) {
  if (currentData?.meta?.artistCountsStale?.includes(period))
    return { count: null, complete: false };
  const keys = artistKeys(name);
  const index = currentData?.artistCounts?.[period];
  if (index) {
    const complete = currentData?.meta?.artistCountsComplete === true;
    if (!complete && !keys.some((key) => Object.prototype.hasOwnProperty.call(index, key)))
      return { count: null, complete: false };
    const values = keys.map((key) =>
      Object.prototype.hasOwnProperty.call(index, key) ? index[key] : 0);
    if (values.some((value) => !Number.isSafeInteger(value) || value < 0))
      return { count: null, complete: false };
    return { count: values.reduce((sum, value) => sum + value, 0), complete };
  }
  const rows = period === "overall" ? currentData?.topArtistsOverall : currentData?.topArtistsMonth;
  const matches = (rows || []).filter((artist) => keys.includes(normalizeArtistKey(artist.name)));
  if (!matches.length || matches.some((artist) =>
    !Number.isSafeInteger(artist.playcount) || artist.playcount < 0))
    return { count: null, complete: false };
  return {
    count: matches.reduce((sum, artist) => sum + artist.playcount, 0),
    complete: keys.every((key) => matches.some((artist) => normalizeArtistKey(artist.name) === key))
  };
}

function artistTracksFor(name) {
  const tracks = new Map();
  for (const key of artistKeys(name)) {
    for (const track of currentData?.topTracksByArtist?.[key] || []) {
      const trackKey = normalizeArtistKey(track.name);
      const saved = tracks.get(trackKey);
      if (saved) saved.playcount += track.playcount;
      else tracks.set(trackKey, { ...track });
    }
  }
  return [...tracks.values()].sort((a, b) => b.playcount - a.playcount).slice(0, 8);
}

// ---------- HERO ----------
//
// Headline numbers as a sentence, same voice as Archive's opening
// statement. Deliberately stops here — no ranked list immediately after;
// the listening-life visualization needs its own breathing room before
// any list appears.
const YEAR_WORDS = ["zero","one","two","three","four","five","six","seven","eight","nine","ten",
  "eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen","twenty",
  "twenty-one","twenty-two","twenty-three","twenty-four","twenty-five","twenty-six","twenty-seven",
  "twenty-eight","twenty-nine","thirty"];
function yearWord(n) { return YEAR_WORDS[n] || String(n); }
function titleCaseSmall(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

export async function identityFetchStatus() {
  try {
    const res = await fetch("https://api.github.com/repos/mr-tanq/concerts/actions/workflows/fetch-identity.yml/runs?branch=main&per_page=1", {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return "unknown";
    const run = (await res.json())?.workflow_runs?.[0];
    if (!run) return "unknown";
    if (run.status !== "completed") return "running";
    if (run.conclusion === "success") return "success";
    if (!Number.isSafeInteger(run.id) || run.id <= 0) return "failed";
    const result = { state: "failed", runId: run.id, reason: "Reason unavailable; check the workflow run" };
    try {
      const base = "https://api.github.com/repos/mr-tanq/concerts";
      const jobsRes = await fetch(`${base}/actions/runs/${run.id}/jobs`, {
        cache: "no-store", signal: AbortSignal.timeout(8000),
      });
      if (!jobsRes.ok) return result;
      const job = (await jobsRes.json())?.jobs?.find(job => job.conclusion === "failure");
      const check = /^https:\/\/api\.github\.com\/repos\/mr-tanq\/concerts\/check-runs\/(\d+)$/.exec(job?.check_run_url || "");
      if (check) {
        const annotationsRes = await fetch(`${base}/check-runs/${check[1]}/annotations`, {
          cache: "no-store", signal: AbortSignal.timeout(8000),
        });
        if (annotationsRes.ok) {
          const annotations = await annotationsRes.json();
          const annotation = annotations.find(item => item.title === "Identity fetch" && typeof item.message === "string" && item.message.startsWith("Identity fetch: "));
          if (annotation) result.reason = annotation.message.slice("Identity fetch: ".length, 500);
        }
      }
      if (result.reason.startsWith("Reason unavailable")) {
        const step = job?.steps?.find(step => step.conclusion === "failure");
        if (step?.name) result.reason = `Failed step: ${String(step.name).slice(0, 100)}; check the workflow run`;
      }
    } catch {}
    return result;
  } catch {
    return "unknown";
  }
}

export function renderHero(root, data) {
  const { el, esc } = renderDeps;
  currentData = data;
  root.innerHTML = "";

  const failed = data?.fetchStatus?.state === "failed" || data?.fetchStatus === "failed";
  const status = failed || data?.meta?.artistCountsStale?.length ? "Some listening stats may be out of date." : "";
  if (!data?.meta?.lastUpdated) {
    root.appendChild(el(`
      <div class="stage-empty">
                <p class="lede">Who you are, according to what you play.</p>
        <p class="footnote">Your listening stats aren’t ready yet.</p>
        ${status ? `<p class="footnote" role="status">${status}</p>` : ""}
      </div>
    `));
    return false;
  }

  if (data.meta?.source === "lde") return renderVaultHero(root, data, status);

  // Written like the Archive opening: a short sentence, then the figures.
  // Last.fm counts plays, not time, so "days of music" is an estimate at
  // about four minutes a song — marked ≈ and said so in the footnote.
  const { totalScrobbles: songs, registeredAt } = data.profile;
  const sinceYear = registeredAt ? new Date(registeredAt).getFullYear() : null;
  const years = sinceYear ? new Date().getFullYear() - sinceYear : null;
  const days = Math.round((songs * 4) / 1440);
  const top = data.topArtistsOverall?.[0] || null;
  const month = data.topArtistsMonth?.[0] || null;
  const yearsWord = years >= 2 ? `${titleCaseSmall(yearWord(years))} years.` : "";

  root.appendChild(el(`
    <div class="opening self-opening">
      <p class="lede">
        ${yearsWord ? `${yearsWord}<br>` : ""}${withCommas(songs)} songs.<br>
        ${month ? `<em>Lately, ${esc(month.name)}.</em>` : ""}
      </p>
      <dl class="opening-stats is-three">
        <div><dt>Songs</dt><dd>${withCommas(songs)}</dd></div>
        <div><dt>Days of music</dt><dd title="Estimated at about four minutes a song">≈ ${withCommas(days)}</dd></div>
        <div><dt>Since</dt><dd>${sinceYear || "—"}</dd></div>
      </dl>
      <dl class="opening-signature">
        ${top ? `<div><dt>Most played</dt><dd><b>${esc(top.name)}</b><span>${withCommas(top.playcount)}×</span></dd></div>` : ""}
        ${month ? `<div><dt>This month</dt><dd><b>${esc(month.name)}</b><span>${withCommas(month.playcount)}×</span></dd></div>` : ""}
      </dl>
      <p class="hero-footnote">${data.profile?.url ? `<a href="${esc(data.profile.url)}" target="_blank" rel="noopener">Last.fm ↗</a>` : "Last.fm"} · days ≈ 4 min a song</p>
      ${status ? `<p class="hero-footnote" role="status">${status}</p>` : ""}
    </div>
  `));
  return true;
}

// The same hero for the Listening Vault view (LDE.6 preview, behind the LDE
// flag). Differences, all deliberate: listening time is MEASURED time only,
// with the share of plays it covers (never the four-minutes-a-song
// estimate); "this month" is the calendar month; the vault's quality notes
// (stale projection, unreconciled sources, unmeasured plays, sections still
// served by the snapshot) are shown under the figures.
function renderVaultHero(root, data, status) {
  const { el, esc } = renderDeps;
  const songs = data.profile?.totalScrobbles || 0;
  const sinceYear = data.profile?.registeredAt ? new Date(data.profile.registeredAt).getFullYear() : null;
  const years = sinceYear ? new Date().getFullYear() - sinceYear : null;
  const ms = data.listening?.measuredMs;
  const share = data.listening?.shareMeasured;
  const days = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 86_400_000) : null;
  const top = data.topArtistsOverall?.[0] || null;
  const month = data.topArtistsMonth?.[0] || null;
  const yearsWord = years >= 2 ? `${titleCaseSmall(yearWord(years))} years.` : "";
  const measuredTitle = Number.isFinite(share)
    ? `Measured play time; ${Math.round(share * 100)}% of plays have a measured duration and the others add none`
    : "No play has a measured duration";
  root.appendChild(el(`
    <div class="opening self-opening" data-source="lde">
      <p class="lede">
        ${yearsWord ? `${yearsWord}<br>` : ""}${withCommas(songs)} songs.<br>
        ${month ? `<em>Lately, ${esc(month.name)}.</em>` : ""}
      </p>
      <dl class="opening-stats is-three">
        <div><dt>Songs</dt><dd>${withCommas(songs)}</dd></div>
        <div><dt>Days measured</dt><dd title="${esc(measuredTitle)}">${days === null ? "—" : withCommas(days)}</dd></div>
        <div><dt>Since</dt><dd>${sinceYear || "—"}</dd></div>
      </dl>
      <dl class="opening-signature">
        ${top ? `<div><dt>Most played</dt><dd><b>${esc(top.name)}</b><span>${withCommas(top.playcount)}×</span></dd></div>` : ""}
        ${month ? `<div><dt>This month</dt><dd><b>${esc(month.name)}</b><span>${withCommas(month.playcount)}×</span></dd></div>` : ""}
      </dl>
      <p class="hero-footnote">Listening Vault (preview) · measured time only</p>
      ${(data.qualityNotes || []).map((n) => `<p class="hero-footnote" role="note">${esc(n)}</p>`).join("")}
      ${status ? `<p class="hero-footnote" role="status">${status}</p>` : ""}
    </div>
  `));
  return true;
}

// ---------- EXPLORE (Artists / Songs / Albums) ----------
//
// Conventional rankings, deliberately placed AFTER the listening-life
// visualization and the 3 editorial moments — this is where SELF admits
// to also being a little bit of a stats page, but only once it's already
// told the more interesting story first.

let exploreTab = "artists";
let exploreArtistsShowAll = false;

export function renderExplore(root, data) {
  const { el } = renderDeps;
  root.innerHTML = "";
  root.appendChild(el(`<div class="section-heading">Rankings</div>`));

  const tabBar = el(`
    <div class="identity-modes">
      <div class="explore-modes">
        <button class="explore-mode ${exploreTab === "artists" ? "on" : ""}" data-t="artists">Artists</button>
        <button class="explore-mode ${exploreTab === "songs" ? "on" : ""}" data-t="songs">Songs</button>
        <button class="explore-mode ${exploreTab === "albums" ? "on" : ""}" data-t="albums">Albums</button>
        ${exploreTab === "artists" ? `<button class="explore-mode explore-period" data-period aria-label="Period: ${mode === "month" ? "past month" : "all time"}. Tap to switch.">${mode === "month" ? "Past month" : "All time"} ⇄</button>` : ""}
      </div>
    </div>
  `);
  // One row: what (artists / songs / albums) and, for artists, a single
  // period switch on the right instead of a second row of tabs.
  tabBar.querySelectorAll("[data-t]").forEach((b) => {
    b.addEventListener("click", () => { exploreTab = b.dataset.t; renderExplore(root, data); });
  });
  tabBar.querySelector("[data-period]")?.addEventListener("click", () => {
    mode = mode === "month" ? "overall" : "month";
    exploreArtistsShowAll = false;
    renderExplore(root, data);
  });
  root.appendChild(tabBar);

  const body = el(`<div></div>`);
  root.appendChild(body);

  if (exploreTab === "artists") renderExploreArtists(body, data);
  else if (exploreTab === "songs") renderExploreSongs(body, data);
  else renderExploreAlbums(body, data);
}

function renderExploreArtists(host, data) {
  const { el } = renderDeps;
  host.innerHTML = "";


  const list = el(`<div></div>`);
  const artists = mode === "month" ? data.topArtistsMonth : data.topArtistsOverall;
  if (!artists?.length) {
    list.appendChild(el(`<p class="void">${mode === "month" ? "Nothing tracked over the past month." : "Nothing tracked yet."}</p>`));
  } else {
    const shown = exploreArtistsShowAll ? artists : artists.slice(0, 5);
    shown.forEach((a, i) => {
      const row = rankRow(i + 1, a.name, null, a.playcount, photoFor(a.name));
      row.classList.add("is-tappable");
      row.addEventListener("click", () => openArtistSheet(a.name));
      list.appendChild(row);
    });
    if (!exploreArtistsShowAll && artists.length > 5) {
      const more = el(`<button class="plain-act explore-more">Show ${artists.length - 5} more</button>`);
      more.addEventListener("click", () => { exploreArtistsShowAll = true; renderExploreArtists(host, data); });
      list.appendChild(more);
    }
  }
  host.appendChild(list);
}

function renderExploreSongs(host, data) {
  const { el } = renderDeps;
  host.innerHTML = "";
  if (!data.topTracks?.length) {
    host.appendChild(el(`<p class="void">Nothing tracked yet.</p>`));
    return;
  }
  const list = el(`<div></div>`);
  const status = el(`<p class="status" id="top-tracks-status"></p>`);
  data.topTracks.slice(0, 5).forEach((t, i) => {
    const row = rankRow(i + 1, t.name, t.artist, t.playcount, false);
    row.classList.add("is-tappable");
    row.addEventListener("click", () => playViaSpotify(t.name, t.artist, status));
    list.appendChild(row);
  });
  host.appendChild(list);
  host.appendChild(status);
}

function renderExploreAlbums(host, data) {
  const { el } = renderDeps;
  host.innerHTML = "";
  if (!data.topAlbums?.length) {
    host.appendChild(el(`<p class="void">Nothing tracked yet.</p>`));
    return;
  }
  const gallery = el(`<div class="album-gallery"></div>`);
  data.topAlbums.slice(0, 10).forEach((a) => gallery.appendChild(albumCard(a)));
  host.appendChild(gallery);
}

// ---------- RIGHT NOW ----------
//
// Deliberately small — recent listening already lives conceptually in
// Mirror. SELF is about identity over years, not the last few hours.

let rightNowExpanded = false;

export function renderRightNow(root, data) {
  const { el, esc } = renderDeps;
  root.innerHTML = "";
  if (!data.recentTracks?.length) return;

  root.appendChild(el(`<div class="section-heading">Recent listening</div>`));
  const list = el(`<div></div>`);
  const count = rightNowExpanded ? 10 : Math.min(5, data.recentTracks.length);
  data.recentTracks.slice(0, count).forEach((t) => {
    list.appendChild(el(`
      <div class="recent-row">
        <div class="recent-when">${esc(timeAgo(t.playedAt))}</div>
        <div class="recent-body"><b>${esc(t.name)}</b><br><span>${esc(t.artist)}</span></div>
      </div>
    `));
  });
  root.appendChild(list);

  if (!rightNowExpanded && data.recentTracks.length > count) {
    const more = el(`<button class="plain-act">Show recent →</button>`);
    more.addEventListener("click", () => { rightNowExpanded = true; renderRightNow(root, data); });
    root.appendChild(more);
  }

  if (data.profile?.url) {
    const link = el(`<div class="act-row"><button class="plain-act" id="identity-lastfm-link">View on Last.fm</button></div>`);
    link.querySelector("button").addEventListener("click", () => window.open(data.profile.url, "_blank"));
    root.appendChild(link);
  }
}

function albumCard(a) {
  const { el, esc } = renderDeps;
  const card = el(`
    <div class="album-card ${a.image ? "" : "is-empty"}">
      <div class="album-card-caption">
        <div class="album-card-name">${esc(a.name)}</div>
        <div class="album-card-count">${withCommas(a.playcount)}× · ${esc(a.artist)}</div>
      </div>
    </div>
  `);
  if (a.image) card.style.backgroundImage = `url("${a.image.replace(/"/g, "%22")}")`;
  return card;
}

function rankRow(rank, title, subtitle, playcount, photo) {
  const { el, esc } = renderDeps;
  const hasPhotoSlot = photo !== false;
  const row = el(`
    <div class="rank-row">
      ${hasPhotoSlot ? `<div class="rank-photo is-empty"></div>` : `<div class="rank-num">${rank}</div>`}
      <div class="rank-body">
        <div class="rank-name">${esc(title)}</div>
        ${subtitle ? `<div class="rank-sub">${esc(subtitle)}</div>` : ""}
      </div>
      <div class="rank-count">${withCommas(playcount)}×</div>
    </div>
  `);
  if (hasPhotoSlot) setArtistPhoto(row.querySelector(".rank-photo"), photo);
  return row;
}

// ---------- artist drill-down ----------

function concertsFeaturing(artistName) {
  const key = normalizeArtistKey(artistName);
  return archiveConcerts
    .filter((c) => actuallySeenArtistsOf(c).some((n) => keysLikelyMatch(normalizeArtistKey(n), key)))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

const MONTHS_FULL = ["January","February","March","April","May","June","July","August","September","October","November","December"];
function fullDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  return y ? `${Number(d)} ${MONTHS_FULL[Number(m) - 1]} ${y}` : "";
}

// Compact form for the narrow "recent-when" column — day + short month +
// year, e.g. "12 Nov 2025". The previous code built this by truncating
// fullDate()'s output to its first two words, which silently dropped the
// year every time.
function shortDateWithYear(iso) {
  const [y, m, d] = String(iso || "").split("-");
  return y ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : "";
}

function portraitStatement(overall, month, liveCount) {
  const parts = [];
  if (overall.count !== null)
    parts.push(`${overall.complete ? "" : "At least "}${withCommas(overall.count)} play${overall.count === 1 ? "" : "s"}`);
  else parts.push("Total plays unavailable");
  if (month.count > 0)
    parts.push(`${month.complete ? "" : "at least "}${withCommas(month.count)} play${month.count === 1 ? "" : "s"} over the past month`);
  let sentence = parts.join(" — ") + ".";
  if (liveCount > 0) {
    sentence += ` <em>You've stood in the room ${spellSmall(liveCount)} time${liveCount === 1 ? "" : "s"}.</em>`;
  } else {
    sentence += ` <em>Never in the same room — yet.</em>`;
  }
  return sentence;
}

const SMALL_WORDS = ["zero","one","two","three","four","five","six","seven","eight","nine","ten"];
function spellSmall(n) { return SMALL_WORDS[n] || String(n); }

export function openArtistSheet(artistName) {
  const { el, esc } = renderDeps;
  const root = document.getElementById("settings-modal-root");
  const photo = photoFor(artistName);
  const tracks = artistTracksFor(artistName);
  const overallCount = artistCountFor(artistName, "overall");
  const monthCount = artistCountFor(artistName, "month");
  const liveShows = concertsFeaturing(artistName);
  // Vault view only: the per-artist tracks come from a truncated track
  // ranking, so an empty list does not mean no plays. (The snapshot has no
  // such flag and keeps its wording.)
  const tracksTruncated = currentData?.meta?.artistTracksComplete === false;

  root.innerHTML = "";
  const sheet = el(`
    <div class="sheet-root">
      <div class="sheet-toolbar"><button class="sheet-close" aria-label="Close"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <div class="sheet-inner">
        <div class="portrait-photo is-empty">
          <div class="portrait-photo-name">
            <h2 class="portrait-name">${esc(artistName)}</h2>
          </div>
        </div>
        <div class="sheet-head" style="margin-top:22px">
          <p class="lede portrait-statement">${portraitStatement(overallCount, monthCount, liveShows.length)}</p>
        </div>

        ${liveShows.length ? `
          <div class="sheet-section">
            <p class="whisper">Live</p>
            <div id="portrait-live-list"></div>
          </div>` : ""}

        <div class="sheet-section">
          <p class="whisper">${tracks.length ? "What you've been playing" : tracksTruncated ? "What you've been playing" : "Nothing recent"}</p>
          ${!tracks.length ? `<p class="footnote">${tracksTruncated ? "This artist's songs are outside the vault preview's track list." : "No recent plays found."}</p>` : ""}
          <div id="artist-track-list"></div>
          <p class="status" id="artist-play-status"></p>
        </div>
      </div>
    </div>
  `);
  root.appendChild(sheet);
  setArtistPhoto(sheet.querySelector(".portrait-photo"), photo);
  sheet.querySelector(".sheet-close").addEventListener("click", () => { root.innerHTML = ""; });

  if (liveShows.length) {
    const liveList = sheet.querySelector("#portrait-live-list");
    liveShows.forEach((c) => {
      liveList.appendChild(el(`
        <div class="recent-row">
          <div class="recent-when">${shortDateWithYear(c.date)}</div>
          <div class="recent-body"><b>${esc(c.festivalName || c.venue)}</b><br><span>${esc(c.venue)}${c.city ? `, ${esc(c.city)}` : ""}</span></div>
        </div>
      `));
    });
  }

  const list = sheet.querySelector("#artist-track-list");
  const status = sheet.querySelector("#artist-play-status");
  tracks.forEach((t, i) => {
    const row = rankRow(i + 1, t.name, null, t.playcount, false);
    row.classList.add("is-tappable");
    row.addEventListener("click", () => playViaSpotify(t.name, artistName, status));
    list.appendChild(row);
  });
}

async function playViaSpotify(trackName, artistName, status) {
  if (!isSpotifyConnected()) {
    status.textContent = "Connect Spotify in the Mirror tab first.";
    status.className = "status bad";
    return;
  }

  status.textContent = "Finding it on Spotify…";
  status.className = "status";

  try {
    const token = await getValidAccessToken();
    if (!token) throw new Error("Connect Spotify in the Mirror tab first.");

    const q = encodeURIComponent(`track:${trackName} artist:${artistName}`);
    const searchRes = await fetch(`https://api.spotify.com/v1/search?q=${q}&type=track&limit=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!searchRes.ok) throw new Error(`Spotify search failed (HTTP ${searchRes.status}).`);
    const searchJson = await searchRes.json();
    const uri = searchJson?.tracks?.items?.[0]?.uri;
    if (!uri) {
      status.textContent = "Couldn't find that track on Spotify.";
      status.className = "status bad";
      return;
    }

    const playRes = await fetch("https://api.spotify.com/v1/me/player/play", {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ uris: [uri] }),
    });
    if (playRes.status === 404) {
      status.textContent = "No active Spotify device — open Spotify somewhere first.";
      status.className = "status bad";
    } else if (playRes.status === 403) {
      status.textContent = "Playback needs Spotify Premium.";
      status.className = "status bad";
    } else if (!playRes.ok && playRes.status !== 204) {
      status.textContent = `Couldn't play that (HTTP ${playRes.status}).`;
      status.className = "status bad";
    } else {
      status.textContent = "Playing — check Mirror.";
      status.className = "status";
    }
  } catch (err) {
    status.textContent = err.message;
    status.className = "status bad";
  }
}
