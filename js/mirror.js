// mirror.js
//
// The "what's playing right now" tab. Shows the current lyric line in the
// app's existing editorial voice (the same big serif used for archive
// statements elsewhere — a lyric line IS that kind of sentence), and
// stays completely quiet the rest of the time.
//
// As of Phase 1A, the listening-state and rendering pipeline below no
// longer knows Spotify's response shape at all — it consumes a generic
// CurrentListeningState from whichever provider is active (today, only
// spotify-listening-provider.js exists). Mirror still directly owns
// Spotify setup/auth (setupPrompt, beginSpotifyLogin) and still calls
// Spotify's playback-control functions directly when the active state
// says controlsSupported — those two things are legitimately
// Spotify-specific today and aren't part of the generic contract.
// Artist, track, artwork, isPlaying, durationMs, positionMs, source,
// controlsSupported: a future source publishing that same shape needs no
// changes to the rendering pipeline below.

import {
  getSpotifyConfig, saveSpotifyConfig, isSpotifyConnected,
  beginSpotifyLogin, completeSpotifyLoginIfRedirected,
} from "./spotify-auth.js";
import {
  spotifyPlayPause, spotifyNext, spotifyPrevious, spotifySeek,
} from "./spotify-listening-provider.js";
import {
  seekFraction, seekTargetMs, formatPlaybackTime, acceptPolledPosition, KEY_STEP_MS,
} from "./mirror-seek.js";
import {
  startListeningProvider, stopListeningProvider,
} from "./listening-source-provider.js";
import { getReadSecret } from "./relay-config.js";
import { identityKeyFor, isValidPlaybackNumber } from "./listening-state.js";
import { getSyncedLyrics, currentLine, nextLine } from "./lyrics.js?v=landscape-20261225";
import { mountAmbientControl, stopAmbientControl } from "./ambient-control.js";
import { renderSourceIcon } from "./mirror-source-icon.js";
import { findArtwork } from "./artwork-lookup.js";
import { mirrorMetadata } from "./mirror-metadata.js";

// How often the lyric line re-checks itself against elapsed time. The
// active provider is only asked for a fresh state occasionally (5s for
// Spotify's poll, whatever cadence a future push source uses) — this
// just interpolates between those answers using the browser's own clock,
// the same technique any lyric-sync player uses, so the line changes
// when it should instead of in visible jumps.
const LYRIC_TICK_MS = 200;
let lyricClockTimer = null;
let currentIdentityKey = null;
let currentLyricResult;
let currentLyricLines; // undefined = still fetching · null = confirmed no lyrics · array = loaded
let syncedProgressMs = 0;   // position as of the last state update
let syncedAtMs = 0;         // performance.now() when that update was captured
// Whether syncedProgressMs is currently trustworthy to extrapolate from —
// kept separate from the raw number itself. A number staying numerically
// "valid" is not the same as it being the CURRENT track's real position;
// this flag is what stops a stale number from a previous track quietly
// continuing to answer estimateProgressMs() after a track change.
let hasReliablePosition = false;
let isPlayingNow = false;
let currentDurationMs = 0;   // the current track's length, when known
let seekDragging = false;    // a finger is on the progress bar
let pendingSeek = null;      // {targetMs, atMs} of the last seek, until confirmed
let renderDeps = null; // { el, esc } injected from app.js

export function initMirror(deps) {
  renderDeps = deps;
}

export function renderMirror(root) {
  const { el, esc } = renderDeps;
  root.innerHTML = "";

  completeSpotifyLoginIfRedirected().then((result) => {
    if (result.handled) {
      renderMirror(root); // re-render once the redirect round-trip resolves
      if (!result.ok) { console.warn("Spotify login failed", result.error); root.prepend(el(`<p class="status bad">Couldn’t connect to Spotify. Try again in Settings.</p>`)); }
    }
  }).catch((err) => {
    console.error(err);
    root.appendChild(el(`<p class="status bad">Couldn’t connect to Spotify. Try again.</p>`));
  });

  // Phase 1C: Spotify is no longer a precondition for Mirror. Android/
  // YouTube must work with Spotify disconnected entirely, so the setup
  // screen only appears when NEITHER source is available.
  const spotifyAvailable = !!getSpotifyConfig()?.clientId && isSpotifyConnected();
  const androidAvailable = !!getReadSecret();

  // Anything unexpected here — a bad selector, a storage read failing in
  // an unusual way, anything not already anticipated — now becomes a
  // visible red line instead of an uncaught exception that leaves the tab
  // blank with no trace. On a phone there's no console to catch this any
  // other way.
  try {
    if (!spotifyAvailable && !androidAvailable) {
      stopPolling();
      // Neither path configured -- fall back to the original Spotify
      // onboarding, since that's still the primary source we'd want set up.
      const stage = !getSpotifyConfig()?.clientId ? "clientId" : "connect";
      root.appendChild(setupPrompt(root, stage));
      return;
    }

    root.appendChild(el(`
      <div class="mirror-stage">
        <p class="whisper">Now playing</p>
        <div id="mirror-body"><p class="footnote">Checking what's playing…</p></div>
      </div>
    `));
    startPolling(root.querySelector("#mirror-body"));
    // After startPolling: it begins with stopPolling(), which also stops this.
    mountAmbientControl(root.querySelector(".mirror-stage"));
  } catch (err) {
    console.error(err);
    root.appendChild(el(`<p class="status bad">Couldn’t load your music. Try again.</p>`));
  }
}

function setupPrompt(root, stage) {
  const { el } = renderDeps;

  if (stage === "clientId") {
    const wrap = el(`
      <div class="stage-empty">
                <p class="lede">See what's playing, as it plays.</p>
        <p class="footnote">
          Needs a free Spotify app registration — takes about a minute, no
          coding. Go to developer.spotify.com/dashboard, create an app, and
          add this exact address as a Redirect URI:
        </p>
        <p class="footnote" id="mirror-redirect-uri" style="font-family:var(--mono);word-break:break-all"></p>
        <div class="field"><label>Client ID</label><input id="mirror-client-id" type="text" placeholder="from the Spotify dashboard" /></div>
        <p class="status" id="mirror-setup-status"></p>
        <div class="act-row" style="padding-left:0;padding-right:0">
          <button class="plain-act" id="mirror-save-client-id">Continue</button>
        </div>
      </div>
    `);
    wrap.querySelector("#mirror-redirect-uri").textContent = location.origin + location.pathname;
    wrap.querySelector("#mirror-save-client-id").addEventListener("click", () => {
      const id = wrap.querySelector("#mirror-client-id").value.trim();
      const status = wrap.querySelector("#mirror-setup-status");
      if (!id) { status.textContent = "Paste the Client ID first."; status.className = "status bad"; return; }
      saveSpotifyConfig({ clientId: id });
      renderMirror(root);
    });
    return wrap;
  }

  const wrap = el(`
    <div class="stage-empty">
            <p class="lede">One more step.</p>
      <p class="footnote">Log in with Spotify to see what's playing.</p>
      <div class="act-row" style="padding-left:0;padding-right:0">
        <button class="plain-act" id="mirror-connect">Connect Spotify</button>
      </div>
    </div>
  `);
  wrap.querySelector("#mirror-connect").addEventListener("click", () => {
    beginSpotifyLogin().catch((err) => console.error(err));
  });
  return wrap;
}

// ---------- provider wiring ----------
//
// Mirror doesn't poll anything itself — it asks the active provider to
// start, and receives a generic CurrentListeningState (or null) through
// onState whenever one is available. Today the only provider is Spotify's
// own 5-second poll; a future push-based provider calls the exact same
// onState callback on its own schedule, and none of the code below needs
// to change to accept it.

// Resets everything Mirror's OWN rendering pipeline remembers about
// "what was last shown" — deliberately separate from the provider's own
// generation/session concept (provider restart and Mirror-view reset are
// different lifecycles). Without this, leaving and returning to the
// Mirror tab recreates the DOM but leaves currentIdentityKey pointing at
// whatever track was last shown; if the provider's very first new state
// still reports that SAME track, the "is this a new track" comparison
// sees no change and never rebuilds the just-wiped DOM, leaving the
// screen stuck on "Checking what's playing…" until the track changes.
function resetMirrorSession() {
  currentIdentityKey = null;
  currentLyricLines = undefined;
  currentLyricResult = undefined;
  syncedProgressMs = 0;
  syncedAtMs = 0;
  hasReliablePosition = false;
  isPlayingNow = false;
  currentDurationMs = 0;
  seekDragging = false;
  pendingSeek = null;
  missingPollStreak = 0;
}

function startPolling(body) {
  resetMirrorSession();
  stopPolling();
  startListeningProvider({
    enableSpotify: !!getSpotifyConfig()?.clientId && isSpotifyConnected(),
    enableAndroid: !!getReadSecret(),
    onState: (state) => handleListeningState(body, state),
    onError: (err) => handleProviderError(body, err),
  });
  startLyricClock(body);
}

function handleProviderError(body, err) {
  if (err.code === "reauth-required") {
    stopPolling();
    const panel = body.closest(".mirror-stage")?.parentElement;
    renderMirror(panel || body.parentElement || body);
    return;
  }
  // Anything else (network hiccup, rate limit, unexpected response) is
  // shown right on the tab rather than only logged — this app is used
  // exclusively on a phone, where the console is never actually seen.
  console.warn("Listening update failed", err);
  setPollStatus(body, "Couldn’t update what’s playing.");
}

function setPollStatus(body, message) {
  const { el } = renderDeps;
  const stage = body.closest(".mirror-stage");
  if (!stage) return;
  let status = stage.querySelector("#mirror-poll-status");
  if (!message) { status?.remove(); return; }
  if (!status) {
    status = el(`<p class="status bad" id="mirror-poll-status"></p>`);
    stage.appendChild(status);
  }
  status.textContent = message;
}

// Where the track SHOULD be right now, extrapolated from the last known
// state using wall-clock time. Returns null when there's no reliable
// anchor to extrapolate FROM — this never synthesizes a number that
// merely LOOKS valid by carrying a previous track's position forward
// under a different track's identity.
function estimateProgressMs() {
  if (!hasReliablePosition) return null;
  if (!isPlayingNow) return syncedProgressMs;
  return syncedProgressMs + (performance.now() - syncedAtMs);
}

function startLyricClock(body) {
  stopLyricClock();
  lyricClockTimer = setInterval(() => {
    if (document.hidden || !isPlayingNow) return;
    if (seekDragging) return; // the finger owns the bar and the lyric line
    const ms = estimateProgressMs();
    updateProgressBar(body, ms);
    updateLyricLine(body, ms);
  }, LYRIC_TICK_MS);
}

function stopLyricClock() {
  if (lyricClockTimer) clearInterval(lyricClockTimer);
  lyricClockTimer = null;
}

// The provider owns its own visibility handling (an immediate re-check on
// tab return) — the lyric clock already no-ops while hidden and resumes
// correctly on its own via the document.hidden check in its own tick, so
// Mirror doesn't need a second visibility listener duplicating that.
export function stopPolling() {
  stopListeningProvider();
  stopLyricClock();
  stopAmbientControl();
}

// A state reporting "nothing" immediately after a Pause tap is a known
// Spotify quirk on some clients/devices, not necessarily the truth — the
// track is very likely just paused. Tolerating a couple of consecutive
// misses before actually clearing the screen avoids the track vanishing
// the instant you pause it, while still correctly clearing after a real
// stop (closing Spotify, switching to a podcast with no track, etc.).
const MAX_TOLERATED_MISSES = 2;
let missingPollStreak = 0;

async function handleListeningState(body, state) {
  const { el, esc } = renderDeps;
  // Any successful state — even "nothing playing" — means the provider
  // has recovered from whatever transient error was last shown, if any.
  setPollStatus(body, null);

  if (!state) {
    if (currentIdentityKey && missingPollStreak < MAX_TOLERATED_MISSES) {
      missingPollStreak++;
      return; // keep showing the last known track a little longer
    }
    missingPollStreak = 0;
    currentIdentityKey = null;
    currentLyricLines = undefined;
    currentLyricResult = undefined;
    hasReliablePosition = false;
    isPlayingNow = false;
    syncedProgressMs = 0;
    // Polls keep reporting "nothing" every few seconds; draw the idle screen
    // once instead of rebuilding it (and re-loading its photo) each time.
    if (body.dataset.idle === "1") return;
    body.dataset.idle = "1";
    body.innerHTML = "";
    body.appendChild(el(`<p class="footnote">Nothing playing right now.</p>`));
    // Without the relay secret only Spotify is read, so YouTube & co. on the
    // phone can never appear here. Say so, with the way to fix it.
    if (!getReadSecret()) {
      const hint = el(`<p class="footnote mirror-connect-hint">Show music from your phone. <button type="button" class="plain-act">Connect</button></p>`);
      hint.querySelector("button").addEventListener("click", () => document.dispatchEvent(new CustomEvent("lm:open-settings")));
      body.appendChild(hint);
    }
    renderIdleNext(body);
    return;
  }
  missingPollStreak = 0;

  // Re-anchor the local clock on every successful state — this is what
  // keeps it correct across seeks, pauses, and any drift, rather than
  // letting the interpolation wander further off with each cycle. When
  // this state's position isn't trustworthy, hasReliablePosition is
  // explicitly dropped to false — critically, this happens even if a
  // numerically "valid-looking" syncedProgressMs is still sitting there
  // from a previous track, so that stale number can never quietly keep
  // answering estimateProgressMs() under a new track's identity.
  const key = identityKeyFor(state);
  if (key !== currentIdentityKey) { pendingSeek = null; seekDragging = false; }
  const nowMs = performance.now();
  const expectedMs = estimateProgressMs();
  if (isValidPlaybackNumber(state.positionMs) && !seekDragging
    && acceptPolledPosition({ polledMs: state.positionMs, expectedMs, pending: pendingSeek, nowMs })) {
    syncedProgressMs = state.positionMs;
    hasReliablePosition = true;
    pendingSeek = null;
  } else if (isValidPlaybackNumber(state.positionMs) && expectedMs != null) {
    // A drag is in progress, or Spotify still reports the place before a
    // seek: keep the local clock (re-anchored, so a pause/resume stays right).
    syncedProgressMs = expectedMs;
  } else {
    hasReliablePosition = false;
  }
  syncedAtMs = nowMs;
  isPlayingNow = state.isPlaying;
  currentDurationMs = isValidPlaybackNumber(state.durationMs) && state.durationMs > 0 ? state.durationMs : 0;

  if (key !== currentIdentityKey) {
    currentIdentityKey = key;
    body.dataset.idle = "";
    currentLyricLines = undefined;
    currentLyricResult = undefined;
    const metadata = mirrorMetadata(state);
    body.innerHTML = "";
    body.appendChild(el(`
      <div class="mirror-now">
        <div class="mirror-art ${state.artwork ? "" : "is-empty"}"></div>
        <div class="mirror-line" id="mirror-line"></div>
        <div class="mirror-track">
          <span class="mirror-track-name">${esc(metadata.track)}</span>
          ${metadata.artist ? `<span class="mirror-track-artist"> — ${esc(metadata.artist)}</span>` : ""}
        </div>
        <div class="mirror-progress${state.controlsSupported ? " is-seekable" : ""}"${state.controlsSupported ? ' role="slider" tabindex="0" aria-label="Playback position" aria-valuemin="0"' : ""}>
          <div class="mirror-progress-line"><div class="mirror-progress-fill" id="mirror-progress-fill"></div><div class="mirror-progress-thumb"></div></div>
          <div class="mirror-progress-times" aria-hidden="true"><span data-t="pos"></span><span data-t="dur"></span></div>
        </div>
        <div id="mirror-lyrics-more"></div>
        ${state.controlsSupported ? `
        <div class="mirror-controls">
          <button class="plain-act" data-a="previous">Prev</button>
          <button class="plain-act" data-a="playpause">Pause</button>
          <button class="plain-act" data-a="next">Next</button>
        </div>
        <p class="status" id="mirror-control-status"></p>` : ""}
      </div>
    `));
    if (state.artwork) setArt(body, state.artwork);
    else {
      showMissingArtwork(body);
      fillMissingArtwork(body, { ...state, ...metadata }, key);
    }
    if (state.controlsSupported) { wireControls(body); wireSeek(body); }

    // The existing lyrics lookup has always searched on the primary
    // (first-credited) artist alone, not the joined display string —
    // preserved exactly via state.primaryArtist rather than state.artist.
    const requestKey = key; // which track identity started this lookup
    const signature={
      artist: metadata.primaryArtist || metadata.artist,
      track: metadata.track,
      album: state.album,
      durationSec: isValidPlaybackNumber(state.durationMs) ? state.durationMs / 1000 : undefined,
    };
    const loadLyrics=async(force=false)=>{
      const result=await getSyncedLyrics(signature,{force});
      if(requestKey!==currentIdentityKey)return;
      currentLyricLines=result.lines;
      currentLyricResult=result;
      renderLyricsExtras(body,result,()=>loadLyrics(true));
      updateLyricLine(body,estimateProgressMs());
    };
    loadLyrics();
  }

  renderSourceIcon(body.querySelector(".mirror-track"), state.source);

  if (!seekDragging) updateProgressBar(body, estimateProgressMs());

  const playBtn = body.querySelector('[data-a="playpause"]');
  if (playBtn && playBtn.dataset.pending !== "true") playBtn.textContent = state.isPlaying ? "Pause" : "Play";

  updateLyricLine(body, estimateProgressMs());
}

function updateProgressBar(body, ms) {
  const bar = body.querySelector(".mirror-progress");
  const fill = bar?.querySelector("#mirror-progress-fill");
  if (!fill || !(currentDurationMs > 0) || !Number.isFinite(ms)) return;
  const pct = Math.min(100, Math.max(0, (ms / currentDurationMs) * 100));
  fill.style.width = `${pct}%`;
  bar.style.setProperty("--seek", `${pct}%`);
  if (bar.classList.contains("is-seekable")) {
    bar.setAttribute("aria-valuemax", String(Math.round(currentDurationMs / 1000)));
    bar.setAttribute("aria-valuenow", String(Math.round(ms / 1000)));
    bar.setAttribute("aria-valuetext", `${formatPlaybackTime(ms)} of ${formatPlaybackTime(currentDurationMs)}`);
  }
  const pos = bar.querySelector('[data-t="pos"]'), dur = bar.querySelector('[data-t="dur"]');
  if (pos) pos.textContent = formatPlaybackTime(ms);
  if (dur) dur.textContent = formatPlaybackTime(currentDurationMs);
}

// Drag (or tap) the bar to seek. The bar follows the finger at once; the
// seek is sent once, on release, and the local clock jumps there right away.
function wireSeek(body) {
  const bar = body.querySelector(".mirror-progress.is-seekable");
  const status = body.querySelector("#mirror-control-status");
  if (!bar) return;
  let previewMs = null;
  const preview = (clientX) => {
    if (!(currentDurationMs > 0)) return;
    previewMs = seekTargetMs(seekFraction(clientX, bar.getBoundingClientRect()), currentDurationMs);
    updateProgressBar(body, previewMs);
    updateLyricLine(body, previewMs);
  };
  const commit = async (targetMs) => {
    if (!(currentDurationMs > 0) || targetMs == null) return;
    const before = { syncedProgressMs, syncedAtMs, hasReliablePosition };
    syncedProgressMs = targetMs;
    syncedAtMs = performance.now();
    hasReliablePosition = true;
    pendingSeek = { targetMs, atMs: syncedAtMs };
    updateProgressBar(body, targetMs);
    updateLyricLine(body, targetMs);
    if (status) status.textContent = "";
    let message = null;
    try {
      const res = await spotifySeek(targetMs);
      if (res.status === 404) message = "No active Spotify device — open Spotify somewhere first.";
      else if (res.status === 403) message = "Playback control needs Spotify Premium.";
      else if (!res.ok && res.status !== 204) message = `Couldn't seek (HTTP ${res.status}).`;
    } catch (err) { message = err.message; }
    if (message) {
      // Put the clock back where the music actually is.
      ({ syncedProgressMs, syncedAtMs, hasReliablePosition } = before);
      pendingSeek = null;
      updateProgressBar(body, estimateProgressMs());
      if (status) { status.textContent = message; status.className = "status bad"; }
    }
  };
  bar.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || !(currentDurationMs > 0)) return;
    seekDragging = true;
    bar.classList.add("is-dragging");
    bar.setPointerCapture?.(e.pointerId);
    preview(e.clientX);
    e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => { if (seekDragging) preview(e.clientX); });
  const end = (e, send) => {
    if (!seekDragging) return;
    seekDragging = false;
    bar.classList.remove("is-dragging");
    bar.releasePointerCapture?.(e.pointerId);
    if (send) commit(previewMs);
    else updateProgressBar(body, estimateProgressMs());
    previewMs = null;
  };
  bar.addEventListener("pointerup", (e) => end(e, true));
  bar.addEventListener("pointercancel", (e) => end(e, false));
  bar.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? KEY_STEP_MS : e.key === "ArrowLeft" ? -KEY_STEP_MS : 0;
    if (!step || !(currentDurationMs > 0)) return;
    e.preventDefault();
    const from = estimateProgressMs() ?? 0;
    commit(seekTargetMs((from + step) / currentDurationMs, currentDurationMs));
  });
}

function updateLyricLine(body, progressMs) {
  const { el, esc } = renderDeps;
  const host = body.querySelector("#mirror-line");
  if (!host) return;

  // A missing playback position must never select a timed line, but plain
  // lyrics and source-status messages remain useful without a time anchor.

  let text = null, next = null;
  // Ink & Strata only: the next line, shown faintly under the big line when
  // the phone is turned sideways (css/ink-shell.css). Classic is unchanged.
  const withNext = !!globalThis.document?.documentElement?.classList?.contains("ink-shell");
  // Quiet by default: a short word where it helps, nothing where it doesn't.
  // Unsynced lyrics already have their own "Read lyrics" disclosure below.
  let emptyMessage = currentLyricLines === undefined ? "…" : "";
  if (currentLyricLines === null) {
    emptyMessage = currentLyricResult?.status === "instrumental" ? "Instrumental"
      : currentLyricResult?.status === "unavailable" ? "Lyrics unavailable right now"
      : "";
  } else if (Array.isArray(currentLyricLines) && isValidPlaybackNumber(progressMs)) {
    text = currentLine(currentLyricLines, progressMs);
    if (withNext) next = nextLine(currentLyricLines, progressMs);
  }

  // The clock calls this up to 5x/second; most of those calls land between
  // line changes, where there's nothing to actually update. Comparing
  // against what's already shown avoids rebuilding the DOM node — and the
  // CSS fade — for no visible change.
  const key = (text ?? `\u0000${emptyMessage}`) + (withNext ? `\u0001${next ?? ""}` : "");
  if (host.dataset.lyricText === key) return;

  const node = text
    ? el(`<p class="lede mirror-lyric">${esc(text)}</p>`)
    : el(`<p class="lede mirror-lyric is-empty">${esc(emptyMessage)}</p>`);
  node.dataset.lyricText = key;
  host.replaceWith(node);
  node.id = "mirror-line";
  if (withNext) {
    let after = body.querySelector("#mirror-line-next");
    if (!after) {
      after = el(`<p class="mirror-lyric-next" id="mirror-line-next" aria-hidden="true"></p>`);
      node.after(after);
    }
    after.textContent = text ? next || "" : "";
  }
}

// With nothing playing, the most relevant thing the app knows is the next
// night out. One tap opens it.
function renderIdleNext(body) {
  const { el, esc } = renderDeps;
  const next = renderDeps?.nextNight?.();
  if (!next) return;
  const card = el(`
    <button type="button" class="mirror-idle-next" aria-label="Next night: ${esc(next.title)}, ${esc(next.when)}">
      <span class="whisper">Next night</span>
      <span class="mirror-idle-photo ${next.image ? "" : "is-empty"}" aria-hidden="true"></span>
      <span class="mirror-idle-count">${esc(next.countdown)}</span>
      <span class="mirror-idle-title">${esc(next.title)}</span>
      <span class="mirror-idle-meta">${esc(next.when)}${next.place ? ` · ${esc(next.place)}` : ""}</span>
    </button>`);
  if (next.image) card.querySelector(".mirror-idle-photo").style.backgroundImage = `url("${String(next.image).replace(/"/g, "%22")}")`;
  card.addEventListener("click", () => next.open());
  body.appendChild(card);
}

function setArt(body, url) {
  const art = body.querySelector(".mirror-art");
  if (!art || !url) return;
  art.style.backgroundImage = `url("${String(url).replace(/"/g, "%22")}")`;
  art.classList.remove("is-empty");
  art.style.display = "";
  art.removeAttribute("role");
  art.removeAttribute("aria-label");
  art.removeAttribute("title");
}

// A decorative fallback is not a real album cover. Classic avoids loading
// Ink assets; it simply omits the empty square until artwork is found.
function showMissingArtwork(body) {
  const art = body.querySelector(".mirror-art");
  if (!art) return;
  if (!document.documentElement.classList.contains("ink-shell")) {
    art.style.display = "none";
    return;
  }
  art.style.backgroundImage = 'url("assets/ink/art/moon.webp")';
  art.setAttribute("role", "img");
  art.setAttribute("aria-label", "Decorative artwork — cover unavailable");
  art.title = "Decorative artwork — cover unavailable";
}

// YouTube (and other sources that only expose a bitmap) arrive without
// artwork. Look the cover up from artist + title; failing that, use the
// artist's photo the app already has. Loaded off-screen first so a dead URL
// never replaces the empty frame with a broken one.
async function fillMissingArtwork(body, state, requestKey) {
  const candidates = [];
  const cover = await findArtwork({ artist: state.primaryArtist || state.artist, track: state.track });
  if (cover) candidates.push(cover);
  const photo = renderDeps?.artistPhoto?.(state.primaryArtist || state.artist);
  if (photo) candidates.push(photo);
  for (const url of candidates) {
    if (requestKey !== currentIdentityKey) return;
    const ok = await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth > 1);
      img.onerror = () => resolve(false);
      img.src = url;
    });
    if (ok && requestKey === currentIdentityKey) { setArt(body, url); return; }
  }
}

export function renderLyricsExtras(body,result,retry) {
  const host=body.querySelector('#mirror-lyrics-more');
  if(!host)return;
  host.replaceChildren();
  if(result.plainLyrics) {
    const details=document.createElement('details');details.className='mirror-plain-lyrics';
    const summary=document.createElement('summary');summary.textContent='Read lyrics';
    const source=document.createElement('a');source.className='footnote';source.textContent=result.source;
    source.href=result.source==='LRCLIB'?'https://lrclib.net/':'https://lyrics.ovh/';source.target='_blank';source.rel='noopener noreferrer';
    details.appendChild(summary);
    details.addEventListener('toggle',()=>{
      if(!details.open||details.querySelector('.mirror-plain-text'))return;
      const text=document.createElement('p');text.className='mirror-plain-text';text.textContent=result.plainLyrics;
      details.append(text,source);
    });
    host.appendChild(details);
  }
  // Only a temporary outage is worth retrying; "not found" stays not found.
  if(result.status==='unavailable') {
    const button=document.createElement('button');button.type='button';button.className='plain-act';button.textContent='Retry lyrics';
    button.addEventListener('click',async()=>{button.disabled=true;button.textContent='Checking…';try{await retry();}finally{button.disabled=false;button.textContent='Retry lyrics';}});
    host.appendChild(button);
  }
}

function wireControls(body) {
  const status = body.querySelector("#mirror-control-status");

  body.querySelector('[data-a="playpause"]')?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    status.textContent = "";
    const wasPlaying = isPlayingNow;

    // Captured BEFORE isPlayingNow changes. estimateProgressMs() reads
    // isPlayingNow to decide whether to add elapsed time since the last
    // anchor — computing it AFTER the flip meant a pause silently lost
    // the seconds since the last update (estimateProgressMs saw
    // isPlayingNow already false and returned the stale anchor instead
    // of extrapolating), while a resume added the entire paused
    // duration as though playback had continued through it.
    const estimated = estimateProgressMs();

    isPlayingNow = !wasPlaying;
    btn.textContent = isPlayingNow ? "Pause" : "Play";
    btn.dataset.pending = "true";
    // estimateProgressMs() can legitimately return null when there's no
    // reliable anchor yet — in that case there's nothing to re-anchor
    // to, so syncedProgressMs (and hasReliablePosition) are left exactly
    // as they were rather than being overwritten with a null.
    if (estimated != null) syncedProgressMs = estimated;
    syncedAtMs = performance.now();

    try {
      const res = await spotifyPlayPause(wasPlaying);
      if (res.status === 404) {
        status.textContent = "No active Spotify device — open Spotify somewhere first.";
        status.className = "status bad";
        isPlayingNow = wasPlaying; // revert the guess
        btn.textContent = wasPlaying ? "Pause" : "Play";
      } else if (res.status === 403) {
        status.textContent = "Playback control needs Spotify Premium.";
        status.className = "status bad";
        isPlayingNow = wasPlaying;
        btn.textContent = wasPlaying ? "Pause" : "Play";
      } else if (!res.ok && res.status !== 204) {
        status.textContent = `Couldn't do that (HTTP ${res.status}).`;
        status.className = "status bad";
        isPlayingNow = wasPlaying;
        btn.textContent = wasPlaying ? "Pause" : "Play";
      }
    } catch (err) {
      status.textContent = err.message;
      status.className = "status bad";
      isPlayingNow = wasPlaying;
      btn.textContent = wasPlaying ? "Pause" : "Play";
    } finally {
      btn.dataset.pending = "false";
    }
  });

  body.querySelectorAll('[data-a="previous"], [data-a="next"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      status.textContent = "";
      try {
        const res = btn.dataset.a === "next" ? await spotifyNext() : await spotifyPrevious();
        if (res.status === 404) {
          status.textContent = "No active Spotify device — open Spotify somewhere first.";
          status.className = "status bad";
        } else if (res.status === 403) {
          status.textContent = "Playback control needs Spotify Premium.";
          status.className = "status bad";
        } else if (!res.ok && res.status !== 204) {
          status.textContent = `Couldn't do that (HTTP ${res.status}).`;
          status.className = "status bad";
        }
      } catch (err) {
        status.textContent = err.message;
        status.className = "status bad";
      }
    });
  });
}
