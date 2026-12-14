// today.js — Today, the daily edition (Master Spec §4.1).
//
// Blocks, in this order, each only when it exists:
//   The morning after   a Going night in the last 7 days not yet settled
//   Tonight / This week your nights (Going), with tonight's running order
//   Coming up           the next night, when none falls this week
//   From the archive    a real anniversary ("7 years ago this week"), else a
//                       real night picked for the day; the minimum of a day
//   The Echo            the newest night with an Echo that passed its checks
//   Unfinished business artists you play a lot and never saw, with a date
// Nothing is invented: no filler, no placeholder stories.

import { scheduleRows } from "../concert-schedule.js";
import { artistKeys, seriesFor } from "./artist-identity.js";
import { echoFor, echoSentence, renderEcho, ECHO_LABEL } from "./echo.js";
import { unfinishedBusiness } from "./unfinished.js";
import { esc, node, icon, sectionLabel, landscapeArt, longDate, shortDate, plural, dayMonthYear } from "./ui.js";

export const TODAY = Object.freeze({ weekDays: 7, morningDays: 7, anniversaryDays: 3, echoMinDays: 14, echoMaxDays: 180, unfinished: 3 });
const ECHO_NEWS = new Set(["rise", "sustained", "return", "discovered"]);
const DAY = 86_400_000;

const t = (iso) => Date.parse(`${iso}T00:00:00Z`);
const addDays = (iso, n) => new Date(t(iso) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((t(b) - t(a)) / DAY);

/** Day-of-year distance between two dates, ignoring the year (wraps at New Year). */
export function calendarDistance(iso, today) {
  const [, m, d] = iso.split("-").map(Number);
  const y = Number(today.slice(0, 4));
  const leap = (yy) => yy % 4 === 0 && (yy % 100 !== 0 || yy % 400 === 0);
  let best = Infinity;
  for (const yy of [y - 1, y, y + 1]) {
    const dd = m === 2 && d === 29 && !leap(yy) ? 28 : d;      // 29 February in a common year
    const same = `${yy}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    best = Math.min(best, Math.abs(daysBetween(today, same)));
  }
  return best;
}

/** A stable pick for the day: the same night all day, another one tomorrow. */
export function dayPick(list, today) {
  if (!list.length) return null;
  let h = 2166136261;
  for (const ch of today) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return list[h % list.length];
}

function roleOf(c, name) {
  const keys = artistKeys(name);
  if (!c.isFestival && artistKeys(c.artist).some((k) => keys.includes(k))) return "headliner";
  if ((c.supportingArtists || []).some((n) => artistKeys(n).some((k) => keys.includes(k)))) return "support";
  return "festival";
}

/**
 * The blocks of the day (pure; tested). `timeseries` is the vault view, or
 * null when listening is not available (then there is no Echo block).
 */
export function todayModel({ today, planned = [], archive = [], seenOf = () => [], timeseries = null }) {
  const end = (c) => c.endDate || c.date;
  const going = planned.filter((c) => c?.date).slice().sort((a, b) => a.date.localeCompare(b.date));
  const tonight = going.filter((c) => c.date <= today && end(c) >= today);
  const week = going.filter((c) => c.date > today && c.date <= addDays(today, TODAY.weekDays));
  const next = !tonight.length && !week.length ? going.find((c) => c.date > today) || null : null;
  const morning = going.filter((c) => end(c) < today && end(c) >= addDays(today, -TODAY.morningDays))
    .sort((a, b) => end(b).localeCompare(end(a)));

  const past = archive.filter((c) => c?.date && c.date < today);
  let fromArchive = null;
  const near = past.map((c) => ({ c, dist: calendarDistance(c.date, today), years: Number(today.slice(0, 4)) - Number(c.date.slice(0, 4)) }))
    .filter((x) => x.years >= 1 && x.dist <= TODAY.anniversaryDays)
    .sort((a, b) => a.dist - b.dist || b.years - a.years || a.c.id.localeCompare(b.c.id));
  if (near.length) {
    const { c, dist, years } = near[0];
    fromArchive = { c, kind: "anniversary", label: `${plural(years, "year")} ago ${dist === 0 ? "today" : "this week"}` };
  } else {
    const c = dayPick(past.slice().sort((a, b) => a.id.localeCompare(b.id)), today);
    if (c) fromArchive = { c, kind: "pick", label: "From the archive" };
  }

  let echo = null;
  if (timeseries) {
    const recent = past.filter((c) => { const d = daysBetween(c.date, today); return d >= TODAY.echoMinDays && d <= TODAY.echoMaxDays; })
      .sort((a, b) => b.date.localeCompare(a.date));
    outer: for (const c of recent) {
      for (const name of seenOf(c) || []) {
        const e = echoFor(timeseries, seriesFor(timeseries, name), c.date, { today, role: roleOf(c, name) });
        if (e.state === "ready" && !e.quiet && ECHO_NEWS.has(e.category)) { echo = { c, name, e }; break outer; }
      }
    }
  }
  return { today, tonight, week, next, morning, fromArchive, echo };
}

// ---------------------------------------------------------------- render

function runningOrderMini(c) {
  let rows = [];
  try { rows = scheduleRows(c).rows || []; } catch { rows = []; }
  if (!rows.length) return "";
  return `<ol class="ink-today__run">${rows.map((r) => `<li><span>${esc(r.label)}</span><span class="ink-today__time">${r.time ? esc(r.time) : "time not announced"}</span></li>`).join("")}</ol>`;
}

function morningBlock(c, ctx) {
  const title = ctx.displayArtist(c);
  return `<section class="ink-today__block ix-plate ink-today__plate" aria-label="The morning after">
    ${landscapeArt()}
    <div class="ink-today__plate-copy">
      <p class="ix-kicker">The morning after</p>
      <h2 class="ink-today__title">${esc(title)}</h2>
      <p class="ink-today__place">${esc([c.venue, c.city].filter(Boolean).join(", "))} · ${esc(dayMonthYear(c.endDate || c.date))}</p>
      <a class="ix-btn ix-btn--accent" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">Were you there?</a>
    </div>
  </section>`;
}

function tonightBlock(c, ctx) {
  const title = ctx.displayArtist(c);
  return `<section class="ink-today__block ix-plate ink-today__plate" aria-label="Tonight">
    ${landscapeArt()}
    <div class="ink-today__plate-copy">
      <p class="ix-kicker">Tonight</p>
      <h2 class="ink-today__title">${esc(title)}</h2>
      <p class="ink-today__place">${esc([c.isFestival && c.festivalName ? c.festivalName : c.venue, c.city].filter(Boolean).join(", "))}</p>
      ${runningOrderMini(c)}
      <a class="ix-btn ix-btn--accent" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">Open the night</a>
    </div>
  </section>`;
}

function weekTickets(list, label, ctx, today) {
  return `<section class="ink-today__block" aria-label="${esc(label)}">
    ${sectionLabel(label)}
    <div class="ink-today__tickets">${list.map((c) => {
      const d = shortDate(c.date), n = daysBetween(today, c.date);
      return `<a class="ix-ticket ink-today__ticket" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">
        <span class="ix-ticket__date ink-today__date"><span class="ink-today__wd">${d.weekday}</span><span class="ink-today__d">${d.day}</span><span class="ink-today__m">${d.month}</span></span>
        <span class="ix-ticket__main">
          <span class="ix-ticket__venue">${esc(ctx.displayArtist(c))}</span>
          <span class="ix-ticket__city">${esc([c.isFestival && c.festivalName ? c.festivalName : c.venue, c.city].filter(Boolean).join(", "))}</span>
          <span class="ink-today__when">${n === 1 ? "Tomorrow" : `In ${n} days`}${c.practical?.ticketBought === true ? " · you have a ticket" : ""}</span>
        </span>
        <span class="ix-ticket__stub">${icon("ticket")}</span>
      </a>`;
    }).join("")}</div>
  </section>`;
}

function archiveBlock({ c, label }, ctx) {
  const title = ctx.displayArtist(c);
  const photo = (typeof c.nightPhoto === "string" && /^assets\/nights\/[A-Za-z0-9._-]+\.jpg$/.test(c.nightPhoto) ? c.nightPhoto : null) || ctx.imageFor(c);
  return `<section class="ink-today__block" aria-label="From the archive">
    ${sectionLabel(label)}
    <a class="ink-today__memory" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">
      ${photo ? `<span class="ink-today__photo"><img src="${esc(photo)}" alt="" loading="lazy" decoding="async"></span>` : `<span class="ink-today__photo is-empty">${landscapeArt()}</span>`}
      <span class="ink-today__memory-copy">
        <span class="ink-today__title">${esc(title)}</span>
        <span class="ink-today__place">${esc([c.venue, c.city].filter(Boolean).join(", "))}</span>
        <span class="ink-today__when">${esc(longDate(c.date))}</span>
      </span>
    </a>
  </section>`;
}

function echoBlock(doc, { c, name, e }, ctx) {
  const s = node(doc, `<section class="ink-today__block" aria-label="The Echo">
    ${sectionLabel("The Echo")}
    <p class="ink-echo-item__head"><a href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">${esc(name)} · ${esc(dayMonthYear(c.date))}</a>
      <span class="ix-chip ink-echo-item__cat">${esc(ECHO_LABEL[e.category])}${e.provisional ? " · so far" : ""}</span></p>
  </section>`);
  s.append(renderEcho(doc, e, { label: name, compact: true }));
  s.append(node(doc, `<p class="ix-lede ink-echo-item__line">${esc(echoSentence(e))}</p>`));
  return s;
}

function unfinishedBlock(list) {
  return `<section class="ink-today__block" aria-label="Unfinished business">
    ${sectionLabel("Unfinished business")}
    <ul class="ink-related">${list.map((a) => {
      const next = a.upcoming[0], d = shortDate(next.date);
      const where = next.isFestival && next.festivalName ? next.festivalName : next.venue;
      return `<li><a class="ink-related__door" href="#/artist/${encodeURIComponent(a.key)}" data-artist="${esc(a.key)}">
        <span class="ink-related__name">${esc(a.name)}</span>
        <span class="ink-related__why">${d.day} ${d.month} ${d.year} · ${esc(where)}${next.city ? `, ${esc(next.city)}` : ""}<br>${esc(a.reason)}</span>${icon("arrow")}</a></li>`;
    }).join("")}</ul>
  </section>`;
}

/** Draw Today into `host`. `ctx` is app.js's inkContext() plus Today's doors. */
export function renderToday(host, ctx) {
  const doc = host.ownerDocument;
  const today = ctx.today();
  const listening = ctx.listening();
  const ready = ctx.ready();
  const m = todayModel({ today, planned: ctx.planned(), archive: ctx.archive(), seenOf: ctx.seenOf,
    timeseries: listening.state === "ready" ? listening.timeseries : null });

  const nights = m.tonight.length + m.week.length;
  const status = m.tonight.length ? "A night out tonight."
    : m.week.length ? `${plural(m.week.length, "night")} this week.`
    : m.next ? `Next night in ${plural(daysBetween(today, m.next.date), "day")}.` : "";
  const decide = ctx.deciding();

  const page = node(doc, `<div class="ink-strata ink-today__inner">
    <header class="ink-today__head">
      <p class="ix-label">${esc(longDate(today))}</p>
      ${status ? `<p class="ink-today__status">${esc(status)}</p>` : ""}
    </header>
    <div class="ink-today__blocks"></div>
  </div>`);
  const blocks = page.querySelector(".ink-today__blocks");
  const add = (html) => { if (html) blocks.append(typeof html === "string" ? node(doc, html) : html); };

  for (const c of m.morning) add(morningBlock(c, ctx));
  for (const c of m.tonight) add(tonightBlock(c, ctx));
  if (m.week.length) add(weekTickets(m.week, nights > m.week.length ? "Later this week" : "This week", ctx, today));
  if (m.next) add(weekTickets([m.next], "Coming up", ctx, today));
  if (decide > 0) add(`<section class="ink-today__block ink-today__decide"><button type="button" class="ink-related__door" data-live="stage">
      <span class="ink-related__name">${esc(plural(decide, "night"))} to decide</span><span class="ink-related__why">In Live, Deciding</span>${icon("arrow")}</button></section>`);
  if (m.fromArchive) add(archiveBlock(m.fromArchive, ctx));
  if (m.echo) add(echoBlock(doc, m.echo, ctx));
  if (!ready.archive || !ready.planned) add(`<p class="ix-faint ink-today__loading" role="status">Your nights are still loading…</p>`);

  // Unfinished business needs the concert listings (large): only with the
  // listening view ready, and when the phone is idle.
  const unfinishedHost = doc.createElement("div");
  blocks.append(unfinishedHost);
  if (listening.state === "ready") {
    const idle = globalThis.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
    idle(async () => {
      if (!unfinishedHost.isConnected) return;
      const catalogue = await ctx.catalogue();
      if (!unfinishedHost.isConnected) return;
      const list = unfinishedBusiness({ timeseries: listening.timeseries, archive: ctx.archive(), seenOf: ctx.seenOf,
        planned: ctx.planned(), catalogue, today, limit: TODAY.unfinished });
      if (list.length) unfinishedHost.replaceWith(node(doc, unfinishedBlock(list)));
    });
  }

  page.addEventListener("click", (e) => {
    const night = e.target.closest?.("a[data-night]");
    const artist = e.target.closest?.("a[data-artist]");
    const live = e.target.closest?.("[data-live]");
    if (night) { e.preventDefault(); ctx.openRoute({ kind: "night", id: night.dataset.night }); }
    else if (artist) { e.preventDefault(); ctx.openRoute({ kind: "artist", id: artist.dataset.artist }); }
    else if (live) { ctx.openLive(live.dataset.live); }
  });
  // Today redraws as data arrives: a block that has not changed keeps its
  // node, so photos do not reload and the screen does not flicker.
  const kept = new Map();
  for (const b of host.querySelectorAll(".ink-today__head, .ink-today__blocks > section")) kept.set(b.outerHTML, b);
  for (const b of [page.querySelector(".ink-today__head"), ...blocks.querySelectorAll(":scope > section")]) {
    const same = kept.get(b.outerHTML);
    if (same) { b.replaceWith(same); kept.delete(b.outerHTML); }
  }
  host.replaceChildren(page);
}
