// artifacts.js — the printable pages made from your own data (Master Spec §4.11, §4.12, §13.7):
//   #/year/<YYYY>   a Year (the Period page): Year in Record and Year in Live, and
//                   the Year in Record deck (Wrapped) that plays from it
//   #/book/all      the annual music book: every year on its own page, chapters as part titles
//   #/passport/me   the Concert Passport: a stamp for every country, city and venue
// Every page prints (css/ink-story.css @media print): dark ink on paper.

import { storyWeeks, countryName } from "./story-model.js";
import { landscapePoints, renderLandscape, chapterCover, LAND_LEGEND, storyState } from "./story-ui.js";
import { artistKeys } from "./artist-identity.js";
import { venueKey } from "../archive-stats.js";
import { esc, node, icon, sectionLabel, pageBar, wireBar, wireDoors, routeAttrs, nightTicket, posterLineup,
  dayMonthYear, plural, listeningNote } from "./ui.js";

/** One year of listening, from the weekly series (weeks that start in the year). */
export function yearListening(ts, year) {
  if (!ts) return null;
  const sw = storyWeeks(ts);
  const weeks = sw.weeks.filter((w) => w.week.startsWith(year));
  const artists = new Map();
  const firstWeek = new Map();
  for (const a of Object.values(ts.artists || {})) {
    if (!a?.name) continue;
    let plays = 0, first = null;
    for (const [w, n] of Object.entries(a.weeks || {})) {
      const v = Number(n) || 0;
      if (!v) continue;
      if (!first || w < first) first = w;
      if (w.startsWith(year)) plays += v;
    }
    const k = artistKeys(a.name)[0];
    if (!k) continue;
    if (plays) artists.set(k, { key: k, name: a.name, plays });
    if (first) firstWeek.set(k, first);
  }
  const top = [...artists.values()].sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name));
  const recordStart = sw.first;
  const firstHeard = recordStart && recordStart.slice(0, 4) < year ? top.filter((a) => firstWeek.get(a.key)?.startsWith(year)) : [];
  return { weeks: weeks.length, knownWeeks: weeks.filter((w) => w.known).length, plays: weeks.reduce((s, w) => s + (w.known ? w.plays : 0), 0),
    artists: top.length, top, firstHeard, before: !weeks.length || !recordStart || year < recordStart.slice(0, 4) };
}

/** One year of nights, from the Archive. */
export function yearLived(past, seenOf, year) {
  const nights = past.filter((c) => c.date.startsWith(year));
  const seenBefore = new Set();
  for (const c of past) if (c.date < `${year}-01-01`) for (const n of seenOf(c) || []) for (const k of artistKeys(n)) seenBefore.add(k);
  const firstLive = [], seen = new Map();
  for (const c of nights) for (const n of seenOf(c) || []) {
    const k = artistKeys(n)[0];
    if (!k) continue;
    const row = seen.get(k) || { key: k, name: n, plays: 0 };
    row.plays++;
    seen.set(k, row);
    if (!seenBefore.has(k)) { seenBefore.add(k); firstLive.push({ key: k, name: n, night: c }); }
  }
  const venues = new Map(), cities = new Set(), countries = new Set();
  for (const c of nights) {
    const v = venueKey(c);
    if (v) venues.set(v, (venues.get(v) || 0) + 1);
    if (c.city) cities.add(c.city);
    if (c.country) countries.add(countryName(c.country));
  }
  return { nights, firstLive, seen: [...seen.values()].sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name)),
    venues: [...venues.entries()].sort((a, b) => b[1] - a[1]), cities: [...cities], countries: [...countries], festivals: nights.filter((c) => c.isFestival).length };
}

const printButton = `<button type="button" class="ix-btn ix-btn--quiet ink-print" data-print>${icon("note")} Print</button>`;
function page(doc, nav, label, inner, cls) {
  const p = node(doc, `<article class="ink-page ink-story-page ink-artifact ${cls}">${pageBar(label)}${inner}</article>`);
  wireBar(p, nav);
  wireDoors(p, nav.open);
  p.querySelector("[data-print]")?.addEventListener("click", () => globalThis.print?.());
  return p;
}
const firstYearOf = (past, ts) => [past[0]?.date?.slice(0, 4), ts ? storyWeeks(ts).first?.slice(0, 4) : null].filter(Boolean).sort()[0] || null;

// ---------------------------------------------------------------- Year
export function renderYearPage(id, ctx, nav) {
  const doc = document;
  if (!/^\d{4}$/.test(id)) return null;
  const { ts, today, archive, past, chapters, listening } = storyState(ctx);
  const first = firstYearOf(past, ts), thisYear = today.slice(0, 4);
  if (!first || id < first || id > thisYear) return null;
  const L = yearListening(ts, id), V = yearLived(past, ctx.seenOf, id);
  const soFar = id === thisYear;
  const inYear = chapters.filter((c) => c.start <= `${id}-12-31` && c.end > `${id}-01-01`);
  const prev = id > first ? String(Number(id) - 1) : null, next = id < thisYear ? String(Number(id) + 1) : null;

  const listenedHtml = !ts ? `<p class="ix-faint ink-note">${esc(listeningNote(listening.state))}</p>`
    : L.before ? `<p class="ix-lede">No listening was recorded yet in ${esc(id)}. This year is told by its nights alone.</p>`
    : `<dl class="ink-facts__list ink-year__facts">
        <div class="ink-fact"><dt>Plays${soFar ? " so far" : ""}</dt><dd>${L.plays.toLocaleString("en-GB")}</dd></div>
        <div class="ink-fact"><dt>Artists</dt><dd>${L.artists.toLocaleString("en-GB")}</dd></div>
        <div class="ink-fact"><dt>Weeks known</dt><dd>${L.knownWeeks} of ${L.weeks}</dd></div>
      </dl>
      ${L.knownWeeks < L.weeks ? `<p class="ink-legend">${L.weeks - L.knownWeeks} week${L.weeks - L.knownWeeks === 1 ? " has" : "s have"} no confirmed data: the totals leave them out rather than count them as silence.</p>` : ""}
      <div class="ink-year__land"></div>
      ${L.top.length ? `<h3 class="ink-year__h">The lineup of ${esc(id)}</h3>${posterLineup(L.top, { label: "plays", max: 14 })}` : ""}
      ${L.firstHeard.length ? `<h3 class="ink-year__h">First heard</h3><p class="ink-names-inline">${L.firstHeard.slice(0, 8).map((a) => `<a href="#/artist/${encodeURIComponent(a.key)}" data-artist="${esc(a.key)}">${esc(a.name)}</a> <small>${a.plays.toLocaleString("en-GB")}</small>`).join(`<span aria-hidden="true"> · </span>`)}</p>` : ""}
      <div class="ink-year__tracks" hidden><h3 class="ink-year__h">Tracks</h3><ol class="ink-tracks"></ol></div>`;

  const livedHtml = V.nights.length ? `<dl class="ink-facts__list ink-year__facts">
        <div class="ink-fact"><dt>Nights${soFar ? " so far" : ""}</dt><dd>${V.nights.length}</dd></div>
        <div class="ink-fact"><dt>Artists seen</dt><dd>${V.seen.length}</dd></div>
        <div class="ink-fact"><dt>First time live</dt><dd>${V.firstLive.length}</dd></div>
        <div class="ink-fact"><dt>Cities</dt><dd>${V.cities.length}</dd></div>
      </dl>
      ${V.seen.length ? `<h3 class="ink-year__h">On stage</h3>${posterLineup(V.seen, { label: "nights", max: 16 })}` : ""}
      ${V.venues.length ? `<h3 class="ink-year__h">Venues</h3><p class="ink-names-inline">${V.venues.map(([v, n]) => `<a ${routeAttrs("venue", v)}>${esc(v)}</a>${n > 1 ? ` <small>×${n}</small>` : ""}`).join(`<span aria-hidden="true"> · </span>`)}</p>` : ""}
      <h3 class="ink-year__h">The nights</h3><div class="ix-tickets ink-tickets" role="list">${V.nights.map((c) => `<div class="ink-tickets__item" role="listitem">${nightTicket(c)}</div>`).join("")}</div>`
    : `<p class="ix-faint">No nights out in your Archive in ${esc(id)}.</p>`;

  const p = page(doc, nav, "Year", `
    <header class="ink-year__head">
      <span class="ix-kicker">Year in Record · Year in Live</span>
      <h1 class="ink-year__num" id="ink-year-title" tabindex="-1" data-ink-focus>${esc(id)}</h1>
      ${soFar ? `<p class="ix-subtitle">So far: the year is not over</p>` : ""}
      <div class="ink-row">${ctx.wrapped?.available?.() ? `<button type="button" class="ix-btn ix-btn--solid" data-wrapped>Play the Year in Record</button>` : ""}${printButton}</div>
    </header>
    <section class="ink-section ink-year__half" aria-labelledby="ink-yl-h">${sectionLabel("Listened", "ink-yl-h")}${listenedHtml}</section>
    <section class="ink-section ink-year__half" aria-labelledby="ink-yv-h">${sectionLabel("Lived", "ink-yv-h")}${livedHtml}</section>
    ${inYear.length ? `<section class="ink-section" aria-labelledby="ink-yc-h">${sectionLabel(inYear.length > 1 ? "Chapters" : "Chapter", "ink-yc-h")}<div class="ink-cover-row">${inYear.map((c) => `<a class="ink-chapter-card" ${routeAttrs("chapter", c.id)}>${chapterCover(c)}</a>`).join("")}</div></section>` : ""}
    <nav class="ink-section ink-pager" aria-label="Other years">
      ${prev ? `<a class="ink-pager__link" ${routeAttrs("year", prev)}><span class="ix-kicker">${icon("chevron", "ink-flip")} ${prev}</span></a>` : "<span></span>"}
      ${next ? `<a class="ink-pager__link is-next" ${routeAttrs("year", next)}><span class="ix-kicker">${next} ${icon("chevron")}</span></a>` : ""}
    </nav>`, "ink-year");

  const landHost = p.querySelector(".ink-year__land");
  if (landHost) {
    const pts = landscapePoints({ ts, archive, today, year: id });
    landHost.append(renderLandscape(doc, pts, { title: `${id}, week by week` }), node(doc, `<p class="ink-legend">${esc(LAND_LEGEND)}</p>`));
  }
  let alive = true;
  if (ts && !L.before && typeof ctx.top === "function") {
    Promise.resolve(ctx.top("track", id, 10)).catch(() => null).then((res) => {
      if (!alive || !res?.items?.length) return;
      const box = p.querySelector(".ink-year__tracks"), ol = box.querySelector("ol");
      for (const t of res.items.slice(0, 10)) {
        const li = node(doc, `<li class="ink-track"><span class="ink-track__name">${esc(t.name)} <small>${esc(t.artist)}</small></span><span class="ink-track__plays">${plural(t.plays, "play")}</span><a class="ink-track__go" ${routeAttrs("track", `${t.artist}|${t.name}`)} aria-label="${esc(t.name)}: track journey">${icon("chevron")}</a></li>`);
        ctx.playable(li.querySelector(".ink-track__name"), t.name, t.artist);
        ol.append(li);
      }
      box.hidden = false;
    });
  }
  p.querySelector("[data-wrapped]")?.addEventListener("click", () => ctx.wrapped.open(id));
  return { node: p, title: `${id} in record and live`, fold: { closed: ["Chapter", "Chapters"] }, dispose() { alive = false; } };
}

// ---------------------------------------------------------------- the annual book
export function renderBookPage(id, ctx, nav) {
  if (id !== "all") return null;
  const doc = document;
  const { ts, today, past, chapters, listening } = storyState(ctx);
  const first = firstYearOf(past, ts);
  if (!first) return null;
  const years = [];
  for (let y = Number(first); y <= Number(today.slice(0, 4)); y++) years.push(String(y));
  const spreads = years.map((y) => {
    const ch = chapters.find((c) => c.start === `${y}-01-01`);
    const L = yearListening(ts, y), V = yearLived(past, ctx.seenOf, y);
    const listened = !ts ? "Listening not read" : L.before ? "No listening recorded yet" : `${L.plays.toLocaleString("en-GB")} plays${L.knownWeeks < L.weeks ? ` · ${L.weeks - L.knownWeeks} weeks unknown` : ""}`;
    return `${ch ? `<li class="ink-book__part"><a class="ink-chapter-card is-wide" ${routeAttrs("chapter", ch.id)}>${chapterCover(ch)}</a></li>` : ""}
      <li class="ink-book__spread"><a class="ink-book__year" ${routeAttrs("year", y)}><b>${y}</b>${y === today.slice(0, 4) ? "<small>so far</small>" : ""}</a>
        <div class="ink-book__cols">
          <div><span class="ix-kicker">Listened</span><p>${esc(listened)}</p>${L && !L.before ? `<p class="ink-names-inline">${L.top.slice(0, 3).map((a) => `<a href="#/artist/${encodeURIComponent(a.key)}" data-artist="${esc(a.key)}">${esc(a.name)}</a>`).join(" · ")}</p>` : ""}</div>
          <div><span class="ix-kicker">Lived</span><p>${V.nights.length ? `${plural(V.nights.length, "night")}${V.firstLive.length ? ` · ${V.firstLive.length} first time live` : ""}` : "No nights"}</p>${V.venues[0] ? `<p class="ink-names-inline"><a ${routeAttrs("venue", V.venues[0][0])}>${esc(V.venues[0][0])}</a>${V.venues[0][1] > 1 ? ` <small>×${V.venues[0][1]}</small>` : ""}</p>` : ""}</div>
        </div></li>`;
  }).join("");
  const p = page(doc, nav, "Book", `
    <header class="ink-year__head ink-book__head">
      <span class="ix-kicker">The annual music book</span>
      <h1 class="ix-title" id="ink-book-title" tabindex="-1" data-ink-focus>${esc(first)}–${esc(today.slice(0, 4))}</h1>
      <p class="ix-subtitle">${plural(years.length, "year")} · ${plural(past.length, "night")} · ${plural(chapters.length, "chapter")}</p>
      ${ts ? "" : `<p class="ix-faint ink-note">${esc(listeningNote(listening.state))}</p>`}
      <div class="ink-row">${printButton}</div>
    </header>
    <section class="ink-section" aria-labelledby="ink-book-h">${sectionLabel("Contents", "ink-book-h")}<ol class="ink-book">${spreads}</ol>
      <p class="ink-legend">Each year opens its full page; each chapter opens with its cover. Printing gives one page per year.</p></section>`, "ink-bookpage");
  return { node: p, title: "The annual music book" };
}

// ---------------------------------------------------------------- Concert Passport
export function renderPassportPage(id, ctx, nav) {
  if (id !== "me") return null;
  const doc = document;
  const { past } = storyState(ctx);
  if (!past.length) return null;
  const tally = (keyOf) => {
    const m = new Map();
    for (const c of past) {
      const k = keyOf(c);
      if (!k) continue;
      const row = m.get(k) || { k, n: 0, first: c.date, c };
      row.n++;
      m.set(k, row);
    }
    return [...m.values()].sort((a, b) => b.n - a.n || a.first.localeCompare(b.first));
  };
  const countries = tally((c) => countryName(c.country));
  const cities = tally((c) => c.city);
  const venues = tally(venueKey);
  const artists = new Set();
  for (const c of past) for (const n of ctx.seenOf(c) || []) { const k = artistKeys(n)[0]; if (k) artists.add(k); }
  const festivals = past.filter((c) => c.isFestival).length;
  const tilt = (i) => [-6, 4, -2, 7, -4, 2, -8, 5][i % 8];
  // Every stamp opens its place.
  const placeId = (row, kind) => (kind === "city" ? `${row.c.city}|${countryName(row.c.country)}` : row.k);
  const stamp = (row, i, kind, sub) => `<li class="ink-stamp ink-stamp--${kind}" style="--tilt:${tilt(i)}deg"><a ${routeAttrs(kind, placeId(row, kind))}>
    <b>${esc(row.k)}</b><span>${esc(sub(row))}</span><small>${esc(dayMonthYear(row.first))}</small></a></li>`;
  const p = page(doc, nav, "Passport", `
    <header class="ink-passport__cover">
      <span class="ix-kicker">Listening Mirror</span>
      <h1 class="ink-passport__title" id="ink-pass-title" tabindex="-1" data-ink-focus>Concert Passport</h1>
      <dl class="ink-passport__id">
        <div><dt>Since</dt><dd>${esc(dayMonthYear(past[0].date))}</dd></div>
        <div><dt>Nights</dt><dd>${past.length}</dd></div>
        <div><dt>Artists</dt><dd>${artists.size}</dd></div>
        <div><dt>Festivals</dt><dd>${festivals}</dd></div>
      </dl>
      <div class="ink-row">${printButton}</div>
    </header>
    <section class="ink-section" aria-labelledby="ink-pc-h">${sectionLabel(`Countries · ${countries.length}`, "ink-pc-h")}<ul class="ink-stamps">${countries.map((r, i) => stamp(r, i, "country", (x) => plural(x.n, "night"))).join("")}</ul></section>
    <section class="ink-section" aria-labelledby="ink-pci-h">${sectionLabel(`Cities · ${cities.length}`, "ink-pci-h")}<ul class="ink-stamps">${cities.map((r, i) => stamp(r, i + 3, "city", (x) => `${countryName(x.c.country)} · ${plural(x.n, "night")}`)).join("")}</ul></section>
    <section class="ink-section" aria-labelledby="ink-pv-h">${sectionLabel(`Venues · ${venues.length}`, "ink-pv-h")}<ul class="ink-stamps">${venues.map((r, i) => stamp(r, i + 5, "venue", (x) => `${x.c.city || ""} · ${plural(x.n, "night")}`)).join("")}</ul>
      <p class="ink-legend">Each stamp carries the date of the first night there.</p></section>`, "ink-passport");
  return { node: p, title: "Concert Passport", fold: { closed: ["Cities", "Venues"] } };
}
