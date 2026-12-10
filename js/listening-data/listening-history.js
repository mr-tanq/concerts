// listening-history.js — LDE.6c "Listening history" in Self (owner signed in
// to the vault). Shows what the vault holds play by play, newest first,
// grouped by local day, straight from the raw observations: a play the
// Companion uploaded a moment ago is here on the next read, with no rebuild
// and no projection.
//
// Raw versus canonical, always labelled:
//   * every row is a raw observation (what a source recorded);
//   * "Not yet reconciled" — the active build has not processed it; its
//     qualification is the q1 rule applied live ("likely");
//   * "Canonical listen" — the active build made it a listen; its
//     qualification is the build's.
//
// Privacy: requests go through the reviewed owner client (owner session,
// no-store, nothing cached for history); state lives in this closure only
// and is dropped on sign-out or a change of owner. Nothing is written to
// storage or logged.
//
// Artwork never leaves the site: a row shows an image only when the
// caller's artworkFor() returns one HOSTED ON THIS SITE (same origin as the
// page); anything else, including image URLs the public snapshot already
// publishes on third-party CDNs, is refused and a local monogram is drawn.
// So reading the history never makes a third-party request, and no
// track, artist or album from the vault is ever looked up anywhere.
//
// Day totals are RAW observations with PROVISIONAL qualifications, not
// reconciled listening statistics, and are labelled so. Unmeasured time is
// shown as "not measured", never as zero.

const PAGE = 50;

export const SOURCE_LABEL = Object.freeze({
  companion: "Companion",
  spotify_extended: "Spotify history",
  lastfm_export: "Last.fm",
  manual: "Manual",
});
const APP_LABEL = { spotify_android: "Spotify", youtube_music_android: "YouTube Music", youtube_android: "YouTube" };

const ERROR_TEXT = {
  signed_out: "Sign in to the vault in Settings to see your listening history.",
  superseded: "The session changed. Showing nothing from the previous session.",
  unauthorized: "The session expired. Sign in again in Settings.",
  not_owner: "This account is not the vault owner.",
  network: "No connection. Your history stays on the server.",
  timeout: "No answer in time. Try again.",
  bad_range: "Pick a start date on or before the end date (2000–2100).",
  bad_timezone: "This device's time zone is not recognised; showing UTC.",
  bad_cursor: "The list changed. Start again from the newest play.",
};

/** The browser's IANA time zone, or UTC. */
export function deviceTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** "3:05" / "1:02:03" from milliseconds; null when not measured. */
export function clock(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** "2 h 14 min" / "48 min" / "under a minute" for measured time; null when nothing was measured. */
export function spoken(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  const min = Math.round(ms / 60000);
  if (min < 1) return ms > 0 ? "under a minute" : "0 min";
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${min} min`;
}

/**
 * What a row's status line says. The canonical qualification wins when the
 * active build has made the play a listen; otherwise the provisional one,
 * worded as such ("likely").
 * @returns {{ text: string, tone: "counted"|"short"|"unknown"|"asserted"|"excluded", canonical: string }}
 */
export function describe(item) {
  const c = item.canonical || { state: "pending" };
  const settled = c.state === "listen";
  const q = settled ? c.qualification : item.provisional;
  let text, tone;
  if (c.state === "excluded") { text = "Excluded by you"; tone = "excluded"; }
  else if (q === "qualified") { text = settled ? "Qualified" : "Likely qualified"; tone = "counted"; }
  else if (q === "not_qualified") { text = item.skipped === true ? "Skipped" : settled ? "Short play" : "Likely short play"; tone = "short"; }
  else if (q === "source_asserted") { text = "Scrobbled (time not measured)"; tone = "asserted"; }
  else { text = "Undetermined length"; tone = "unknown"; }
  if (item.skipped === true && tone === "counted") text += " · skipped late";
  const canonical = {
    pending: "Not yet reconciled",
    listen: (c.flags & 2) ? "Canonical · confirmed duplicate" : (c.flags & 1) ? "Canonical · possible duplicate" : "Canonical listen",
    evidence: "Supports another listen",
    excluded: "Excluded",
    not_counted: item.content && item.content !== "music" ? `Reconciled · ${item.content}, not counted` : "Reconciled · not counted",
  }[c.state] || "Not yet reconciled";
  return { text, tone, canonical };
}

/**
 * A day's total as words. Always says it is raw and provisional; measured
 * time is only what was measured, and plays without a measurement are
 * named, never folded into a zero.
 */
export function dayTotalText(t) {
  if (!t) return "";
  const n = (k) => (Number.isFinite(t[k]) ? t[k] : 0);
  const raw = n("raw_plays");
  const measured = spoken(t.measured_ms);
  const unmeasured = n("unmeasured_plays");
  const time = n("measured_plays") === 0 || measured === null
    ? "time not measured"
    : `${measured} measured${unmeasured ? ` (${unmeasured} not measured)` : ""}`;
  const parts = [`${raw} raw play${raw === 1 ? "" : "s"}`, time,
    `${n("provisional_qualified")} likely qualified`,
    n("provisional_skipped_or_short") ? `${n("provisional_skipped_or_short")} skipped or short` : null,
    n("provisional_source_asserted") ? `${n("provisional_source_asserted")} scrobbled` : null,
    n("provisional_indeterminate") ? `${n("provisional_indeterminate")} undetermined` : null];
  return parts.filter(Boolean).join(" · ");
}

/** True only for an image URL on this site's own origin (no third party ever). */
export function isLocalImage(url, origin) {
  if (typeof url !== "string" || !url || !origin || url.length > 2048) return false;
  if (/^\s*(data|blob|javascript):/i.test(url) || url.startsWith("//")) return false;
  try {
    const u = new URL(url, `${origin}/`);
    return u.origin === origin && (u.protocol === "https:" || u.protocol === "http:");
  } catch { return false; }
}

/** Group items (already newest first) into local days, attaching the server's whole-day totals. */
export function groupByDay(items, days) {
  const totals = new Map((days || []).map((d) => [d.day, d]));
  const out = [];
  for (const it of items) {
    let g = out[out.length - 1];
    if (!g || g.day !== it.day) { g = { day: it.day, items: [], total: totals.get(it.day) || null }; out.push(g); }
    g.items.push(it);
  }
  return out;
}

const DAY_FMT = () => new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const TIME_FMT = (tz) => new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", timeZone: tz });
const WHEN_FMT = (tz) => new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: tz });

/** A YYYY-MM-DD local date as words (the date is already local: format it as UTC midnight). */
export function dayTitle(day, tz, now = Date.now()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now));
  const yesterday = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now - 86_400_000));
  if (day === today) return "Today";
  if (day === yesterday) return "Yesterday";
  return DAY_FMT(tz).format(new Date(`${day}T00:00:00Z`));
}

/**
 * @param {HTMLElement} root
 * @param {{ el, esc, client: { history: Function }, auth: { isSignedIn: Function, onChange?: Function },
 *           artworkFor?: (q: { artist: string|null, album: string|null }) => string|null,
 *           timezone?: string, now?: () => number, doc?: Document, origin?: string|null }} deps
 *   artworkFor may suggest an image; only one hosted on `origin` is ever shown.
 */
export function mountListeningHistory(root, { el, esc, client, auth, artworkFor = () => null, timezone = deviceTimeZone(), now = () => Date.now(),
  doc = globalThis.document, origin = globalThis.location?.origin || null }) {
  let tz = timezone;
  let items = [];
  let days = [];
  let meta = null;
  let next = null;
  let filters = { source: null, from: null, to: null };
  let loading = false;
  let message = "";
  let gen = 0;            // bumps on every reset: late answers to an older query are dropped

  const reset = () => { gen++; items = []; days = []; meta = null; next = null; message = ""; loading = false; };

  async function load({ more = false } = {}) {
    if (!auth.isSignedIn()) { reset(); draw(); return; }
    if (more && !next) return;
    if (!more) { gen++; next = null; }
    const mine = gen;
    loading = true; message = ""; draw();
    try {
      const page = await client.history({
        cursor: more ? next : null, limit: PAGE, from: filters.from, to: filters.to,
        sources: filters.source ? [filters.source] : null, timezone: tz,
      });
      if (mine !== gen) return;
      items = more ? items.concat(page.items || []) : (page.items || []);
      // Whole-day totals: a later page may carry a day the previous one started.
      const merged = new Map(days.map((d) => [d.day, d]));
      if (!more) merged.clear();
      for (const d of page.days || []) merged.set(d.day, d);
      days = [...merged.values()];
      meta = page.meta || null;
      next = page.next_cursor || null;
    } catch (e) {
      if (mine !== gen) return;
      if (e?.code === "bad_timezone" && tz !== "UTC") { tz = "UTC"; loading = false; return load(); }
      if (e?.code === "bad_cursor") { next = null; }
      if (e?.code === "superseded" || e?.code === "signed_out") { items = []; days = []; meta = null; next = null; }
      message = ERROR_TEXT[e?.code] || "The history could not be read. Try again.";
    }
    loading = false;
    draw();
  }

  // Session isolation: nothing from one session survives into the next.
  auth.onChange?.(() => { reset(); draw(); if (auth.isSignedIn()) void load(); });
  // Back to the tab: the newest plays (a phone may have synced meanwhile).
  doc?.addEventListener?.("visibilitychange", () => {
    if (doc.visibilityState === "visible" && auth.isSignedIn() && root.isConnected && !loading) void load();
  });

  function artwork(it) {
    let url = null;
    try { url = artworkFor({ artist: it.artist ?? null, album: it.album ?? null }); } catch { url = null; }
    const letter = esc(((it.artist || it.track || "?").trim()[0] || "?").toUpperCase());
    if (isLocalImage(url, origin)) {
      return `<span class="history-art"><img src="${esc(new URL(url, `${origin}/`).href)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"><span class="history-mono" aria-hidden="true">${letter}</span></span>`;
    }
    return `<span class="history-art"><span class="history-mono" aria-hidden="true">${letter}</span></span>`;
  }

  function row(it) {
    const d = describe(it);
    const time = TIME_FMT(tz).format(new Date(it.t));
    const played = clock(it.ms_played);
    const length = clock(it.duration_ms);
    const measure = played ? (length ? `${played} of ${length}` : played) : "not measured";
    const source = SOURCE_LABEL[it.source] || it.source;
    const via = it.app ? `${source} · ${APP_LABEL[it.app] || it.app}` : source;
    const extra = [it.content && it.content !== "music" ? it.content : null,
      it.private_session === true ? "private session" : null, it.offline === true ? "offline" : null].filter(Boolean);
    return `<li class="history-row is-${d.tone}${it.canonical?.state === "pending" ? " is-pending" : ""}">
      ${artwork(it)}
      <span class="history-main">
        <span class="history-track">${esc(it.track || "Unknown track")}</span>
        <span class="history-artist">${esc(it.artist || "Unknown artist")}${it.album ? ` <span class="history-album">· ${esc(it.album)}</span>` : ""}</span>
        <span class="history-tags"><span class="history-q">${esc(d.text)}</span><span>${esc(via)}</span>${extra.map((x) => `<span>${esc(x)}</span>`).join("")}<span class="history-canon">${esc(d.canonical)}</span></span>
      </span>
      <span class="history-facts"><time datetime="${esc(it.t)}">${esc(time)}</time><span>${esc(measure)}</span></span>
    </li>`;
  }

  function header() {
    const sync = meta?.latest_sync_at ? WHEN_FMT(tz).format(new Date(meta.latest_sync_at)) : null;
    const pending = meta?.unreconciled_plays || 0;
    const sources = meta?.sources || [];
    const chips = [[null, "All"], ...sources.map((s) => [s, SOURCE_LABEL[s] || s])];
    return `
      <div class="section-heading" id="history-heading">Listening history</div>
      <div class="history-wrap">
        <p class="history-status" role="status">
          ${sync ? `Last Companion sync ${esc(sync)}` : "No Companion sync yet"}
          ${meta ? ` · ${pending ? `${pending.toLocaleString()} play${pending === 1 ? "" : "s"} not yet reconciled` : "everything reconciled"}` : ""}
        </p>
        <div class="history-filters" role="group" aria-label="Source">
          ${chips.map(([s, label]) => `<button type="button" class="life-mode" data-source="${esc(s || "")}" aria-pressed="${filters.source === s}">${esc(label)}</button>`).join("")}
        </div>
        <div class="history-range">
          <label>From <input type="date" data-range="from" min="2000-01-01" max="2100-01-01" value="${esc(filters.from || "")}"></label>
          <label>To <input type="date" data-range="to" min="2000-01-01" max="2100-01-01" value="${esc(filters.to || "")}"></label>
          ${filters.from || filters.to ? `<button type="button" class="life-page" data-act="clear">Clear dates</button>` : ""}
          <button type="button" class="life-page" data-act="refresh"${loading ? " disabled" : ""}>Refresh</button>
        </div>
      </div>`;
  }

  function draw() {
    if (!root) return;
    if (!auth.isSignedIn()) {
      root.innerHTML = `<div class="section-heading">Listening history</div>
        <p class="history-empty">${esc(ERROR_TEXT.signed_out)}</p>`;
      return;
    }
    const groups = groupByDay(items, days);
    root.innerHTML = "";
    root.appendChild(el(`<div>
      ${header()}
      ${message ? `<p class="history-message" role="alert">${esc(message)}</p>` : ""}
      ${groups.map((g) => {
        const sum = dayTotalText(g.total);
        return `<section class="history-day" aria-label="${esc(g.day)}">
          <h3 class="history-day-title">${esc(dayTitle(g.day, tz, now()))}</h3>
          ${sum ? `<p class="history-day-total"><span class="history-day-basis">Raw plays, provisional · not reconciled statistics</span><br>${esc(sum)}</p>` : ""}
          <ol class="history-list">${g.items.map(row).join("")}</ol>
        </section>`;
      }).join("")}
      ${!loading && !items.length && !message ? `<p class="history-empty">${filters.source || filters.from || filters.to ? "No plays match these filters." : "No plays in the vault yet."}</p>` : ""}
      <div class="history-more">
        ${loading ? `<span class="life-page-label">Loading…</span>` : next ? `<button type="button" class="life-page" data-act="more">Load more</button>` : items.length ? `<span class="life-page-label">The beginning of your history${filters.source || filters.from || filters.to ? " for these filters" : ""}</span>` : ""}
      </div>
      <details class="life-method">
        <summary>Raw plays and canonical listens</summary>
        <p>Every row is a raw play exactly as a source recorded it. New uploads appear here at once.</p>
        <p><b>Not yet reconciled</b>: the vault has the play but has not rebuilt since. Its status is the qualification rule applied now ("likely"), and it is not counted in your statistics yet.</p>
        <p><b>Canonical listen</b>: the current build reconciled the play; its status is the build's. Qualified plays count; skipped and short plays are kept and shown, never counted.</p>
        <p><b>Day totals</b> count raw plays for the whole day and the chosen source, with the qualification rule applied now. They are not your listening statistics: duplicates and the same play seen by two sources are still in them, and nothing here has been reconciled. Time is measured time only; plays without a measurement (scrobbles, for example) are listed as not measured, never counted as zero.</p>
        <p>Artwork is shown only when this site hosts it; otherwise a letter stands in, so reading your history never contacts another service. Times are in ${esc(tz)}.</p>
      </details>
    </div>`));
    // A broken image leaves the monogram underneath.
    for (const img of root.querySelectorAll?.(".history-art img") || []) img.addEventListener("error", () => img.remove(), { once: true });
  }

  root.addEventListener("click", (ev) => {
    const b = ev.target.closest?.("button");
    if (!b || !root.contains(b)) return;
    if (b.dataset.source !== undefined) {
      filters = { ...filters, source: b.dataset.source || null };
      reset(); void load();
    } else if (b.dataset.act === "more") void load({ more: true });
    else if (b.dataset.act === "refresh") { reset(); void load(); }
    else if (b.dataset.act === "clear") { filters = { ...filters, from: null, to: null }; reset(); void load(); }
  });
  root.addEventListener("change", (ev) => {
    const input = ev.target;
    if (!input?.dataset?.range) return;
    const v = /^\d{4}-\d{2}-\d{2}$/.test(input.value) ? input.value : null;
    filters = { ...filters, [input.dataset.range]: v };
    if (filters.from && filters.to && filters.from > filters.to) { message = ERROR_TEXT.bad_range; draw(); return; }
    reset(); void load();
  });

  draw();
  void load();
  return {
    refresh: () => { reset(); return load(); },
    /** Test and diagnostics only: counts, never content. */
    get loaded() { return items.length; },
  };
}
