// story-page.js — STORY, the Landscape lens (Master Spec §4.6, §4.7).
//
// The Listening Landscape (your real plays per month, unknown time left
// unknown, the years before any listening as bare ground, nights as points,
// chapters as named regions), the Chapters, the Time Machine, and the doors
// to the collections: the lived atlas, the years, the book, the Passport and
// Discover. Self, Archive and Realm stay one tap away in the lens bar.

import { chaptersOf, linerNotes } from "./story-model.js";
import { landscapePoints, renderLandscape, chapterCover, LAND_LEGEND, roman } from "./story-ui.js";
import { esc, node, icon, sectionLabel, landscapeArt, plural, routeAttrs, wireDoors, listeningNote, dayMonthYear } from "./ui.js";
import { loadInkStyles } from "./styles.js";

const STORY_CSS = [["css/ink-story.css", "ink-story-css"]];
let memo = null;

/** Chapters are worth computing once per data change, not per redraw. */
function storyData(ctx) {
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const archive = ctx.archive();
  const today = ctx.today();
  const key = [ts, archive, archive.length, today, JSON.stringify(ctx.names || {})];
  if (memo && memo.key.every((v, i) => v === key[i])) return memo.value;
  const chapters = chaptersOf({ ts, archive, seenOf: ctx.seenOf, today, names: ctx.names || {} });
  const land = landscapePoints({ ts, archive, today });
  memo = { key, value: { listening, ts, archive, today, chapters, land } };
  return memo.value;
}

export function renderStory(host, ctx) {
  const doc = host.ownerDocument;
  void loadInkStyles(doc, STORY_CSS);
  const { listening, ts, archive, today, chapters, land } = storyData(ctx);
  const past = archive.filter((c) => c?.date && c.date <= today);
  if (!ctx.ready().archive) {
    host.replaceChildren(node(doc, `<div class="ink-story"><p class="ix-faint ink-note" role="status">Reading your Archive…</p></div>`));
    return;
  }
  const first = [past[0]?.date, ts ? land.points.find((p) => p.kind === "listened")?.id : null].filter(Boolean).sort()[0] || today;
  const years = Number(today.slice(0, 4)) - Number(first.slice(0, 4)) + 1;
  const artists = ts ? Object.keys(ts.artists || {}).length : null;
  const latestFull = String(Number(today.slice(0, 4)) - (today.slice(5) < "12-01" ? 1 : 0));

  const page = node(doc, `<div class="ink-story">
    <header class="ix-plate ink-story__plate">
      ${landscapeArt(false)}
      <span class="ix-kicker">Story</span>
      <h2 class="ix-title ink-story__title">Your record, as a landscape</h2>
      <dl class="ink-story__counts">
        <div><dt>Years</dt><dd>${years}</dd></div>
        <div><dt>Nights</dt><dd>${past.length.toLocaleString("en-GB")}</dd></div>
        <div><dt>Artists played</dt><dd>${artists === null ? "—" : artists.toLocaleString("en-GB")}</dd></div>
        <div><dt>Chapters</dt><dd>${chapters.length}</dd></div>
      </dl>
    </header>
    <section class="ink-section ink-story__land" aria-labelledby="ink-land-h">${sectionLabel("The Listening Landscape", "ink-land-h")}</section>
    <section class="ink-section" aria-labelledby="ink-ch-h">${sectionLabel("Chapters", "ink-ch-h")}<ol class="ink-chapters"></ol>
      <p class="ink-legend">Chapters are proposed from your data: a move to another country in the Archive, a lasting change in who you play, the start of unknown time. Open one to rename it.</p></section>
    <section class="ink-section" aria-labelledby="ink-tm-h">${sectionLabel("Time Machine", "ink-tm-h")}
      <form class="ink-tm" novalidate>
        <label class="ix-label ix-label--bare" for="ink-tm-date">Go to a day</label>
        <div class="ink-row"><input class="ix-input ink-tm__date" id="ink-tm-date" type="date" min="${esc(first)}" max="${esc(today)}" value="${esc(today)}" required>
        <button class="ix-btn ix-btn--solid" type="submit">Go</button></div>
      </form>
      <p class="ink-row"><a class="ink-door" ${routeAttrs("time", today)}>This week, every year ${icon("arrow")}</a></p>
    </section>
    <section class="ink-section" aria-labelledby="ink-col-h">${sectionLabel("Collections", "ink-col-h")}
      <ul class="ink-related ink-collections">
        <li><a class="ink-related__door" ${routeAttrs("atlas", "lived")}><span class="ink-related__name">The lived atlas</span><span class="ink-related__why">Realm 2.0 · your cities and venues in the order you reached them, and where your music comes from</span>${icon("arrow")}</a></li>
        <li><a class="ink-related__door" ${routeAttrs("year", latestFull)}><span class="ink-related__name">${esc(latestFull)} in record and live</span><span class="ink-related__why">One year: what you played and the nights you lived</span>${icon("arrow")}</a></li>
        <li><a class="ink-related__door" ${routeAttrs("book", "all")}><span class="ink-related__name">The annual book</span><span class="ink-related__why">Every year on its own page, ready to print</span>${icon("arrow")}</a></li>
        <li><a class="ink-related__door" ${routeAttrs("passport", "me")}><span class="ink-related__name">Concert Passport</span><span class="ink-related__why">A stamp for every country, city and venue</span>${icon("arrow")}</a></li>
        <li><a class="ink-related__door" ${routeAttrs("discover", "me")}><span class="ink-related__name">Discover</span><span class="ink-related__why">The rabbit hole: related artists and the nights coming up for them</span>${icon("arrow")}</a></li>
      </ul>
    </section>
  </div>`);

  // ---- the Landscape
  const landHost = page.querySelector(".ink-story__land");
  if (!ts) landHost.append(node(doc, `<p class="ix-faint ink-note" role="status">${esc(listeningNote(listening.state))} Until then the landscape shows the nights alone.</p>`));
  const detail = node(doc, `<div class="ink-land__detail" hidden></div>`);
  const fig = renderLandscape(doc, land, {
    chapters,
    title: "Your Listening Landscape",
    onPick(point, nights, chapterId) {
      if (chapterId) { ctx.openRoute({ kind: "chapter", id: chapterId }); return; }
      if (!point) return;
      const y = point.id.slice(0, 4);
      const day = point.id.length === 7 ? `${point.id}-15` : point.id;
      detail.hidden = false;
      detail.innerHTML = `<p class="ink-row">
          <a class="ink-door" ${routeAttrs("year", y)}>${esc(y)} ${icon("arrow")}</a>
          ${point.kind !== "unread" ? `<a class="ink-door" ${routeAttrs("time", day > today ? today : day)}>Time Machine ${icon("arrow")}</a>` : ""}
        </p>
        ${nights.length ? `<ul class="ink-plain-list">${nights.slice(0, 6).map((c) => `<li><a href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">${esc(c.isFestival && c.festivalName ? c.festivalName : ctx.displayArtist(c))}</a>, ${esc(c.venue || "")} · ${esc(dayMonthYear(c.date))}</li>`).join("")}</ul>` : ""}`;
    },
  });
  landHost.append(fig, detail, node(doc, `<p class="ink-legend">${esc(ts ? LAND_LEGEND : "Points are nights out. Listening is not shown because it could not be read; nothing is drawn in its place.")}</p>`));

  // ---- Chapters
  const ol = page.querySelector(".ink-chapters");
  for (const ch of chapters) {
    const [lead] = linerNotes(ch).slice(ch.kind === "listened" ? 2 : 1);
    ol.append(node(doc, `<li><a class="ink-chapter-card" ${routeAttrs("chapter", ch.id)} aria-label="Chapter ${roman(ch.number)}: ${esc(ch.title)}">
      ${chapterCover(ch)}
      <span class="ink-chapter-card__facts">${ch.kind === "listened" ? `${plural(ch.plays, "play")} · ` : ""}${plural(ch.nights.length, "night")}</span>
      ${lead ? `<span class="ink-chapter-card__line">${esc(lead)}</span>` : ""}
    </a></li>`));
  }
  if (!chapters.length) ol.replaceWith(node(doc, `<p class="ix-faint">No chapters yet: the Archive and the listening history are empty.</p>`));

  // ---- Time Machine
  page.querySelector(".ink-tm").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = page.querySelector(".ink-tm__date").value;
    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v <= today) ctx.openRoute({ kind: "time", id: v });
  });

  wireDoors(page, ctx.openRoute);
  host.replaceChildren(page);
}
