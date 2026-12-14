// story-page.js — Story › Time (Master Spec §4.6, §4.7).
//
// The Listening Landscape (your real plays per month, unknown time left
// unknown, the years before any listening as bare ground, nights as points,
// chapters as named regions), the Chapters, the Time Machine and the years
// (each year holds its Year in Record; the annual book prints them all).
// Archive and Places are the other two views of Story.

import { chaptersOf, linerNotes } from "./story-model.js";
import { landscapePoints, renderLandscape, chapterCover, LAND_LEGEND, roman } from "./story-ui.js";
import { esc, node, icon, sectionLabel, landscapeArt, plural, routeAttrs, wireDoors, listeningNote, dayMonthYear, finishPage } from "./ui.js";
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
  // Every year from the first night or play to this one, newest first.
  const yearList = Array.from({ length: years }, (_, i) => String(Number(today.slice(0, 4)) - i));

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
      <p class="ink-legend">Proposed from your data: a move abroad, a lasting change in who you play, the start of unknown time. Open one to rename it.</p></section>
    <section class="ink-section" aria-labelledby="ink-tm-h">${sectionLabel("Time Machine", "ink-tm-h")}
      <form class="ink-tm" novalidate>
        <label class="ix-label ix-label--bare" for="ink-tm-date">Go to a day</label>
        <div class="ink-row"><input class="ix-input ink-tm__date" id="ink-tm-date" type="date" min="${esc(first)}" max="${esc(today)}" value="${esc(today)}" required>
        <button class="ix-btn ix-btn--solid" type="submit">Go</button></div>
      </form>
      <p class="ink-row"><a class="ink-door" ${routeAttrs("time", today)}>This week, every year ${icon("arrow")}</a></p>
    </section>
    <section class="ink-section" aria-labelledby="ink-years-h">${sectionLabel("Years", "ink-years-h")}
      <p class="ink-row"><a class="ink-door" ${routeAttrs("year", yearList[0])}>${esc(yearList[0])} so far ${icon("arrow")}</a>
        ${ctx.wrapped?.available?.() ? `<button type="button" class="ix-btn ix-btn--quiet" data-wrapped-all>All years, on record</button>` : ""}</p>
      <ol class="ink-yearlist">${yearList.map((y) => `<li><a ${routeAttrs("year", y)}>${esc(y)}</a></li>`).join("")}</ol>
      <p class="ink-row"><a class="ink-door ink-print-door" ${routeAttrs("book", "all")}>${icon("note")} Print the annual book</a></p>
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

  page.querySelector("[data-wrapped-all]")?.addEventListener("click", () => ctx.wrapped.open("all"));

  wireDoors(page, ctx.openRoute);
  finishPage(page, { sectionsToo: false });
  host.replaceChildren(page);
}
