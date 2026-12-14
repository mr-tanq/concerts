// ui.js — small shared pieces of the Ink & Strata pages. Markup only uses
// the design system's ix- components (css/ink-strata.css) and the page
// layer's ink- classes (css/ink-pages.css).

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function node(doc, html) {
  const t = doc.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export const icon = (name, cls = "") => `<svg class="ix-icon${cls ? ` ${cls}` : ""}" aria-hidden="true" focusable="false"><use href="assets/ink/icons.svg#ix-${name}"/></svg>`;

const parts = (iso) => { const [y, m, d] = String(iso).split("-").map(Number); return { y, m, d, wd: new Date(Date.UTC(y, m - 1, d)).getUTCDay() }; };
export const dayMonthYear = (iso) => { const p = parts(iso); return `${p.d} ${MONTHS[p.m - 1]} ${p.y}`; };
export const longDate = (iso) => { const p = parts(iso); return `${DAYS[p.wd]} ${p.d} ${MONTHS_LONG[p.m - 1]} ${p.y}`; };
export const monthYear = (iso) => { const p = parts(iso); return `${MONTHS_LONG[p.m - 1]} ${p.y}`; };
export const shortDate = (iso) => { const p = parts(iso); return { day: String(p.d), month: MONTHS[p.m - 1].toUpperCase(), year: String(p.y), weekday: DAYS[p.wd].toUpperCase() }; };
export const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString("en-GB")} ${n === 1 ? one : many}`;

export function sectionLabel(text, id = "") {
  return `<h2 class="ix-label ink-section__label"${id ? ` id="${id}"` : ""}>${esc(text)}</h2>`;
}

/** The engraved landscape behind a plate (art only; never carries data). */
export const landscapeArt = (parallax = false) => `<div class="ix-plate__art ix-art ix-art--behind${parallax ? " ix-art--parallax" : ""}" aria-hidden="true"><span class="ix-art__layer ix-art__layer--accent ix-l-sky"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-far"></span><span class="ix-art__layer ix-art__layer--ink ix-l-far"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-mid"></span><span class="ix-art__layer ix-art__layer--ink ix-l-mid"></span><span class="ix-art__layer ix-art__layer--occlusion ix-l-occ-fg"></span><span class="ix-art__layer ix-art__layer--ink ix-l-fg"></span><span class="ix-art__layer ix-art__layer--accent ix-l-accent"></span></div>`;

const HEADERS = ["mountain", "ocean", "forest"];
/** A stable fallback header for an artist with no photo (same artist, same plate). */
export function headerKind(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return HEADERS[h % HEADERS.length];
}
export const headerArt = (kind) => `<span class="ix-art__layer ix-art__layer--ink ix-h-${kind}-ink"></span><span class="ix-art__layer ix-art__layer--accent ix-h-${kind}-accent"></span>`;

/**
 * The page's top bar: back, naming where it goes ("Story · Archive", or the
 * page below), and close, straight back to that section. The router writes
 * the names when the page is shown; `label` is only the fallback.
 */
export function pageBar(label = "") {
  return `<div class="ink-bar">
    <button type="button" class="ink-bar__back" data-ink-back>${icon("chevron", "ink-flip")}<span class="ink-bar__name"><span class="ink-sr">Back to </span><span data-ink-from>${esc(label || "the app")}</span></span></button>
    <button type="button" class="ix-icon-btn ink-bar__close" data-ink-close aria-label="Close and return to the app">${icon("close")}</button>
  </div>`;
}

export function wireBar(page, nav) {
  page.querySelector("[data-ink-back]")?.addEventListener("click", () => nav.back());
  page.querySelector("[data-ink-close]")?.addEventListener("click", () => nav.closeAll());
}

/**
 * A compact dark ticket for a night. Its first line follows the context:
 *   lead "act" (default)  who played (the festival, or the artist), then
 *                         venue and city, then the date: pages that mix
 *                         artists (Year, Chapter, Time Machine, places).
 *   lead "venue"          the venue first, the city under it: pages where
 *                         the artist is already known (Artist, Track).
 * `title` replaces the act's name (a planned night's display name).
 * Names wrap to two lines instead of being cut short.
 */
export function nightTicket(c, { first = false, label = "", title = "", lead = "act" } = {}) {
  const d = shortDate(c.date);
  const festival = c.isFestival && c.festivalName ? c.festivalName : "";
  const date = `${d.day} ${d.month} ${d.year}${label ? ` · ${esc(label)}` : ""}`;
  const lines = lead === "venue"
    ? [festival || c.venue || "", c.city || ""]
    : [title || festival || c.artist || c.venue || "", [c.venue, c.city].filter(Boolean).join(", ")];
  return `<a class="ix-ticket ix-ticket--compact ink-ticket ink-ticket--${lead === "venue" ? "venue" : "act"}" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">
    ${first ? `<span class="ix-flag">First time</span>` : ""}
    <span class="ix-ticket__main">
      <span class="ix-ticket__venue">${esc(lines[0])}</span>
      <span class="ix-ticket__city">${esc(lines[1])}</span>
      <span class="ix-ticket__date">${date}</span>
    </span>
    <span class="ix-ticket__stub">${icon("ticket")}</span>
  </a>`;
}

/** Status line for listening data that is not (yet) there. */
export function listeningNote(state) {
  if (state === "loading") return "Reading your listening from the vault…";
  if (state === "signed-out") return "Your listening appears here when the Listening Vault is signed in (Settings).";
  if (state === "off") return "Listening data is switched off in Settings.";
  return "Your listening could not be read right now.";
}

/** A door to another page: the router reads data-route / data-id. */
export const routeAttrs = (kind, id) => `href="#/${kind}/${encodeURIComponent(id)}" data-route="${kind}" data-id="${esc(id)}"`;

/** Open every door inside `page` (night, artist and the other route kinds) with `open(route)`. */
export function wireDoors(page, open) {
  page.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[data-night], a[data-artist], a[data-route]");
    if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (a.dataset.night) open({ kind: "night", id: a.dataset.night });
    else if (a.dataset.artist) open({ kind: "artist", id: a.dataset.artist });
    else open({ kind: a.dataset.route, id: a.dataset.id });
  });
}

/** A poster lineup: names set in sizes that follow plays (with its legend). */
export function posterLineup(rows, { label = "plays", max = 12 } = {}) {
  const top = rows.filter((r) => r.plays > 0).slice(0, max);
  if (!top.length) return "";
  const hi = top[0].plays, lo = top.at(-1).plays;
  const tier = (p) => (hi === lo ? 1 : p >= hi * 0.66 ? 1 : p >= hi * 0.33 ? 2 : 3);
  return `<p class="ink-poster" role="list">${top.map((r) => `<span role="listitem"><a class="ink-poster__name t${tier(r.plays)}" href="#/artist/${encodeURIComponent(r.key)}" data-artist="${esc(r.key)}">${esc(r.name)}<span class="sr-only"> · ${Number(r.plays).toLocaleString("en-GB")} ${label}</span></a></span>`).join(`<span class="ink-poster__dot" aria-hidden="true">·</span>`)}</p>
    <p class="ink-legend">Type size follows ${label}: largest from ${Math.ceil(hi * 0.66).toLocaleString("en-GB")}, middle from ${Math.ceil(hi * 0.33).toLocaleString("en-GB")}, smallest below. Most ${label}: ${Number(hi).toLocaleString("en-GB")}.</p>`;
}

/**
 * Unified pages (Master Spec §13.7): sections fold, and the explanations
 * behind a number fold under "How to read this". Runs once on a drawn page.
 * The <section> elements stay where they are (code that kept a reference to
 * one still finds its children); a fold is a <details> inside each.
 * `sectionsToo: false` folds only the explanations (the section panels).
 * `closed`: section labels (or their start, "Nights" for "Nights · 12") that
 * start folded. Sections marked data-nofold, pagers and sections without a
 * label are left as they are.
 */
export function finishPage(page, { closed = [], sectionsToo = true } = {}) {
  if (!page?.querySelectorAll) return page;
  const doc = page.ownerDocument;
  for (const s of page.querySelectorAll("section.ink-section")) {
    if (s.closest("[data-nofold]")) continue;
    const legends = [...s.querySelectorAll("p.ink-legend:not([role])")].filter((p) => !p.closest("details") && !p.closest("[data-nofold]"));
    if (!legends.length) continue;
    const how = doc.createElement("details");
    how.className = "ink-howto";
    how.innerHTML = `<summary>How to read this</summary>`;
    for (const p of legends) how.append(p);
    s.append(how);
  }
  if (!sectionsToo) return page;
  for (const s of page.querySelectorAll("section.ink-section")) {
    if (s.hasAttribute("data-nofold") || s.classList.contains("ink-pager") || s.querySelector(":scope > details.ink-fold")) continue;
    const h = s.querySelector(":scope > h2.ink-section__label");
    if (!h) continue;
    const label = h.textContent.trim();
    const fold = doc.createElement("details");
    fold.className = "ink-fold";
    fold.open = !closed.some((c) => label === c || label.startsWith(`${c} `));
    const summary = doc.createElement("summary");
    summary.className = "ink-fold__summary";
    const body = doc.createElement("div");
    body.className = "ink-fold__body";
    body.append(...[...s.childNodes].filter((n) => n !== h));
    summary.append(h);
    summary.insertAdjacentHTML("beforeend", icon("chevron", "ink-fold__chev"));
    fold.append(summary, body);
    s.append(fold);
  }
  return page;
}

/** Printing shows every fold open, then puts them back as they were. */
export function printOpen(root, win = globalThis) {
  let opened = [];
  win.addEventListener?.("beforeprint", () => {
    opened = [...root.querySelectorAll("details:not([open])")];
    for (const d of opened) d.open = true;
  });
  win.addEventListener?.("afterprint", () => { for (const d of opened) d.open = false; opened = []; });
}
