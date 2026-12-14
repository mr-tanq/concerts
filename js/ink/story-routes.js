// story-routes.js — the pages behind Story (Master Spec §4.5, §4.7, §4.8, §8.1):
//   #/chapter/<first year>   a Chapter: cover, Liner Notes, poster lineup, nights, discoveries
//   #/time/<YYYY-MM-DD>      the Time Machine for one day
//   #/venue/<venue>, #/city/<city|country>, #/country/<country>   a Place
//   #/track/<artist>|<title> a Track Journey (lived from setlists, listened from rankings)
//   (the lived atlas is Story › Places: livedAtlas, musicOrigins below)
// Loaded on first use. Every number is read from the Archive or the
// listening history; what cannot be read is said, never filled in.

import { linerNotes, timeMachine, weekOf, countryName } from "./story-model.js";
import { landscapePoints, renderLandscape, chapterCover, LAND_LEGEND, roman, storyState } from "./story-ui.js";
export { storyState };
import { artistKeys, seriesFor } from "./artist-identity.js";
import { titleKey, trustedSetlists } from "./setlist-lived.js";
import { upcomingFor } from "./unfinished.js";
import { venueKey } from "../archive-stats.js";
import { esc, node, icon, sectionLabel, landscapeArt, pageBar, wireBar, wireDoors, routeAttrs, nightTicket, posterLineup,
  longDate, dayMonthYear, monthYear, plural, listeningNote } from "./ui.js";

const DAY = 86_400_000;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const yearsOf = (a, b) => (a === b ? a : `${a}–${b}`);

function shell(doc, nav, label, inner, cls = "") {
  const page = node(doc, `<article class="ink-page ink-story-page ${cls}">${pageBar(label)}${inner}</article>`);
  wireBar(page, nav);
  wireDoors(page, nav.open);
  return page;
}

const tickets = (nights, titleOf = null) => `<div class="ix-tickets ink-tickets" role="list">${nights.map((c) => `<div class="ink-tickets__item" role="listitem">${nightTicket(c, { title: titleOf ? titleOf(c) : "" })}</div>`).join("")}</div>`;
const artistLink = (name, extra = "") => `<a href="#/artist/${encodeURIComponent(artistKeys(name)[0] || name)}" data-artist="${esc(artistKeys(name)[0] || name)}">${esc(name)}</a>${extra}`;
const printButton = `<button type="button" class="ix-btn ix-btn--quiet ink-print" data-print>${icon("note")} Print</button>`;
function wirePrint(page) { page.querySelector("[data-print]")?.addEventListener("click", () => globalThis.print?.()); }

// ---------------------------------------------------------------- Chapter
export function renderChapterPage(id, ctx, nav) {
  const doc = document;
  const { ts, today, archive, chapters, listening } = storyState(ctx);
  const i = chapters.findIndex((c) => c.id === id);
  if (i < 0) return null;
  const ch = chapters[i], prev = chapters[i - 1], next = chapters[i + 1];
  const y1 = String(Number(ch.end.slice(0, 4)) - (ch.end.endsWith("-01-01") ? 1 : 0));
  const page = shell(doc, nav, "Chapter", `
    <header class="ink-chapter__head">
      ${chapterCover(ch, { size: "page" })}
      <div class="ink-chapter__caption">
        <span class="ix-kicker">Chapter ${roman(ch.number)} · ${esc(yearsOf(ch.start.slice(0, 4), y1))}</span>
        <h1 class="ix-title ink-chapter__title" id="ink-chapter-title" tabindex="-1" data-ink-focus>${esc(ch.title)}</h1>
        ${ch.subtitle ? `<p class="ix-subtitle">${esc(ch.subtitle)}</p>` : ""}
        <div class="ink-row ink-chapter__actions"><button type="button" class="ix-btn ix-btn--quiet" data-rename>Rename</button>${printButton}</div>
        <form class="ink-rename" hidden>
          <label class="ix-label ix-label--bare" for="ink-rename-in">Chapter title</label>
          <input class="ink-input" id="ink-rename-in" maxlength="80" autocomplete="off">
          <div class="ink-row"><button class="ix-btn ix-btn--solid" type="submit">Save</button>
          <button class="ix-btn ix-btn--quiet" type="button" data-reset>Use “${esc(ch.autoTitle)}”</button>
          <button class="ix-btn ix-btn--quiet" type="button" data-cancel>Cancel</button></div>
        </form>
        <p class="ink-legend" role="status" aria-live="polite"></p>
      </div>
    </header>
    <section class="ink-section" aria-labelledby="ink-notes-h">${sectionLabel("Liner Notes", "ink-notes-h")}
      <ol class="ink-liner">${linerNotes(ch).map((l) => `<li>${esc(l)}</li>`).join("")}</ol></section>
    <section class="ink-section ink-chapter__land" aria-labelledby="ink-cl-h">${sectionLabel("The landscape of the chapter", "ink-cl-h")}</section>
    ${ch.top.length ? `<section class="ink-section" aria-labelledby="ink-lineup-h">${sectionLabel("The lineup", "ink-lineup-h")}${posterLineup(ch.top, { label: "plays in this chapter" })}</section>` : ""}
    <section class="ink-section ink-chapter__tracks" aria-labelledby="ink-ct-h" hidden>${sectionLabel("Tracks of the chapter", "ink-ct-h")}<ol class="ink-tracks"></ol><p class="ink-legend"></p></section>
    ${ch.newArtists.length ? `<section class="ink-section" aria-labelledby="ink-new-h">${sectionLabel("Discoveries", "ink-new-h")}<ul class="ink-plain-list ink-names">${ch.newArtists.map((a) => `<li>${artistLink(a.name, ` · ${plural(a.plays, "play")}`)}</li>`).join("")}</ul>
      <p class="ink-legend">Artists whose first recorded week falls in this chapter.</p></section>` : ""}
    ${ch.firstLive.length ? `<section class="ink-section" aria-labelledby="ink-fl-h">${sectionLabel("Seen live for the first time", "ink-fl-h")}<ul class="ink-plain-list ink-names">${ch.firstLive.map((x) => `<li>${artistLink(x.name)} · <a href="#/night/${encodeURIComponent(x.night.id)}" data-night="${esc(x.night.id)}">${esc(dayMonthYear(x.night.date))}</a></li>`).join("")}</ul></section>` : ""}
    ${ch.nights.length ? `<section class="ink-section" aria-labelledby="ink-cn-h">${sectionLabel(`Nights · ${ch.nights.length}`, "ink-cn-h")}${tickets(ch.nights)}</section>` : ""}
    <nav class="ink-section ink-pager" aria-label="Other chapters">
      ${prev ? `<a class="ink-pager__link" ${routeAttrs("chapter", prev.id)}><span class="ix-kicker">${icon("chevron", "ink-flip")} Chapter ${roman(prev.number)}</span><span>${esc(prev.title)}</span></a>` : "<span></span>"}
      ${next ? `<a class="ink-pager__link is-next" ${routeAttrs("chapter", next.id)}><span class="ix-kicker">Chapter ${roman(next.number)} ${icon("chevron")}</span><span>${esc(next.title)}</span></a>` : ""}
    </nav>`, "ink-chapter");

  // The landscape of the chapter: the same ridge, only its months.
  const land = landscapePoints({ ts, archive, today });
  const from = ch.start.slice(0, 7), to = ch.end.slice(0, 7);
  const sub = { unit: "month", points: land.points.filter((p) => p.id >= from && p.id < to), nights: land.nights.filter((c) => c.date >= ch.start && c.date < ch.end) };
  const landHost = page.querySelector(".ink-chapter__land");
  if (sub.points.length) landHost.append(renderLandscape(doc, sub, { title: `Chapter ${roman(ch.number)}` }), node(doc, `<p class="ink-legend">${esc(LAND_LEGEND)}</p>`));
  else landHost.remove();
  if (!ts) landHost.append?.(node(doc, `<p class="ix-faint ink-note">${esc(listeningNote(listening.state))}</p>`));

  // Tracks of the chapter: the yearly rankings of its years, added up.
  let alive = true;
  if (ch.kind === "listened" && ts && typeof ctx.top === "function") {
    const years = [];
    for (let y = Number(ch.start.slice(0, 4)); y <= Number(y1); y++) years.push(String(y));
    Promise.all(years.map((y) => Promise.resolve(ctx.top("track", y, 100)).catch(() => null))).then((rows) => {
      if (!alive) return;
      const read = rows.filter((r) => r?.items);
      if (!read.length) return;
      const sum = new Map();
      for (const r of read) for (const t of r.items) {
        const k = `${artistKeys(t.artist)[0]}|${titleKey(t.name)}`;
        const cur = sum.get(k) || { name: t.name, artist: t.artist, plays: 0 };
        cur.plays += Number(t.plays) || 0;
        sum.set(k, cur);
      }
      const top = [...sum.values()].sort((a, b) => b.plays - a.plays).slice(0, 10);
      const sec = page.querySelector(".ink-chapter__tracks");
      const ol = sec.querySelector("ol");
      for (const t of top) {
        const li = node(doc, `<li class="ink-track"><span class="ink-track__name">${esc(t.name)} <small>${esc(t.artist)}</small></span><span class="ink-track__plays">${plural(t.plays, "play")}</span><a class="ink-track__go" ${routeAttrs("track", `${t.artist}|${t.name}`)} aria-label="${esc(t.name)}: track journey">${icon("chevron")}</a></li>`);
        ctx.playable(li.querySelector(".ink-track__name"), t.name, t.artist);
        ol.append(li);
      }
      sec.querySelector(".ink-legend").textContent = `Added up from the top 100 tracks of ${read.length === years.length ? "each year" : `${read.length} of its ${years.length} years`} in the chapter${read.length < years.length ? " (the others could not be read)" : ""}. Tap a track to play it.`;
      sec.hidden = !top.length;
    });
  }

  // Rename: through the app's repository writer, like notes and ratings.
  const form = page.querySelector(".ink-rename"), input = form.querySelector("input"), status = page.querySelector(".ink-chapter__caption [role=status]");
  const h1 = page.querySelector("#ink-chapter-title");
  const save = async (title) => {
    if (!ctx.write.canWrite()) { status.textContent = "Connect GitHub in Settings to rename chapters."; ctx.write.connect(); return; }
    status.textContent = "Saving…";
    try {
      const saved = await ctx.write.chapterName(ch.id, title);
      h1.textContent = saved || ch.autoTitle;
      ch.title = h1.textContent;
      form.hidden = true;
      status.textContent = saved ? "Saved. It can take a minute before it shows on other devices." : "Back to the title the data gives it.";
    } catch (err) { status.textContent = `${err.message}. Nothing changed.`; }
  };
  page.querySelector("[data-rename]").addEventListener("click", () => { form.hidden = false; input.value = ch.title; input.focus(); });
  form.querySelector("[data-cancel]").addEventListener("click", () => { form.hidden = true; status.textContent = ""; });
  form.querySelector("[data-reset]").addEventListener("click", () => save(""));
  form.addEventListener("submit", (e) => { e.preventDefault(); const v = input.value.trim(); if (v) save(v); });
  wirePrint(page);
  return { node: page, title: ch.title, fold: { closed: ["Discoveries", "Seen live for the first time"] }, dispose() { alive = false; } };
}

// ---------------------------------------------------------------- Time Machine
const TM_STATE = {
  played: (tm) => `${plural(tm.plays, "play")} that week.`,
  silent: () => "A quiet week: a source confirms it was recorded, and nothing was played.",
  unknown: () => "Unknown: no source confirms this week, so nothing is said about it.",
  before: () => "Before your listening record begins.",
};

export function renderTimePage(id, ctx, nav) {
  const doc = document;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(id) || !Number.isFinite(Date.parse(`${id}T00:00:00Z`))) return null;
  const { ts, today, archive, chapters, listening } = storyState(ctx);
  const date = id > today ? today : id;
  const tm = timeMachine({ ts, archive, date, chapters, today });
  const ch = tm.chapter;
  const state = ts ? TM_STATE[tm.state]?.(tm) || "" : listeningNote(listening.state);
  const prevW = addDays(date, -7), nextW = addDays(date, 7);
  const maxOther = Math.max(1, ...tm.otherYears.map((r) => r.plays));
  const page = shell(doc, nav, "Time Machine", `
    <header class="ix-plate ink-tm__plate">
      ${landscapeArt(false)}
      <span class="ix-kicker">Time Machine</span>
      <h1 class="ix-title" id="ink-tm-title" tabindex="-1" data-ink-focus>${esc(longDate(date))}</h1>
      <p class="ix-subtitle">The week of ${esc(dayMonthYear(tm.week))}</p>
    </header>
    <section class="ink-section" aria-labelledby="ink-tw-h">${sectionLabel("That week", "ink-tw-h")}
      <p class="ix-lede ink-tm__state" data-state="${esc(ts ? tm.state : "unread")}">${esc(state)}</p>
      ${tm.top.length ? `<ol class="ink-weekly">${tm.top.map((a) => `<li>${artistLink(a.name)}<span>${plural(a.plays, "play")}</span></li>`).join("")}</ol>` : ""}
    </section>
    ${tm.nights.length ? `<section class="ink-section" aria-labelledby="ink-tn-h">${sectionLabel("Nights that week", "ink-tn-h")}${tickets(tm.nights)}</section>` : ""}
    ${tm.otherYears.length ? `<section class="ink-section" aria-labelledby="ink-oy-h">${sectionLabel("The same week, other years", "ink-oy-h")}
      <ol class="ink-years">${tm.otherYears.map((r) => {
        const day = `${r.year}${date.slice(4) === "-02-29" ? "-02-28" : date.slice(4)}`;
        const bar = r.known ? `<span class="ink-years__bar" style="--w:${(r.plays / maxOther * 100).toFixed(1)}%"></span>` : `<span class="ink-years__bar is-unknown"></span>`;
        return `<li><a ${routeAttrs("time", day)}><b>${esc(r.year)}</b>${bar}<span>${r.known ? (r.plays ? `${plural(r.plays, "play")}${r.top ? ` · ${esc(r.top.name)}` : ""}` : "quiet") : "unknown"}</span></a></li>`;
      }).join("")}</ol>
      <p class="ink-legend">Bars are that week's plays, on one scale. Hatched: unknown, no source confirms the week.</p></section>` : ""}
    ${tm.sameDays.length ? `<section class="ink-section" aria-labelledby="ink-sd-h">${sectionLabel("Nights on these days, other years", "ink-sd-h")}${tickets(tm.sameDays)}</section>` : ""}
    ${ch ? `<section class="ink-section" aria-labelledby="ink-tc-h">${sectionLabel("The chapter", "ink-tc-h")}<a class="ink-chapter-card is-wide" ${routeAttrs("chapter", ch.id)}>${chapterCover(ch)}</a></section>` : ""}
    <nav class="ink-section ink-pager" aria-label="Other weeks">
      <a class="ink-pager__link" ${routeAttrs("time", prevW)}><span class="ix-kicker">${icon("chevron", "ink-flip")} Week before</span><span>${esc(dayMonthYear(weekOf(prevW)))}</span></a>
      ${nextW <= today ? `<a class="ink-pager__link is-next" ${routeAttrs("time", nextW)}><span class="ix-kicker">Week after ${icon("chevron")}</span><span>${esc(dayMonthYear(weekOf(nextW)))}</span></a>` : ""}
    </nav>`, "ink-time");
  return { node: page, title: longDate(date), fold: { closed: ["The same week, other years", "Nights on these days, other years"] } };
}

// ---------------------------------------------------------------- Places: venue, city, country
// One page for every kind of place: the same plate, facts, journey, nights
// and people, with the places inside it (a city's venues, a country's cities)
// and the place around it.
export const cityId = (c) => (c?.city ? `${c.city}|${countryName(c.country)}` : "");
const PLACE = {
  venue: { label: "Venue", of: (c) => venueKey(c) },
  city: { label: "City", of: cityId },
  country: { label: "Country", of: (c) => countryName(c.country) },
};

function renderPlacePage(mode, id, ctx, nav) {
  const doc = document;
  const { past, today } = storyState(ctx);
  const of = PLACE[mode].of;
  const nights = past.filter((c) => of(c) === id);
  const coming = ctx.planned().filter((c) => c?.date && (c.endDate || c.date) >= today && of(c) === id).sort((a, b) => a.date.localeCompare(b.date));
  if (!nights.length && !coming.length) return null;
  const any = nights[0] || coming[0];
  const name = mode === "city" ? any.city : id;
  // The rooms of the venue, without its own name ("Grote Zaal, TivoliVredenburg" → "Grote Zaal").
  const halls = mode !== "venue" ? [] : [...new Set(nights.map((c) => String(c.venue || "").replace(id, "").replace(/^[\s,–-]+|[\s,–-]+$/g, "")).filter(Boolean))];
  const photoNight = nights.slice().reverse().find((c) => typeof c.nightPhoto === "string" && c.nightPhoto);
  const seen = new Map();
  for (const c of nights) for (const n of ctx.seenOf(c) || []) {
    const k = artistKeys(n)[0];
    if (!k) continue;
    const cur = seen.get(k) || { name: n, n: 0 };
    cur.n++;
    seen.set(k, cur);
  }
  const byYear = new Map();
  for (const c of nights) byYear.set(c.date.slice(0, 4), (byYear.get(c.date.slice(0, 4)) || 0) + 1);
  const y0 = nights.length ? Number(nights[0].date.slice(0, 4)) : null, yN = nights.length ? Number(nights.at(-1).date.slice(0, 4)) : null;
  const maxY = Math.max(1, ...byYear.values());
  const byAct = (c) => (c.isFestival && c.festivalName ? c.festivalName : ctx.displayArtist(c));
  const tally = (keyOf) => {
    const m = new Map();
    for (const c of nights) { const k = keyOf(c); if (k) m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  // The places inside this one, and around it.
  const inside = mode === "city" ? tally(venueKey).map(([v, n]) => ({ kind: "venue", id: v, name: v, n }))
    : mode === "country" ? tally(cityId).map(([k, n]) => ({ kind: "city", id: k, name: k.split("|")[0], n })) : [];
  const nearby = mode === "venue" ? [...new Set(past.filter((c) => c.city === any.city && venueKey(c) && venueKey(c) !== id).map(venueKey))].slice(0, 8) : [];
  const kicker = mode === "venue" ? [any.city, countryName(any.country)].filter(Boolean).join(" · ") : mode === "city" ? countryName(any.country) : "Country";
  const insideLabel = mode === "city" ? "Venues" : "Cities";

  const page = shell(doc, nav, PLACE[mode].label, `
    <header class="ink-venue__head${photoNight ? " has-photo" : ""}">
      ${photoNight ? `<figure class="ink-venue__photo"><img alt="Your photo from ${esc(ctx.displayArtist(photoNight))}, ${esc(dayMonthYear(photoNight.date))}" decoding="async" src="${esc(photoNight.nightPhoto)}"></figure>` : ""}
      <div class="ink-venue__caption">
        <span class="ix-kicker">${esc(kicker)}</span>
        <h1 class="ink-venue__name" id="ink-venue-name" tabindex="-1" data-ink-focus>${esc(name)}</h1>
        ${halls.length ? `<p class="ix-subtitle">${halls.length === 1 ? "Room" : "Rooms"}: ${esc(halls.join(", "))}</p>` : ""}
      </div>
    </header>
    <section class="ink-facts" aria-label="At a glance"><dl class="ink-facts__list">
      <div class="ink-fact"><dt>Nights</dt><dd>${nights.length ? plural(nights.length, "night") : "None yet"}</dd></div>
      ${nights.length ? `<div class="ink-fact"><dt>First visit</dt><dd>${artistLinkNight(nights[0], ctx)}</dd></div>` : ""}
      ${nights.length > 1 ? `<div class="ink-fact"><dt>Last visit</dt><dd>${artistLinkNight(nights.at(-1), ctx)}</dd></div>` : ""}
      ${inside.length > 1 ? `<div class="ink-fact"><dt>${insideLabel}</dt><dd>${inside.length}</dd></div>` : ""}
      ${seen.size ? `<div class="ink-fact"><dt>Artists seen here</dt><dd>${seen.size}</dd></div>` : ""}
    </dl></section>
    ${nights.length > 1 ? `<section class="ink-section" aria-labelledby="ink-vj-h">${sectionLabel("The journey", "ink-vj-h")}
      <ol class="ink-vyears" tabindex="0" aria-label="Nights per year, ${y0} to ${yN}">${Array.from({ length: yN - y0 + 1 }, (_, k) => String(y0 + k)).map((y) => `<li${byYear.get(y) ? "" : ' class="is-empty"'}><span class="ink-vyears__bar" style="--h:${((byYear.get(y) || 0) / maxY * 100).toFixed(0)}%"></span><span class="ink-vyears__n">${byYear.get(y) || ""}</span><b>${y.slice(2)}</b></li>`).join("")}</ol>
      <p class="ink-legend">Nights per year, ${y0}–${yN}. Years without a bar had no nights here.</p></section>` : ""}
    ${coming.length ? `<section class="ink-section" aria-labelledby="ink-vc-h">${sectionLabel("Coming nights", "ink-vc-h")}${tickets(coming, byAct)}</section>` : ""}
    ${nights.length ? `<section class="ink-section" aria-labelledby="ink-vn-h">${sectionLabel(`Every night · ${nights.length}`, "ink-vn-h")}${tickets(nights.slice().reverse(), byAct)}</section>` : ""}
    ${inside.length ? `<section class="ink-section" aria-labelledby="ink-vi-h">${sectionLabel(insideLabel, "ink-vi-h")}<ul class="ink-related">${inside.map((p) => `<li><a class="ink-related__door" ${routeAttrs(p.kind, p.id)}><span class="ink-related__name">${esc(p.name)}</span><span class="ink-related__why">${plural(p.n, "night")}</span>${icon("arrow")}</a></li>`).join("")}</ul></section>` : ""}
    ${seen.size ? `<section class="ink-section" aria-labelledby="ink-vs-h">${sectionLabel("Who you saw here", "ink-vs-h")}<p class="ink-names-inline">${[...seen.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map((s) => artistLink(s.name, s.n > 1 ? ` <small>×${s.n}</small>` : "")).join(`<span aria-hidden="true"> · </span>`)}</p></section>` : ""}
    ${nearby.length ? `<section class="ink-section" aria-labelledby="ink-vo-h">${sectionLabel(`Other venues in ${esc(any.city)}`, "ink-vo-h")}<ul class="ink-related">${nearby.map((v) => `<li><a class="ink-related__door" ${routeAttrs("venue", v)}><span class="ink-related__name">${esc(v)}</span>${icon("arrow")}</a></li>`).join("")}</ul></section>` : ""}
    <section class="ink-section"><p class="ink-row">
      ${mode === "venue" && any.city ? `<a class="ink-door" ${routeAttrs("city", cityId(any))}>${esc(any.city)} ${icon("arrow")}</a>` : ""}
      ${mode !== "country" && any.country ? `<a class="ink-door" ${routeAttrs("country", countryName(any.country))}>${esc(countryName(any.country))} ${icon("arrow")}</a>` : ""}
      <a class="ink-door" ${routeAttrs("atlas", "lived")}>All places ${icon("arrow")}</a></p></section>`, `ink-venue ink-place--${mode}`);
  return { node: page, title: name, fold: { closed: ["Who you saw here", "Other venues in", mode === "venue" ? "" : "Every night"].filter(Boolean) } };
}
export const renderVenuePage = (id, ctx, nav) => renderPlacePage("venue", id, ctx, nav);
export const renderCityPage = (id, ctx, nav) => renderPlacePage("city", id, ctx, nav);
export const renderCountryPage = (id, ctx, nav) => renderPlacePage("country", id, ctx, nav);
function artistLinkNight(c, ctx) {
  return `<a href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">${esc(c.isFestival && c.festivalName ? c.festivalName : ctx.displayArtist(c))}</a>, ${esc(dayMonthYear(c.date))}`;
}

// ---------------------------------------------------------------- Track Journey
export function parseTrackId(id) {
  const i = String(id).indexOf("|");
  if (i <= 0 || i === id.length - 1) return null;
  return { artist: id.slice(0, i).trim(), title: id.slice(i + 1).trim() };
}

export function renderTrackPage(id, ctx, nav) {
  const doc = document;
  const t = parseTrackId(id);
  if (!t) return null;
  const { ts, past, chapters, listening } = storyState(ctx);
  const aKeys = artistKeys(t.artist), tKey = titleKey(t.title);
  const sameArtist = (n) => artistKeys(n).some((k) => aKeys.includes(k));
  // Lived: the nights whose trusted setlist has this song.
  const lived = [];
  for (const c of past) {
    const seen = ctx.seenOf(c) || [];
    if (!seen.some(sameArtist)) continue;
    for (const r of trustedSetlists(ctx.setlist(c.id), c, seen, (n) => artistKeys(n)[0])) {
      if (!sameArtist(r.artist)) continue;
      const songs = r.sets.flatMap((s) => s.songs || []).filter(Boolean);
      const pos = songs.findIndex((s) => titleKey(s) === tKey);
      if (pos >= 0) { lived.push({ c, pos: pos + 1, of: songs.length }); break; }
    }
  }
  const page = shell(doc, nav, "Track", `
    <header class="ix-plate ink-track__plate">
      ${landscapeArt(false)}
      <span class="ix-kicker">${artistLink(t.artist)}</span>
      <h1 class="ix-title" id="ink-track-title" tabindex="-1" data-ink-focus>${esc(t.title)}</h1>
      <div class="ink-row"><button type="button" class="ix-btn ix-btn--accent ink-track__play">${icon("play")} Play</button></div>
    </header>
    <section class="ink-section" aria-labelledby="ink-tl-h">${sectionLabel("Listened", "ink-tl-h")}<div class="ink-track__listened"><p class="ix-faint" role="status">${ts ? "Reading your rankings…" : esc(listeningNote(listening.state))}</p></div></section>
    <section class="ink-section" aria-labelledby="ink-tv-h">${sectionLabel("Lived", "ink-tv-h")}
      ${lived.length ? `<ol class="ink-lived-nights">${lived.map(({ c, pos, of }) => `<li data-night-id="${esc(c.id)}">${nightTicket(c, { label: `song ${pos} of ${of}`, lead: "venue" })}<p class="ink-legend ink-lived-nights__around"></p></li>`).join("")}</ol>
        <p class="ink-legend">From the confirmed setlists in your Archive.</p>`
        : `<p class="ix-faint">Not in the setlist of any night in your Archive${past.some((c) => (ctx.seenOf(c) || []).some(sameArtist)) ? "" : `: you have not seen ${esc(t.artist)} live yet`}.</p>`}
    </section>`, "ink-trackpage");
  ctx.playable(page.querySelector(".ink-track__play"), t.title, t.artist);

  let alive = true;
  const host = page.querySelector(".ink-track__listened");
  const match = (items) => (items || []).find((x) => titleKey(x.name) === tKey && sameArtist(x.artist)) || null;
  if (ts && typeof ctx.top === "function") {
    Promise.resolve(ctx.top("track", "all", 500)).catch(() => null).then((res) => {
      if (!alive) return;
      if (!res?.items) { host.innerHTML = `<p class="ix-faint">Your track rankings could not be read right now.</p>`; return; }
      const row = match(res.items);
      if (!row) { host.innerHTML = `<p class="ix-faint">Not among your 500 most played tracks of all time, so its count is not read here.</p>`; return; }
      const firstCh = chapters.find((c) => row.first_day >= c.start && row.first_day < c.end);
      host.innerHTML = `<dl class="ink-facts__list">
          <div class="ink-fact"><dt>Plays recorded</dt><dd>${Number(row.plays).toLocaleString("en-GB")}</dd></div>
          <div class="ink-fact"><dt>All-time rank</dt><dd>#${row.rank}</dd></div>
          ${row.first_day ? `<div class="ink-fact"><dt>First play</dt><dd><a ${routeAttrs("time", row.first_day)}>${esc(dayMonthYear(row.first_day))}</a>${firstCh ? ` · <a ${routeAttrs("chapter", firstCh.id)}>${esc(firstCh.title)}</a>` : ""}</dd></div>` : ""}
          ${row.last_day ? `<div class="ink-fact"><dt>Last play</dt><dd><a ${routeAttrs("time", row.last_day)}>${esc(dayMonthYear(row.last_day))}</a></dd></div>` : ""}
          ${row.active_days ? `<div class="ink-fact"><dt>Days played</dt><dd>${Number(row.active_days).toLocaleString("en-GB")}</dd></div>` : ""}
        </dl>
        <div class="ink-row"><button type="button" class="ix-btn ix-btn--quiet" data-years>Year by year</button></div>
        <ol class="ink-years ink-track__years" hidden></ol><p class="ink-legend ink-track__yl" hidden></p>`;
      const y0 = Number((row.first_day || "").slice(0, 4)), y1 = Number((row.last_day || "").slice(0, 4));
      const btn = host.querySelector("[data-years]");
      if (!y0 || !y1) { btn.remove(); return; }
      btn.addEventListener("click", async () => {
        btn.disabled = true; btn.textContent = "Reading…";
        const years = Array.from({ length: y1 - y0 + 1 }, (_, k) => String(y0 + k));
        const rows = await Promise.all(years.map((y) => Promise.resolve(ctx.top("track", y, 500)).catch(() => null)));
        if (!alive) return;
        const out = years.map((y, k) => ({ y, read: !!rows[k]?.items, r: match(rows[k]?.items) }));
        const max = Math.max(1, ...out.map((o) => o.r?.plays || 0));
        const ol = host.querySelector(".ink-track__years");
        ol.innerHTML = out.map((o) => `<li><span class="ink-years__y"><b>${o.y}</b></span>${o.r ? `<span class="ink-years__bar" style="--w:${(o.r.plays / max * 100).toFixed(1)}%"></span><span>${plural(o.r.plays, "play")} · #${o.r.rank}</span>`
          : o.read ? `<span class="ink-years__bar is-empty"></span><span>not in the year's top 500</span>` : `<span class="ink-years__bar is-unknown"></span><span>could not be read</span>`}</li>`).join("");
        ol.hidden = false;
        const legend = host.querySelector(".ink-track__yl");
        legend.textContent = "Plays per year from each year's top 500 tracks; a year where it is not in the top 500 shows no count.";
        legend.hidden = false;
        btn.remove();
      });
    });
  }
  // The Setlist You Lived, per night: plays before the night and after it.
  if (ts && lived.length) {
    for (const { c } of lived.slice(-12)) {
      Promise.resolve(ctx.tracksAround(aKeys, c.date)).catch(() => null).then((reading) => {
        if (!alive || !reading?.available) return;
        const r = (reading.tracks || []).find((x) => titleKey(x.title) === tKey);
        const p = page.querySelector(`[data-night-id="${CSS.escape(c.id)}"] .ink-lived-nights__around`);
        if (!p) return;
        p.textContent = r ? `${plural(r.plays_before, "play")} before the night${reading.weeks_after >= 4 ? ` · ${plural(r.plays_after, "play")} in the ${reading.weeks_after} weeks after` : ""}.`
          : "No plays of it found around the night.";
      });
    }
  }
  return { node: page, title: t.title, dispose() { alive = false; } };
}

// ---------------------------------------------------------------- Lived atlas (Realm 2.0)
// City centres (public coordinates, rounded to 0.01°). A city that is not
// here is listed below the map and not placed on it.
export const CITY_COORDS = Object.freeze({
  "Athens|Greece": [37.98, 23.73], "Thessaloniki|Greece": [40.64, 22.94],
  "Amsterdam|Netherlands": [52.37, 4.9], "Utrecht|Netherlands": [52.09, 5.12], "The Hague|Netherlands": [52.08, 4.3],
  "Rotterdam|Netherlands": [51.92, 4.48], "Haarlem|Netherlands": [52.38, 4.64], "Tilburg|Netherlands": [51.56, 5.09],
  "Nijmegen|Netherlands": [51.84, 5.86], "Arnhem|Netherlands": [51.98, 5.91], "Leeuwarden|Netherlands": [53.2, 5.8],
  "Amersfoort|Netherlands": [52.16, 5.39], "Eindhoven|Netherlands": [51.44, 5.47], "Helmond|Netherlands": [51.48, 5.66],
  "Maastricht|Netherlands": [50.85, 5.69], "Deventer|Netherlands": [52.26, 6.16], "Groningen|Netherlands": [53.22, 6.57],
  "Zwolle|Netherlands": [52.51, 6.09], "Nieuwegein|Netherlands": [52.03, 5.08],
  "Brussels|Belgium": [50.85, 4.35], "Antwerp|Belgium": [51.22, 4.4], "Dessel|Belgium": [51.24, 5.12],
  "Cologne|Germany": [50.94, 6.96], "Berlin|Germany": [52.52, 13.4], "Copenhagen|Denmark": [55.68, 12.57],
  "Milan|Italy": [45.46, 9.19], "London|United Kingdom": [51.51, -0.13], "Paris|France": [48.86, 2.35],
});

export function livedCities(past) {
  const m = new Map();
  for (const c of past) {
    if (!c.city) continue;
    const k = `${c.city}|${countryName(c.country)}`;
    const row = m.get(k) || { key: k, city: c.city, country: countryName(c.country), n: 0, first: c.date, last: c.date, venues: new Map(), at: CITY_COORDS[k] || null };
    row.n++; row.last = c.date;
    const v = venueKey(c);
    if (v) row.venues.set(v, (row.venues.get(v) || 0) + 1);
    m.set(k, row);
  }
  // The route: the cities in the order you first had a night there.
  const order = [...m.values()].sort((a, b) => a.first.localeCompare(b.first));
  const route = order.slice(1).map((c, i) => [order[i].key, c.key, c.first]);
  return { cities: [...m.values()], route };
}

function atlasSvg(cities, route, { lat0, lat1, lon0, lon1, label, all = false }) {
  const W = 360, H = Math.round(360 * ((lat1 - lat0) / ((lon1 - lon0) * Math.cos(((lat0 + lat1) / 2) * Math.PI / 180))));
  const x = (lon) => ((lon - lon0) / (lon1 - lon0)) * W, y = (lat) => H - ((lat - lat0) / (lat1 - lat0)) * H;
  const inside = (c) => c.at && c.at[0] >= lat0 && c.at[0] <= lat1 && c.at[1] >= lon0 && c.at[1] <= lon1;
  const by = new Map(cities.map((c) => [c.key, c]));
  const grat = [];
  const step = lon1 - lon0 > 8 ? 5 : 1;
  for (let lo = Math.ceil(lon0 / step) * step; lo <= lon1; lo += step) grat.push(`<line x1="${x(lo).toFixed(1)}" x2="${x(lo).toFixed(1)}" y1="0" y2="${H}"/>`);
  for (let la = Math.ceil(lat0 / step) * step; la <= lat1; la += step) grat.push(`<line y1="${y(la).toFixed(1)}" y2="${y(la).toFixed(1)}" x1="0" x2="${W}"/>`);
  // The whole map joins countries (a move or a trip abroad, once per pair);
  // the close-up joins the cities inside it.
  const edges = new Set(), lines = [];
  for (const [a, b] of route) {
    const A = by.get(a), B = by.get(b);
    if (!A?.at || !B?.at) continue;
    const k = all ? [a, b].sort().join(">") : [A.country, B.country].sort().join(">");
    if (edges.has(k) || (all ? !(inside(A) && inside(B)) : A.country === B.country)) continue;
    edges.add(k);
    const x1 = x(A.at[1]), y1 = y(A.at[0]), x2 = x(B.at[1]), y2 = y(B.at[0]);
    const mx = (x1 + x2) / 2 - (y2 - y1) * 0.18, my = (y1 + y2) / 2 + (x2 - x1) * 0.18;
    lines.push(`<path d="M${x1.toFixed(1)} ${y1.toFixed(1)}Q${mx.toFixed(1)} ${my.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}"/>`);
  }
  const topOfCountry = new Set();
  for (const c of [...cities].sort((p, q) => q.n - p.n)) if (![...topOfCountry].some((k) => by.get(k).country === c.country)) topOfCountry.add(c.key);
  const max = Math.max(1, ...cities.map((c) => c.n));
  const placed = cities.filter(inside).sort((a, b) => b.n - a.n);
  const boxes = [];
  const dots = placed.map((c) => {
    const cx = x(c.at[1]), cy = y(c.at[0]), r = 2.5 + Math.sqrt(c.n / max) * 7;
    let lab = "";
    if (all || topOfCountry.has(c.key)) {
      const w = c.city.length * 5.6 + 18, right = cx + r + 2 + w < W, bx = right ? cx + r + 2 : cx - r - 2 - w, by2 = cy - 5;
      const hit = boxes.some((b) => bx < b[0] + b[2] && bx + w > b[0] && by2 < b[1] + 11 && by2 + 11 > b[1]);
      if (!hit && bx >= 0) { boxes.push([bx, by2, w]); lab = `<text x="${(right ? bx : bx + w).toFixed(1)}" y="${(cy + 3.5).toFixed(1)}"${right ? "" : ' text-anchor="end"'}>${esc(c.city)} <tspan>${c.n}</tspan></text>`; }
    }
    return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}"/>${lab}`;
  });
  return `<svg class="ink-atlas__svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}"><g class="ink-atlas__grat">${grat.join("")}</g><g class="ink-atlas__route">${lines.join("")}</g><g class="ink-atlas__cities">${dots.join("")}</g></svg>`;
}

/**
 * Story › Places, "Where you've been": the route of first visits on the map,
 * and every city with its venues. Markup only; places.js lays it out.
 */
export function livedAtlas(ctx) {
  const { past } = storyState(ctx);
  const { cities, route } = livedCities(past);
  const placed = cities.filter((c) => c.at);
  const lats = placed.map((c) => c.at[0]), lons = placed.map((c) => c.at[1]);
  const pad = 1.2;
  const frame = placed.length ? { lat0: Math.min(...lats) - pad, lat1: Math.max(...lats) + pad, lon0: Math.min(...lons) - pad * 1.6, lon1: Math.max(...lons) + pad * 1.6 } : null;
  const nl = placed.filter((c) => c.country === "Netherlands");
  const countries = new Set(cities.map((c) => c.country));
  const html = `
    ${frame ? `<section class="ink-section" aria-labelledby="ink-map-h">${sectionLabel("The route", "ink-map-h")}
      <figure class="ink-atlas">${atlasSvg(cities, route, { ...frame, label: "Cities with nights, placed by their real coordinates, joined in the order you went" })}</figure>
      ${nl.length > 2 ? `<figure class="ink-atlas is-inset"><figcaption class="ix-kicker">The Netherlands, closer</figcaption>${atlasSvg(cities, route, { lat0: 50.7, lat1: 53.5, lon0: 3.3, lon1: 7.2, label: "Cities with nights in the Netherlands", all: true })}</figure>` : ""}
      <p class="ink-legend">Each point is a city at its real coordinates (grid: 5°, 1° in the close-up), sized by its nights. Arcs join places in the order you first went there. No coastline is drawn yet.</p>
      ${cities.length > placed.length ? `<p class="ink-legend">Not placed (no coordinates yet): ${esc(cities.filter((c) => !c.at).map((c) => c.city).join(", "))}.</p>` : ""}
    </section>` : ""}
    <section class="ink-section" aria-labelledby="ink-cities-h">${sectionLabel("Cities", "ink-cities-h")}
      ${cities.length ? `<ol class="ink-cities">${cities.sort((a, b) => b.n - a.n || a.first.localeCompare(b.first)).map((c) => `<li><div class="ink-cities__head"><a ${routeAttrs("city", c.key)}><b>${esc(c.city)}</b></a><span>${esc(c.country)} · ${plural(c.n, "night")} · ${esc(yearsOf(c.first.slice(0, 4), c.last.slice(0, 4)))}</span></div>
        <p class="ink-names-inline">${[...c.venues.entries()].sort((a, b) => b[1] - a[1]).map(([v, n]) => `<a ${routeAttrs("venue", v)}>${esc(v)}</a>${n > 1 ? ` <small>×${n}</small>` : ""}`).join(`<span aria-hidden="true"> · </span>`)}</p></li>`).join("")}</ol>` : `<p class="ix-faint">No nights in the Archive yet.</p>`}
    </section>`;
  return { html, nights: past.length, cities: cities.length, countries: countries.size };
}

/**
 * Story › Places, "Where the music comes from": under the Realm, the
 * countries by artists, plays and nights (only artists whose origin is known).
 */
export function musicOrigins(ctx) {
  const { past, ts } = storyState(ctx);
  const origins = ctx.origins() || {};
  const seenSet = new Set();
  for (const c of past) for (const n of ctx.seenOf(c) || []) for (const k of artistKeys(n)) seenSet.add(k);
  const from = new Map();
  for (const [k, o] of Object.entries(origins)) {
    if (!o?.countryName) continue;
    const s = ts ? seriesFor(ts, o.name || k) : null;
    const plays = s ? Object.values(s.weeks || {}).reduce((a, n) => a + (Number(n) || 0), 0) : 0;
    const seenIt = artistKeys(o.name || k).some((x) => seenSet.has(x));
    if (!plays && !seenIt) continue;
    const row = from.get(o.countryName) || { country: o.countryName, artists: 0, plays: 0, seen: 0 };
    row.artists++; row.plays += plays; if (seenIt) row.seen++;
    from.set(o.countryName, row);
  }
  const fromRows = [...from.values()].sort((a, b) => b.plays - a.plays || b.seen - a.seen).slice(0, 16);
  if (!fromRows.length) return "";
  return `<section class="ink-section" aria-labelledby="ink-from-h">${sectionLabel("By country", "ink-from-h")}
      <table class="ink-table"><thead><tr><th scope="col">Country</th><th scope="col">Artists</th>${ts ? `<th scope="col">Plays</th>` : ""}<th scope="col">Seen live</th></tr></thead>
      <tbody>${fromRows.map((r) => `<tr><th scope="row">${esc(r.country)}</th><td>${r.artists}</td>${ts ? `<td>${r.plays.toLocaleString("en-GB")}</td>` : ""}<td>${r.seen}</td></tr>`).join("")}</tbody></table>
      <p class="ink-legend">Only artists whose country of origin is known (${Object.keys(origins).length.toLocaleString("en-GB")} artists so far)${ts ? "" : "; plays appear when your listening can be read"}.</p></section>`;
}
