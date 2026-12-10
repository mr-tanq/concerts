// wrapped.js — LDE.7 Listening Mirror Wrapped: the Self entry (a year
// selector) and a full-screen story player over the owner's private
// yearly Wrapped documents (LDE.5).
//
// Privacy and consistency, all deliberate:
//   * reads only through the injected owner client (client.wrapped,
//     client.coverage); names no RPC and makes no request of its own;
//   * owner session only; any session change closes the player and drops
//     everything read (memory only: nothing is stored, cached on disk or put
//     in the URL; the history entry it pushes to make "back" close the
//     player carries no data);
//   * one projection: the year list, the coverage and every year's document
//     are read from the same projection (build, run and hash). If the
//     statistics change meanwhile, it starts again from the new projection
//     instead of mixing two;
//   * artwork: only raster images bundled with this site under assets/;
//     everything else is a private, generated "aura" (colours and initials
//     derived from the name). No image is ever requested from anyone else.

import { buildWrapped, yearChips, companionOnlyVault, aura, fmt, localDate, SOURCE_NAME } from "./wrapped-model.js";

const STORY_MS = 7_000;

const ERROR_TEXT = {
  signed_out: "Sign in to your vault in Settings to see your Wrapped.",
  projection_not_ready: "Your Wrapped appears once your statistics have been computed for the first time.",
  no_active_build: "Your Wrapped appears once your statistics have been computed for the first time.",
  superseded: "Your session changed. Try again.",
  unauthorized: "Your session expired. Sign in again in Settings.",
  not_owner: "This account is not the vault owner.",
  network: "No connection. Try again when you're online.",
  timeout: "No answer in time. Try again.",
};
const errorText = (code) => ERROR_TEXT[code] || "Your Wrapped couldn't be opened. Try again.";

/** Only raster images bundled with this installation under assets/. */
export function isBundledImage(url, base) {
  if (typeof url !== "string" || !url || !base || url.length > 2048 || /^[\s\\/]*[\\/]{2}/.test(url)) return false;
  try {
    const assets = new URL("assets/", base);
    const u = new URL(url, base);
    return u.origin === assets.origin && /^https?:$/.test(u.protocol)
      && !u.username && !u.password && !u.search && !u.hash
      && u.pathname.startsWith(assets.pathname)
      && /^[a-z0-9_/-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(u.pathname.slice(assets.pathname.length));
  } catch { return false; }
}

/** Artwork for a name: a bundled image, or the generated aura. Always safe HTML. */
export function artHTML(esc, { name, url, base, size = "m" }) {
  const a = aura(name);
  const style = `--h:${a.hue};--h2:${a.hue2};--a:${a.angle}deg`;
  if (isBundledImage(url, base)) {
    return `<span class="wr-art wr-art-${size}" style="${style}"><img src="${esc(new URL(url, base).href)}" alt="" loading="lazy" decoding="async"></span>`;
  }
  return `<span class="wr-art wr-art-${size} is-aura" style="${style}" aria-hidden="true"><span class="wr-initials">${esc(a.initials)}</span></span>`;
}

const MONTH_LETTERS = "JFMAMJJASOND";

function monthStrip(esc, months, { labels = false } = {}) {
  const title = { recorded: "on record", gap: "no plays on record", none: "not on record", future: "still to come" };
  return `<div class="wr-months${labels ? " has-labels" : ""}" role="img" aria-label="${esc(
    months.map((m, i) => `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][i]}: ${title[m]}`).join(", "))}">${
    months.map((m, i) => `<span class="wr-month is-${m}" style="--i:${i}">${labels ? `<b>${MONTH_LETTERS[i]}</b>` : ""}</span>`).join("")}</div>`;
}

/** The markup of one story. Pure (tested); every text goes through `esc`. */
export function storyHTML(s, { esc, artworkFor = () => ({}), base = null }) {
  const art = (name, { artist = null, album = null, size } = {}) => {
    const urls = (() => { try { return artworkFor({ artist: artist || name, album }) || {}; } catch { return {}; } })();
    return artHTML(esc, { name, url: album ? urls.album : urls.artist, base, size });
  };
  const note = (t) => (t ? `<p class="wr-note" data-d="6">${esc(t)}</p>` : "");
  switch (s.id) {
    case "intro": return `
      <div class="wr-orbits" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="wr-intro">
        <p class="wr-kicker" data-d="1">${esc(s.framing.kicker)}</p>
        <div class="wr-giant-year" data-d="2" aria-hidden="true"><span>${esc(String(s.year).slice(0, 2))}</span><span>${esc(String(s.year).slice(2))}</span></div>
        <h2 class="wr-title" data-d="3">${esc(s.framing.title)}</h2>
        ${s.framing.subtitle ? `<p class="wr-sub" data-d="4">${esc(s.framing.subtitle)}</p>` : ""}
        <div data-d="5">${monthStrip(esc, s.months)}</div>
      </div>`;
    case "time": return `
      <div class="wr-glow" aria-hidden="true"></div>
      <div class="wr-center">
        <p class="wr-lead" data-d="1">${esc(s.lead)}</p>
        <p class="wr-mega" data-d="2"><span data-count="${Number(s.value) || 0}">${esc(fmt(s.value))}</span></p>
        <p class="wr-unit" data-d="3">${esc(s.unit)}</p>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${note(s.note)}
      </div>`;
    case "plays": return `
      <div class="wr-wave" aria-hidden="true">${Array.from({ length: 28 }, (_, i) => `<i style="--i:${i};--s:${(0.25 + ((i * 7) % 10) * 0.075).toFixed(3)}"></i>`).join("")}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="1">Plays${esc(s.scope)}</p>
        <p class="wr-mega wr-mega-tight" data-d="2"><span data-count="${s.plays}">${esc(fmt(s.plays))}</span></p>
        <div class="wr-facts" data-d="3">
          <p><b>${esc(fmt(s.activeDays))}</b><span>days with music</span></p>
          <p><b>${esc(fmt(s.streak))}</b><span>days in a row, at most</span></p>
        </div>
        ${note(s.note)}
      </div>`;
    case "top-artist": return `
      <div class="wr-hero-art" data-d="1">${art(s.artist.name, { size: "xl" })}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">Your number one</p>
        <h2 class="wr-name" data-d="3">${esc(s.artist.name)}</h2>
        <p class="wr-line" data-d="4">${esc(s.line)}</p>
        ${s.share ? `<div class="wr-share" data-d="5" style="--p:${Math.min(100, s.share)}%"><span></span><b>${esc(String(s.share))}% of ${s.scope === "this year" ? "all your plays this year" : "your plays on record"}</b></div>` : ""}
      </div>`;
    case "top-artists": return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <ol class="wr-podium">${s.items.map((x, i) => `
        <li data-d="${i + 2}" style="--r:${i}">
          <span class="wr-rank">${x.rank}</span>${art(x.name, { size: "s" })}
          <span class="wr-who"><b>${esc(x.name)}</b><small>${esc(fmt(x.plays))} plays</small></span>
        </li>`).join("")}</ol>`;
    case "top-tracks": {
      const max = Math.max(1, ...s.items.map((x) => x.plays));
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-disc" aria-hidden="true" data-d="1"><i></i></div>
      <ol class="wr-tracks">${s.items.map((x, i) => `
        <li data-d="${i + 2}">
          <span class="wr-rank">${x.rank}</span>
          <span class="wr-who"><b>${esc(x.name)}</b><small>${esc(x.artist || "")}</small></span>
          <span class="wr-bar" style="--w:${Math.round((x.plays / max) * 100)}%"><i></i><em>${esc(fmt(x.plays))}</em></span>
        </li>`).join("")}</ol>`;
    }
    case "top-albums": {
      const [first, ...rest] = s.items;
      return `
      <p class="wr-kicker wr-head" data-d="1">${esc(s.title)}</p>
      <div class="wr-mosaic">
        <figure class="wr-cover-main" data-d="2">${art(first.name, { artist: first.artist, album: first.name, size: "cover" })}
          <figcaption><span class="wr-rank">1</span><b>${esc(first.name)}</b><small>${esc(first.artist || "")} · ${esc(fmt(first.plays))} plays</small></figcaption></figure>
        ${rest.map((x, i) => `<figure data-d="${i + 3}">${art(x.name, { artist: x.artist, album: x.name, size: "tile" })}
          <figcaption><span class="wr-rank">${x.rank}</span><b>${esc(x.name)}</b><small>${esc(x.artist || "")}</small></figcaption></figure>`).join("")}
      </div>`;
    }
    case "discoveries": return `
      <div class="wr-stars" aria-hidden="true">${Array.from({ length: 36 }, (_, i) => `<i style="--i:${i};--x:${(i * 37) % 100}%;--y:${(i * 53) % 92}%"></i>`).join("")}</div>
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">New on record</p>
        <p class="wr-mega" data-d="2"><span data-count="${s.count}">${esc(fmt(s.count))}</span></p>
        <p class="wr-line" data-d="3">artists you played for the first time${s.tracks ? `, and ${esc(fmt(s.tracks))} new songs` : ""}.</p>
        ${s.items.length ? `<ul class="wr-constellation">${s.items.map((x, i) => `<li data-d="${i + 4}">${art(x.name, { size: "xs" })}<span>${esc(x.name)}</span></li>`).join("")}</ul>` : ""}
        ${note(s.note)}
      </div>`;
    case "first-year": return `
      <div class="wr-orbits is-slow" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">Where it begins</p>
        <h2 class="wr-title" data-d="2">${esc(fmt(s.artists))} artists. ${esc(fmt(s.tracks))} songs.</h2>
        <p class="wr-line" data-d="3">${esc(s.line)}</p>
      </div>`;
    case "rhythm": {
      const ticks = Array.from({ length: 24 }, (_, h) => `<i class="${h === s.hour ? "is-peak" : ""}" style="--h:${h}"></i>`).join("");
      return `
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">Your rhythm</p>
        ${s.hour != null ? `<div class="wr-dial" data-d="2" style="--h:${s.hour}" aria-hidden="true">${ticks}<span class="wr-hand"></span></div>
        <p class="wr-line" data-d="3">Music found you most around <b>${esc(s.hourLabel)}</b>.</p>` : ""}
        ${s.weekday ? `<div class="wr-week" data-d="4" aria-hidden="true">${["M", "T", "W", "T", "F", "S", "S"].map((d, i) =>
          `<span class="${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][i] === s.weekday ? "is-peak" : ""}">${d}</span>`).join("")}</div>
        <p class="wr-line" data-d="5"><b>${esc(s.weekday)}s</b> were your loudest days.</p>` : ""}
      </div>`;
    }
    case "moments": return `
      <div class="wr-month-giant" data-d="1" aria-hidden="true">${esc(s.monthShort)}</div>
      <div class="wr-bottom">
        <p class="wr-kicker" data-d="2">${s.monthOnly ? "Your month on record" : "Your biggest month"}</p>
        <h2 class="wr-title" data-d="3">${esc(s.month)}</h2>
        <p class="wr-line" data-d="4">${esc(fmt(s.monthPlays))} plays${s.monthOnly ? "" : ", more than any other month"}.</p>
        ${s.streak > 1 ? `<div class="wr-chain" data-d="5" aria-hidden="true">${Array.from({ length: Math.min(s.streak, 31) }, (_, i) => `<i style="--i:${i}"></i>`).join("")}</div>
        <p class="wr-line" data-d="6">Your longest run: <b>${esc(fmt(s.streak))} days</b> in a row with music.</p>` : ""}
      </div>`;
    case "method": {
      const total = Math.max(1, s.sources.reduce((n, x) => n + x.plays, 0));
      return `
      <div class="wr-method">
        <p class="wr-kicker" data-d="1">How this Wrapped was made</p>
        <div data-d="2">${monthStrip(esc, s.months, { labels: true })}</div>
        <ul class="wr-sources" data-d="3">${s.sources.map((x) => `
          <li><span>${esc(x.name)}</span><span class="wr-bar" style="--w:${Math.max(2, Math.round((x.plays / total) * 100))}%"><i></i></span><em>${esc(fmt(x.plays))}</em></li>`).join("")}</ul>
        <ul class="wr-lines">${s.lines.map((t, i) => `<li data-d="${i + 4}">${esc(t)}</li>`).join("")}</ul>
      </div>`;
    }
    case "outro": return `
      <div class="wr-orbits" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="wr-center">
        <p class="wr-kicker" data-d="1">${esc(s.framing.mode === "full" ? "Listening Mirror Wrapped" : s.framing.kicker)}</p>
        <h2 class="wr-title wr-title-xl" data-d="2">That was ${esc(String(s.year))}${s.framing.mode === "in_progress" || s.framing.mode === "companion" ? ", so far" : ""}.</h2>
        <div class="wr-outro-actions" data-d="3">
          <button type="button" class="wr-btn" data-wr="replay">Watch again</button>
          <button type="button" class="wr-btn is-quiet" data-wr="close">Close</button>
        </div>
        ${s.years.length > 1 ? `<p class="wr-kicker wr-other" data-d="4">Another year</p>
        <div class="wr-yearrow" data-d="5">${s.years.filter((y) => y !== s.year).map((y) => `<button type="button" class="wr-yearchip" data-wr="year" data-year="${y}">${y}</button>`).join("")}</div>` : ""}
      </div>`;
    default: return "";
  }
}

/** Plain-language label of a story, for screen readers and the progress bar. */
const STORY_LABEL = {
  intro: "Introduction", time: "Listening time", plays: "Plays", "top-artist": "Your number one", "top-artists": "Top artists",
  "top-tracks": "Top songs", "top-albums": "Top albums", discoveries: "Discoveries", "first-year": "Where it begins",
  rhythm: "Your rhythm", moments: "Your biggest month", method: "How this was made", outro: "The end",
};

/**
 * Mount Wrapped into Self.
 * @param {HTMLElement} root
 * @param {{ el: Function, esc: Function, client: { wrapped: Function, coverage: Function }, auth: { isSignedIn(): boolean, onChange(fn): () => void },
 *           artworkFor?: Function, now?: () => number, doc?: Document, base?: string, win?: Window }} deps
 */
export function mountWrapped(root, { esc, client, auth, artworkFor = () => ({}), now = () => Date.now(),
  doc = globalThis.document, base = doc?.baseURI, win = globalThis.window }) {
  let state = { phase: "idle", years: [], coverage: null, projection: null, timezone: "UTC", error: null };
  let gen = 0;
  let player = null;

  const projectionOf = (meta) => (meta ? { build_id: meta.build_id, projection_run_id: meta.projection_run_id, projection_hash: meta.projection_hash } : null);
  const today = () => localDate(now(), state.timezone);

  async function loadIndex({ fresh = false } = {}) {
    if (!auth.isSignedIn()) { state = { ...state, phase: "signed_out", years: [], coverage: null, projection: null }; draw(); return null; }
    const mine = ++gen;
    state = { ...state, phase: "loading", error: null };
    draw();
    try {
      const list = await client.wrapped(null, { fresh });
      const projection = projectionOf(list?.meta);
      const coverage = await client.coverage({ fresh, projection });
      if (mine !== gen) return null;
      state = { phase: "ready", years: (list?.years || []).map(Number).filter(Number.isInteger), coverage, projection,
        timezone: list?.meta?.timezone || "UTC", error: null };
    } catch (e) {
      if (mine !== gen) return null;
      state = { ...state, phase: "error", error: e?.code || "error", years: [], coverage: null, projection: null };
    }
    draw();
    return mine;
  }

  /** The deck for a year, from the SAME projection as the index (re-reading everything once if it changed). */
  async function deckFor(year) {
    const superseded = () => Object.assign(new Error("superseded"), { code: "superseded" });
    let mine = gen;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await client.wrapped(year, { projection: state.projection });
      } catch (e) {
        if (e?.code !== "projection_mismatch" || attempt > 0) throw e;
        // The statistics changed since the list was read: start again from the new projection.
        const next = await loadIndex({ fresh: true });
        if (!next || next !== gen) throw superseded();
        mine = next;
        continue;
      }
      // A session change (or a newer index) while this was in flight: drop it.
      if (mine !== gen || state.phase !== "ready") throw superseded();
      return buildWrapped({ year, doc: res?.wrapped, coverage: state.coverage, years: state.years, today: today() });
    }
    return null;
  }

  function draw() {
    const signedIn = auth.isSignedIn();
    let body = "";
    if (!signedIn || state.phase === "signed_out") {
      body = `<p class="wr-entry-msg">${esc(errorText("signed_out"))}</p>`;
    } else if (state.phase === "loading" || state.phase === "idle") {
      body = `<div class="wr-entry-years is-loading" aria-busy="true">${"<span class='wr-entry-ghost'></span>".repeat(3)}</div>`;
    } else if (state.phase === "error") {
      body = `<p class="wr-entry-msg">${esc(errorText(state.error))}</p>
        ${["projection_not_ready", "no_active_build", "signed_out", "not_owner"].includes(state.error) ? "" : `<button type="button" class="wr-btn is-quiet" data-wr="retry">Try again</button>`}`;
    } else if (!state.years.length) {
      body = `<p class="wr-entry-msg">No year has counted plays yet. Your Wrapped appears with your first statistics.</p>`;
    } else {
      const t = today();
      const chips = yearChips(state.years, t);
      body = `<div class="wr-entry-years">${chips.map((c, i) => `
        <button type="button" class="wr-entry-year${i === 0 ? " is-latest" : ""}" data-wr="open" data-year="${c.year}" style="${(() => { const a = aura(`year ${c.year}`); return `--h:${a.hue};--h2:${a.hue2};--a:${a.angle}deg`; })()}">
          <span class="wr-entry-num">${c.year}</span>
          <span class="wr-entry-tag">${c.inProgress ? "So far" : "Wrapped"}</span>
        </button>`).join("")}</div>
        ${companionOnlyVault(state.coverage) ? `<p class="wr-entry-note">Recorded by Companion on your phone, so far. Your earlier listening isn't in the vault yet, so this isn't your complete history.</p>` : ""}`;
    }
    root.innerHTML = `
      <div class="wr-entry">
        <p class="wr-entry-kicker">Wrapped</p>
        <h2 class="wr-entry-title" id="wrapped-heading">Your years in music</h2>
        ${body}
      </div>`;
  }

  async function open(year, trigger) {
    if (player) player.close({ restore: false });
    const shell = createPlayer({ esc, doc, win, year, artworkFor, base,
      onClose: (restore) => { if (player === shell) player = null; if (restore) trigger?.focus?.({ preventScroll: true }); },
      onYear: (y) => open(y, trigger) });
    player = shell;
    try {
      const deck = await deckFor(year);
      if (player !== shell) return;
      if (!deck?.available) { shell.fail("This year has no Wrapped yet."); return; }
      shell.play(deck);
    } catch (e) {
      if (player === shell) shell.fail(errorText(e?.code));
    }
  }

  root.addEventListener("click", (ev) => {
    const b = ev.target?.closest?.("[data-wr]");
    if (!b) return;
    if (b.dataset.wr === "open") void open(Number(b.dataset.year), b);
    if (b.dataset.wr === "retry") void loadIndex({ fresh: true });
  });

  // Any session change: close, forget everything, start again.
  const off = auth.onChange(() => {
    gen++;
    player?.close({ restore: false });
    player = null;
    state = { phase: "idle", years: [], coverage: null, projection: null, timezone: "UTC", error: null };
    void loadIndex();
  });

  void loadIndex();
  return {
    refresh: () => loadIndex({ fresh: true }),
    open: (year) => open(year, null),
    /** The story deck for a year (no player): what open() would show. */
    deck: (year) => deckFor(year),
    get state() { return { phase: state.phase, years: [...state.years], open: !!player }; },
    dispose() { off?.(); gen++; player?.close({ restore: false }); player = null; },
  };
}

// ---------------------------------------------------------------------------
// The full-screen player
// ---------------------------------------------------------------------------
function createPlayer({ esc, doc, win, year, artworkFor, base, onClose, onYear }) {
  const reduced = !!win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const node = doc.createElement("div");
  node.className = "wr-player is-loading";
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-modal", "true");
  node.setAttribute("aria-label", `Wrapped ${year}`);
  node.tabIndex = -1;
  node.innerHTML = `
    <div class="wr-bg" aria-hidden="true"></div>
    <div class="wr-bars" aria-hidden="true"></div>
    <div class="wr-top">
      <span class="wr-top-year">${esc(String(year))}</span>
      <span class="wr-top-label" aria-live="polite"></span>
      <button type="button" class="wr-icon" data-wr="pause" aria-label="Pause"><span class="wr-i-pause"></span></button>
      <button type="button" class="wr-icon" data-wr="close" aria-label="Close Wrapped"><span class="wr-i-close"></span></button>
    </div>
    <div class="wr-stage"><div class="wr-loader" aria-label="Loading"><i></i><i></i><i></i></div></div>
    <button type="button" class="wr-tap wr-tap-prev" data-wr="prev" aria-label="Previous story"></button>
    <button type="button" class="wr-tap wr-tap-next" data-wr="next" aria-label="Next story"></button>`;
  doc.body.appendChild(node);
  doc.documentElement.classList.add("wr-open");
  node.focus({ preventScroll: true });

  let deck = null, index = 0, paused = false, held = false, closed = false;
  let timer = null, startedAt = 0, remaining = STORY_MS, raf = 0;
  const bars = node.querySelector(".wr-bars");
  const stage = node.querySelector(".wr-stage");
  const label = node.querySelector(".wr-top-label");
  const pauseBtn = node.querySelector('[data-wr="pause"]');

  // "Back" closes the player (the entry carries no data).
  let pushed = false;
  try { win?.history?.pushState?.({ wrapped: true }, ""); pushed = true; } catch { /* ignore */ }
  const onPop = () => close({ fromHistory: true });
  win?.addEventListener?.("popstate", onPop);

  function schedule() {
    clearTimeout(timer);
    if (reduced || paused || held || !deck || index >= deck.stories.length - 1) return;
    startedAt = Date.now();
    timer = setTimeout(() => go(index + 1), remaining);
  }
  function setPaused(p) {
    if (p && !paused) remaining = Math.max(0, remaining - (Date.now() - startedAt));
    paused = p;
    node.classList.toggle("is-paused", paused || held);
    pauseBtn.setAttribute("aria-label", paused ? "Play" : "Pause");
    pauseBtn.firstElementChild.className = paused ? "wr-i-play" : "wr-i-pause";
    schedule();
  }
  function hold(h) {
    if (h === held) return;
    if (h) remaining = Math.max(0, remaining - (Date.now() - startedAt));
    held = h;
    node.classList.toggle("is-paused", paused || held);
    schedule();
  }

  function countUp(scope) {
    cancelAnimationFrame(raf);
    const els = [...scope.querySelectorAll("[data-count]")];
    if (reduced || !els.length) return;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 1400);
      const e = 1 - Math.pow(1 - k, 4);
      for (const x of els) x.textContent = fmt(Number(x.dataset.count) * e);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  function go(i) {
    if (!deck || closed) return;
    const n = deck.stories.length;
    const next = Math.max(0, Math.min(n - 1, i));
    const dir = next >= index ? "fwd" : "back";
    index = next;
    const s = deck.stories[index];
    [...bars.children].forEach((b, k) => { b.className = k < index ? "is-done" : k === index ? "is-now" : ""; });
    bars.style.setProperty("--dur", `${STORY_MS}ms`);
    // Restart the current bar's fill.
    const now = bars.children[index];
    if (now) { now.className = ""; void now.offsetWidth; now.className = "is-now"; }
    const old = stage.querySelector(".wr-story.is-in");
    if (old) { old.classList.remove("is-in"); old.classList.add(dir === "fwd" ? "is-out" : "is-out-back"); setTimeout(() => old.remove(), reduced ? 0 : 520); }
    const story = doc.createElement("article");
    story.className = `wr-story wr-s-${s.id} wr-mode-${deck.framing.mode} ${dir === "back" ? "from-back" : ""}`;
    story.setAttribute("aria-roledescription", "story");
    story.setAttribute("aria-label", `${STORY_LABEL[s.id] || ""}, ${index + 1} of ${n}`);
    story.innerHTML = storyHTML(s, { esc, artworkFor, base });
    stage.appendChild(story);
    node.dataset.story = s.id;
    label.textContent = `${STORY_LABEL[s.id] || ""} · ${index + 1} of ${n}`;
    void story.offsetWidth;
    story.classList.add("is-in");
    countUp(story);
    remaining = STORY_MS;
    schedule();
  }

  function play(d) {
    if (closed) return;
    deck = d;
    node.classList.remove("is-loading");
    node.classList.add(`wr-mode-${d.framing.mode}`);
    const a = aura(`year ${d.year}`);
    node.style.setProperty("--h", a.hue);
    node.style.setProperty("--h2", a.hue2);
    bars.innerHTML = d.stories.map(() => "<span><i></i></span>").join("");
    stage.innerHTML = "";
    go(0);
  }

  function fail(text) {
    if (closed) return;
    node.classList.remove("is-loading");
    stage.innerHTML = `<article class="wr-story wr-s-error is-in"><div class="wr-center"><p class="wr-kicker">Wrapped ${esc(String(year))}</p>
      <h2 class="wr-title">${esc(text)}</h2><div class="wr-outro-actions"><button type="button" class="wr-btn is-quiet" data-wr="close">Close</button></div></div></article>`;
  }

  function close({ restore = true, fromHistory = false } = {}) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    win?.removeEventListener?.("popstate", onPop);
    doc.removeEventListener("keydown", onKey, true);
    doc.removeEventListener("visibilitychange", onVis);
    if (pushed && !fromHistory) { try { win.history.back(); } catch { /* ignore */ } }
    node.classList.add("is-closing");
    doc.documentElement.classList.remove("wr-open");
    setTimeout(() => node.remove(), reduced ? 0 : 280);
    deck = null;
    onClose?.(restore);
  }

  // ---- input -------------------------------------------------------------
  node.addEventListener("click", (ev) => {
    const b = ev.target?.closest?.("[data-wr]");
    if (!b || suppressClick) { suppressClick = false; return; }
    const act = b.dataset.wr;
    if (act === "close") close();
    else if (act === "pause") setPaused(!paused);
    else if (act === "next") { if (deck && index >= deck.stories.length - 1) return; go(index + 1); }
    else if (act === "prev") go(index - 1);
    else if (act === "replay") go(0);
    else if (act === "year") { const y = Number(b.dataset.year); close({ restore: false }); onYear?.(y); }
  });
  function onKey(ev) {
    if (closed) return;
    if (ev.key === "Escape") { ev.preventDefault(); close(); }
    else if (ev.key === "ArrowRight") { ev.preventDefault(); go(index + 1); }
    else if (ev.key === "ArrowLeft") { ev.preventDefault(); go(index - 1); }
    else if (ev.key === " " && ev.target === node) { ev.preventDefault(); setPaused(!paused); }
    else if (ev.key === "Tab") {
      // Keep focus inside the dialog.
      const f = [...node.querySelectorAll("button")].filter((b) => b.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f.at(-1);
      if (ev.shiftKey && doc.activeElement === first) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && doc.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  }
  doc.addEventListener("keydown", onKey, true);
  const onVis = () => hold(doc.visibilityState === "hidden");
  doc.addEventListener("visibilitychange", onVis);

  // Press and hold pauses; a swipe down closes; a sideways swipe navigates.
  let down = null, holdTimer = null, suppressClick = false;
  node.addEventListener("pointerdown", (ev) => {
    if (ev.target?.closest?.(".wr-top, .wr-btn, .wr-yearchip")) return;
    down = { x: ev.clientX, y: ev.clientY, t: Date.now() };
    holdTimer = setTimeout(() => hold(true), 220);
  });
  const release = (ev) => {
    clearTimeout(holdTimer);
    if (!down) return;
    const dx = ev.clientX - down.x, dy = ev.clientY - down.y, dt = Date.now() - down.t;
    const wasHeld = held;
    down = null;
    hold(false);
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) { suppressClick = true; close(); return; }
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) { suppressClick = true; go(index + (dx < 0 ? 1 : -1)); return; }
    if (wasHeld || dt > 260) suppressClick = true;   // a hold is not a tap
  };
  node.addEventListener("pointerup", release);
  node.addEventListener("pointercancel", () => { clearTimeout(holdTimer); down = null; hold(false); });

  return { play, fail, close, get index() { return index; } };
}

export { SOURCE_NAME };
