// Recently Played reads the owner's observations through the uncached history RPC.
// Rows and filter state are in memory only. Artwork can use bundled public assets only.
const RECENT_LIMIT = 8;
const FULL_LIMIT = 50;
const MAX_SCAN_PAGES = 5;

// The vault retains raw observations; the music history presents counted plays.
// A pending observation uses the same provisional q1 rule until a build decides.
export function isMusicPlay(item) {
  if (item?.content !== "music" || item.skipped === true) return false;
  const state = item.canonical?.state;
  const q = state === "listen" ? item.canonical.qualification
    : state === "pending" ? item.provisional : null;
  return q === "qualified" || q === "source_asserted";
}

/** Plays that go together when one is marked "Not music": same source, same artist (or track, with no artist). */
export function notMusicKey(item) {
  const norm = (v) => String(v ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const who = norm(item?.artist);
  return `${item?.source || ""}\u0000${who ? `a:${who}` : `t:${norm(item?.track)}`}`;
}

export const SOURCE_LABEL = Object.freeze({
  companion: "Companion",
  spotify_extended: "Spotify history",
  lastfm_export: "Imported history",
  manual: "Manual",
});

const ERROR_TEXT = {
  signed_out: "Sign in to the vault in Settings to see your listening history.",
  superseded: "Your session changed. Try again.",
  unauthorized: "The session expired. Sign in again in Settings.",
  not_owner: "This account is not the vault owner.",
  network: "No connection. Try again when you're online.",
  timeout: "No answer in time. Try again.",
  bad_range: "Pick a start date on or before the end date (2000–2100).",
  bad_cursor: "The list changed. Refresh to see the newest plays.",
};

export function deviceTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** A catalogue cover the app looked up: https on Apple's artwork hosts or the Cover Art Archive only. */
export function isCatalogueCover(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && !u.username && !u.password && !u.port
      && (/^is\d{1,2}-ssl\.mzstatic\.com$/.test(u.hostname) || u.hostname === "coverartarchive.org");
  } catch { return false; }
}

/** Resolve only raster images under this installation's bundled assets directory. */
export function isLocalImage(url, base) {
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

export function groupByDay(items) {
  const groups = [];
  for (const item of items) {
    let group = groups.at(-1);
    if (group?.day !== item.day) { group = { day: item.day, items: [] }; groups.push(group); }
    group.items.push(item);
  }
  return groups;
}

const DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

export function dayTitle(day, tz, now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: tz }).formatToParts(now);
  const value = (type) => parts.find((part) => part.type === type).value;
  const today = `${value("year")}-${value("month")}-${value("day")}`;
  if (day === today) return "Today";
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return day === yesterday ? "Yesterday" : DAY_FMT.format(new Date(`${day}T00:00:00Z`));
}

export function mountListeningHistory(root, { el, esc, client, auth, artworkFor = () => ({}), coverFor = null, playSong = null, timezone = deviceTimeZone(), now = () => Date.now(),
  doc = globalThis.document, base = doc?.baseURI }) {
  let tz = timezone;
  let items = [];
  let next = null;
  let full = false;
  let filters = { source: null, from: null, to: null };
  let loading = false;
  let message = "";
  let gen = 0;
  let tidy = false;           // "Not music" buttons shown (full history only)
  let confirmKey = null;      // the group waiting for a second tap
  let undo = null;            // { label, decisions: number[], items }
  let busy = false;

  const filtered = () => !!(filters.source || filters.from || filters.to);
  const reset = () => { gen++; items = []; next = null; message = ""; loading = false; confirmKey = null; };

  async function load({ more = false, focus } = {}) {
    if (!auth.isSignedIn()) { reset(); draw(); return; }
    if (more && (!full || !next || loading)) return;
    const mine = ++gen;
    loading = true; message = ""; draw(focus);
    try {
      const limit = full ? FULL_LIMIT : RECENT_LIMIT;
      let cursor = more ? next : null;
      const visible = [];
      const seen = new Set(more ? items.map((it) => it.id) : []);
      for (let scan = 0; scan < MAX_SCAN_PAGES; scan++) {
        const page = await client.history({
          cursor, limit: limit - visible.length,
          from: filters.from, to: filters.to, sources: filters.source ? [filters.source] : null, timezone: tz,
        });
        if (mine !== gen) return;
        const raw = page.items || [];
        for (const it of raw) {
          if (!isMusicPlay(it) || seen.has(it.id)) continue;
          seen.add(it.id); visible.push(it);
        }
        const previous = cursor;
        cursor = page.next_cursor || null;
        if (cursor === previous) cursor = null;
        if (!cursor || visible.length >= limit || raw.length === 0 || raw.every(isMusicPlay)) break;
      }
      items = more ? items.concat(visible) : visible;
      next = cursor;
    } catch (e) {
      if (mine !== gen) return;
      if (e?.code === "bad_timezone" && tz !== "UTC") { tz = "UTC"; return load(); }
      if (["superseded", "signed_out"].includes(e?.code)) reset();
      if (e?.code === "bad_cursor") next = null;
      message = ERROR_TEXT[e?.code] || "Your plays could not be read. Try again.";
    }
    loading = false;
    draw();
  }

  auth.onChange?.(() => {
    full = false;
    filters = { source: null, from: null, to: null };
    reset(); draw();
    if (auth.isSignedIn()) void load();
  });
  doc?.addEventListener?.("visibilitychange", () => {
    if (doc.visibilityState === "visible" && root.isConnected && !full && !loading && auth.isSignedIn()) void load();
  });

  function artwork(it) {
    let covers;
    try { covers = artworkFor({ artist: it.artist ?? null, album: it.album ?? null }); } catch { /* use the monogram */ }
    const local = (url) => isLocalImage(url, base) ? new URL(url, base).href : null;
    const q = catalogueQuery(it);
    const looked = q ? catalogue.get(coverKey(q)) : null;
    const cover = local(covers?.album) || (isCatalogueCover(looked) ? looked : null);
    const artist = local(covers?.artist);
    const url = cover || artist;
    const fallback = cover && artist !== cover ? artist : null;
    const letter = esc((Array.from((it.artist || it.track || "").trim())[0] || "?").toUpperCase());
    // No cover here yet: ask the app's catalogue lookup (coverFor) once per song.
    const ask = !cover && q
      ? ` data-cover-artist="${esc(q.artist)}"${q.album ? ` data-cover-album="${esc(q.album)}"` : ` data-cover-track="${esc(q.track)}"`}` : "";
    return `<span class="history-art" aria-hidden="true"${ask}><span class="history-mono">${letter}</span>${url
      ? `<img src="${esc(url)}"${fallback ? ` data-fallback="${esc(fallback)}"` : ""} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ""}</span>`;
  }

  // Covers from the public catalogues, through the injected coverFor; kept in memory only.
  const catalogue = new Map();
  const coverKey = (q) => [q.artist, q.album || "", q.track || ""].join("\u0000").toLowerCase();
  function catalogueQuery(it) {
    if (typeof coverFor !== "function" || !it.artist || !(it.album || it.track)) return null;
    return it.album ? { artist: it.artist, album: it.album } : { artist: it.artist, track: it.track };
  }
  function upgradeCovers() {
    for (const span of root.querySelectorAll?.(".history-art[data-cover-artist]") || []) {
      const d = span.dataset;
      const q = d.coverAlbum ? { artist: d.coverArtist, album: d.coverAlbum } : { artist: d.coverArtist, track: d.coverTrack };
      const key = coverKey(q);
      span.removeAttribute("data-cover-artist");
      const known = catalogue.get(key);
      const found = catalogue.has(key) && !(known instanceof Promise) ? Promise.resolve(known)
        : known || Promise.resolve().then(() => coverFor(q)).then((url) => (isCatalogueCover(url) ? url : null), () => null);
      if (!catalogue.has(key)) catalogue.set(key, found);
      found.then((url) => {
        catalogue.set(key, url);
        if (!url || !span.isConnected) return;
        const img = doc.createElement("img");
        img.alt = ""; img.decoding = "async"; img.referrerPolicy = "no-referrer";
        img.addEventListener("load", () => { if (!span.isConnected) return; span.querySelector("img")?.remove(); span.appendChild(img); });
        img.src = url;
      });
    }
  }

  function row(it, timeFormat) {
    const date = new Date(it.t);
    // A known song plays on Spotify when tapped, through the app's injected playSong.
    const playable = !tidy && typeof playSong === "function" && it.track;
    if (tidy) {
      const key = notMusicKey(it);
      const n = items.filter((x) => notMusicKey(x) === key).length;
      const asking = confirmKey === key;
      return `<li class="history-row is-tidy">
      ${artwork(it)}
      <span class="history-main">
        <span class="history-track">${esc(it.track || "Unknown track")}</span>
        <span class="history-artist">${esc(it.artist || "Unknown artist")}</span>
      </span>
      <button type="button" class="history-notmusic${asking ? " is-asking" : ""}" data-act="notmusic" data-id="${esc(String(it.id))}"${busy ? " disabled" : ""}
        aria-label="${asking ? `Confirm: hide ${n} ${n === 1 ? "play" : "plays"}` : `Not music: ${esc(it.track || "this play")}`}">${asking ? `Hide ${n}?` : "Not music"}</button>
    </li>`;
    }
    return `<li class="history-row${playable ? " is-playable" : ""}"${playable
      ? ` role="button" tabindex="0" data-play-track="${esc(it.track)}" data-play-artist="${esc(it.artist || "")}" aria-label="Play ${esc(it.track)}${it.artist ? ` by ${esc(it.artist)}` : ""} on Spotify"` : ""}>
      ${artwork(it)}
      <span class="history-main">
        <span class="history-track">${esc(it.track || "Unknown track")}</span>
        <span class="history-artist">${esc(it.artist || "Unknown artist")}</span>
      </span>
      <time class="history-time" datetime="${esc(it.t)}">${esc(timeFormat.format(date))}</time>
    </li>`;
  }

  function filterPanel(open) {
    return `<details class="history-filters"${open ? " open" : ""}>
      <summary>Filters${filtered() ? " · on" : ""}</summary>
      <form class="history-filter-form" data-history-filters>
        <label>Source <select name="source"><option value="">All sources</option>${Object.entries(SOURCE_LABEL).map(([source, label]) =>
          `<option value="${source}"${filters.source === source ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
        <label>From <input type="date" name="from" min="2000-01-01" max="2100-01-01" value="${esc(filters.from || "")}"></label>
        <label>To <input type="date" name="to" min="2000-01-01" max="2100-01-01" value="${esc(filters.to || "")}"></label>
        <button type="submit" class="life-page" data-act="apply">Apply</button>
        ${filtered() ? `<button type="button" class="life-page" data-act="clear">Clear filters</button>` : ""}
      </form>
    </details>`;
  }

  function draw(focus) {
    const active = doc?.activeElement;
    const restore = focus || (active && root.contains(active) && active.dataset?.act ? `[data-act="${active.dataset.act}"]` : null);
    const filtersOpen = root.querySelector?.(".history-filters")?.open;
    const heading = `<h2 class="section-heading history-heading" id="history-heading" tabindex="-1">${full ? "Listening history" : "Recently played"}</h2>`;
    if (!auth.isSignedIn()) {
      root.innerHTML = `${heading}<p class="history-empty">${esc(ERROR_TEXT.signed_out)}</p>`;
      return;
    }
    const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: tz });
    const today = now();
    root.innerHTML = "";
    root.appendChild(el(`<div aria-busy="${loading}">
      <div class="history-header">${heading}${full ? `<button type="button" class="life-page" data-act="recent">Back to recently played</button>` : ""}</div>
      ${full ? filterPanel(filtersOpen) : ""}
      ${full && items.length ? `<p class="history-tidy-bar">${tidy
        ? `<span>Tap a play that isn't music. Every loaded play of the same name is hidden from your music.</span> <button type="button" class="life-page" data-act="tidy-done">Done</button>`
        : `<button type="button" class="life-page" data-act="tidy">Hide plays that aren't music</button>`}</p>` : ""}
      ${undo ? `<p class="history-undo" role="status">${esc(undo.label)} <button type="button" class="life-page" data-act="undo"${busy ? " disabled" : ""}>Undo</button></p>` : ""}
      ${message ? `<p class="history-message" role="alert">${esc(message)}</p>` : ""}
      ${groupByDay(items).map((group) => `<section class="history-day">
        <h3 class="history-day-title">${esc(dayTitle(group.day, tz, today))}</h3>
        <ol class="history-list">${group.items.map((it) => row(it, timeFormat)).join("")}</ol>
      </section>`).join("")}
      ${!loading && !items.length && !message && !next ? `<p class="history-empty">${filtered() ? "No plays match these filters." : "No plays yet."}</p>` : ""}
      <div class="history-more">
        ${loading ? `<span class="life-page-label" role="status">Loading…</span>`
          : !full && (items.length || next) ? `<button type="button" class="life-page" data-act="full">View full history</button>`
          : full && next ? `<button type="button" class="life-page" data-act="more">Load more</button>`
          : message ? `<button type="button" class="life-page" data-act="refresh">Refresh</button>` : ""}
      </div>
    </div>`));
    upgradeCovers();
    if (restore) (root.querySelector?.(restore) || root.querySelector?.("#history-heading"))?.focus({ preventScroll: !focus });
  }

  root.addEventListener("error", (ev) => {
    const img = ev.target;
    if (!img.matches?.(".history-art img")) return;
    const fallback = img.dataset.fallback;
    delete img.dataset.fallback;
    if (isLocalImage(fallback, base)) img.src = new URL(fallback, base).href;
    else img.remove();
  }, true);

  const playRow = (ev) => {
    const r = ev.target.closest?.(".history-row[data-play-track]");
    if (!r || !root.contains(r) || typeof playSong !== "function") return false;
    playSong(r.dataset.playTrack, r.dataset.playArtist);
    return true;
  };
  root.addEventListener("keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches?.(".history-row[data-play-track]")) { ev.preventDefault(); playRow(ev); }
  });
  root.addEventListener("click", (ev) => {
    if (playRow(ev)) return;
    const button = ev.target.closest?.("button[data-act]");
    if (!button || !root.contains(button)) return;
    const act = button.dataset.act;
    if (act === "tidy" || act === "tidy-done") { tidy = act === "tidy"; confirmKey = null; draw(`[data-act="${tidy ? "tidy-done" : "tidy"}"]`); return; }
    if (act === "notmusic") { void notMusic(Number(button.dataset.id)); return; }
    if (act === "undo") { void undoNotMusic(); return; }
    if (act === "full" || act === "recent") {
      full = act === "full"; tidy = false; undo = null;
      filters = { source: null, from: null, to: null };
      reset(); void load({ focus: "#history-heading" });
    } else if (act === "more") void load({ more: true });
    else if (act === "refresh") { reset(); void load(); }
    else if (act === "clear") { filters = { source: null, from: null, to: null }; reset(); void load(); }
  });
  root.addEventListener("submit", (ev) => {
    if (!full || !ev.target.matches?.("[data-history-filters]")) return;
    ev.preventDefault();
    const { source, from, to } = ev.target.elements;
    if (from.value && to.value && from.value > to.value) {
      to.setCustomValidity(ERROR_TEXT.bad_range);
      to.reportValidity();
      return;
    }
    filters = { source: Object.hasOwn(SOURCE_LABEL, source.value) ? source.value : null, from: from.value || null, to: to.value || null };
    reset(); void load();
  });
  root.addEventListener("input", (ev) => {
    if (ev.target.type === "date") ev.target.form?.elements.to.setCustomValidity("");
  });

  // First tap asks, second tap hides every loaded play of the group. The raw
  // observations stay in the vault; an exclusion decision leaves them out of
  // the music, and Undo revokes it.
  async function notMusic(id) {
    const it = items.find((x) => x.id === id);
    if (!it || busy) return;
    const key = notMusicKey(it);
    if (confirmKey !== key) { confirmKey = key; draw(`[data-act="notmusic"][data-id="${id}"]`); return; }
    const group = items.filter((x) => notMusicKey(x) === key);
    if (typeof client.excludePlay !== "function") return;
    busy = true; confirmKey = null; message = ""; draw();
    const decisions = [], hidden = [];
    try {
      for (const x of group) {
        const r = await client.excludePlay(x.id);
        if (Number.isSafeInteger(r?.decision_id)) decisions.push(r.decision_id);
        hidden.push(x);
      }
    } catch (e) {
      message = ERROR_TEXT[e?.code] || "Those plays could not be hidden. Try again.";
    }
    busy = false;
    if (hidden.length) {
      const ids = new Set(hidden.map((x) => x.id));
      items = items.filter((x) => !ids.has(x.id));
      const name = it.artist || it.track || "this";
      undo = { label: `Hid ${hidden.length} ${hidden.length === 1 ? "play" : "plays"} of ${name}. Your totals update within the hour.`, decisions, items: hidden };
    }
    draw(undo ? '[data-act="undo"]' : null);
  }

  async function undoNotMusic() {
    if (!undo || busy || typeof client.restorePlay !== "function") return;
    busy = true; message = ""; draw();
    const left = [];
    for (const d of undo.decisions) {
      try { await client.restorePlay(d); } catch (e) { if (e?.code !== "decision_not_found") left.push(d); }
    }
    busy = false;
    if (left.length) { undo = { ...undo, decisions: left }; message = "Some plays could not be restored. Try again."; draw(); return; }
    undo = null;
    reset(); void load();
  }

  draw();
  void load();
  return {
    refresh: () => { reset(); return load(); },
    get loaded() { return items.length; },
  };
}
