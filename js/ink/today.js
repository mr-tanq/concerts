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
import { trustedSetlists } from "./setlist-lived.js";
import { esc, node, icon, sectionLabel, landscapeArt, longDate, shortDate, plural, dayMonthYear } from "./ui.js";

export const TODAY = Object.freeze({ weekDays: 7, morningDays: 7, anniversaryDays: 3, echoMinDays: 14, echoMaxDays: 180, unfinished: 5 });   // unfinished: the same five as Live › Discover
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
/**
 * Days from today to the nearest anniversary of `iso` (ignoring the year):
 * 0 today, positive still to come, negative already past. Also gives the
 * year that anniversary falls in.
 */
export function calendarOffset(iso, today) {
  const [, m, d] = iso.split("-").map(Number);
  const y = Number(today.slice(0, 4));
  const leap = (yy) => yy % 4 === 0 && (yy % 100 !== 0 || yy % 400 === 0);
  let best = null;
  for (const yy of [y - 1, y, y + 1]) {
    const dd = m === 2 && d === 29 && !leap(yy) ? 28 : d;      // 29 February in a common year
    const offset = daysBetween(today, `${yy}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`);
    if (!best || Math.abs(offset) < Math.abs(best.offset) || (Math.abs(offset) === Math.abs(best.offset) && offset > best.offset)) best = { offset, year: yy };
  }
  return best;
}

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
  // An anniversary shows on its day and in the days before it, never after it
  // has passed: then the day's own pick from the archive takes its place.
  const near = past.map((c) => { const { offset, year } = calendarOffset(c.date, today); return { c, dist: offset, years: year - Number(c.date.slice(0, 4)) }; })
    .filter((x) => x.years >= 1 && x.dist >= 0 && x.dist <= TODAY.anniversaryDays)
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

/**
 * The songs of a remembered night, for a playlist: only the night's own
 * setlists (every artist you saw), never a likely setlist from another show.
 * In the order they were played, each song once per artist.
 */
export function memorySongs(results) {
  const seen = new Set(), songs = [];
  for (const r of results || []) {
    if (!r?.artist || r.matchType === "similar-show" || r.matchType === "tour-reference") continue;
    for (const set of Array.isArray(r.sets) ? r.sets : []) for (const song of Array.isArray(set?.songs) ? set.songs : []) {
      const name = String(song ?? "").trim().replace(/\s+/g, " ");
      const key = `${r.artist.toLowerCase()}|${name.toLowerCase()}`;
      if (!name || seen.has(key)) continue;
      seen.add(key);
      songs.push({ name, artist: r.artist });
    }
  }
  return songs;
}

const SPOTIFY_MARK = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="12" fill="#1db954"/><path d="M5.5 9.2c4.2-1.2 9-.9 13 1.4M6.2 12.6c3.5-1 7.3-.7 10.5 1.2M7 15.8c2.8-.8 5.6-.5 8.2.9" fill="none" stroke="#000" stroke-width="1.6" stroke-linecap="round"/></svg>`;

/** The memory, with a quiet Spotify button when the night's setlist is known. */
function memoryItem(doc, item, ctx) {
  const s = node(doc, archiveItem(item, ctx));
  const c = item.c;
  if (typeof ctx.setlist !== "function" || typeof ctx.nightPlaylist !== "function") return s;
  const songs = memorySongs(trustedSetlists(ctx.setlist(c.id), c, ctx.seenOf?.(c) || [], (n) => artistKeys(n)[0]));
  if (!songs.length) return s;
  const head = node(doc, `<div class="ink-today__memory-head"></div>`);
  const btn = node(doc, `<button type="button" class="ink-today__spotify" aria-label="Spotify playlist of this night's setlist (${songs.length} songs)" title="Spotify playlist of this night's setlist"><span class="ink-today__spotify-ring">${SPOTIFY_MARK}</span></button>`);
  const status = node(doc, `<p class="ink-legend ink-today__spotify-status" role="status" aria-live="polite"></p>`);
  const kicker = s.querySelector(".ink-today__kicker");
  kicker.replaceWith(head);
  head.append(kicker, btn);
  btn.addEventListener("click", async () => {
    btn.disabled = true; btn.setAttribute("aria-busy", "true");
    status.textContent = "Creating Spotify playlist…";
    try { status.textContent = await ctx.nightPlaylist(songs, c); }
    catch (err) { status.textContent = err.message; }
    finally { btn.disabled = false; btn.removeAttribute("aria-busy"); }
  });
  s.append(status);
  return s;
}

function archiveItem({ c, label }, ctx) {
  const title = ctx.displayArtist(c);
  const photo = (typeof c.nightPhoto === "string" && /^assets\/nights\/[A-Za-z0-9._-]+\.jpg$/.test(c.nightPhoto) ? c.nightPhoto : null) || ctx.imageFor(c);
  return `<div class="ink-today__item" aria-label="${esc(label)}">
    <p class="ix-kicker ink-today__kicker">${esc(label)}</p>
    <a class="ink-today__memory" href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">
      ${photo ? `<span class="ink-today__photo"><img src="${esc(photo)}" alt="" loading="lazy" decoding="async"></span>` : `<span class="ink-today__photo is-empty">${landscapeArt()}</span>`}
      <span class="ink-today__memory-copy">
        <span class="ink-today__title">${esc(title)}</span>
        <span class="ink-today__place">${esc([c.venue, c.city].filter(Boolean).join(", "))}</span>
        <span class="ink-today__when">${esc(longDate(c.date))}</span>
      </span>
    </a>
  </div>`;
}

function echoItem(doc, { c, name, e }) {
  const s = node(doc, `<div class="ink-today__item" aria-label="The Echo">
    <p class="ix-kicker ink-today__kicker">The Echo</p>
    <p class="ink-echo-item__head"><a href="#/night/${encodeURIComponent(c.id)}" data-night="${esc(c.id)}">${esc(name)} · ${esc(dayMonthYear(c.date))}</a>
      <span class="ix-chip ink-echo-item__cat">${esc(ECHO_LABEL[e.category])}${e.provisional ? " · so far" : ""}</span></p>
  </div>`);
  s.append(renderEcho(doc, e, { label: name, compact: true }));
  s.append(node(doc, `<p class="ix-lede ink-echo-item__line">${esc(echoSentence(e))}</p>`));
  return s;
}

/** One line that leads into Live: what waits there. */
const liveDoor = (view, name, why) => `<button type="button" class="ink-related__door" data-live="${view}">
  <span class="ink-related__name">${esc(name)}</span><span class="ink-related__why">${esc(why)}</span>${icon("arrow")}</button>`;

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

  // 1. Tonight and the morning after, when they are there.
  for (const c of m.morning) add(morningBlock(c, ctx));
  for (const c of m.tonight) add(tonightBlock(c, ctx));
  // 2. This week (or the next night).
  if (m.week.length) add(weekTickets(m.week, nights > m.week.length ? "Later this week" : "This week", ctx, today));
  if (m.next) add(weekTickets([m.next], "Coming up", ctx, today));
  // 3. Memories: a night from the archive (an anniversary first) and the Echo.
  if (m.fromArchive || m.echo) {
    const memories = node(doc, `<section class="ink-today__block ink-today__memories" aria-labelledby="ink-today-mem">${sectionLabel("Memories", "ink-today-mem")}</section>`);
    if (m.fromArchive) memories.append(memoryItem(doc, m.fromArchive, ctx));
    if (m.echo) memories.append(echoItem(doc, m.echo));
    add(memories);
  }
  // 4. In Live: the nights to decide, and Unfinished business (Live › Discover).
  const inLive = node(doc, `<section class="ink-today__block ink-today__live" aria-labelledby="ink-today-live">${sectionLabel("In Live", "ink-today-live")}<div class="ink-today__doors"></div></section>`);
  const doors = inLive.querySelector(".ink-today__doors");
  if (decide > 0) doors.append(node(doc, liveDoor("stage", `${plural(decide, "night")} to decide`, "Live · Deciding")));
  if (decide > 0) add(inLive);
  if (!ready.archive || !ready.planned) add(`<p class="ix-faint ink-today__loading" role="status">Your nights are still loading…</p>`);

  // Unfinished business needs the concert listings (large): only with the
  // listening view ready, and when the phone is idle.
  if (listening.state === "ready") {
    const idle = globalThis.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
    idle(async () => {
      if (!page.isConnected && !inLive.isConnected) return;
      const catalogue = await ctx.catalogue();
      if (!page.isConnected && !inLive.isConnected) return;
      const list = unfinishedBusiness({ timeseries: listening.timeseries, archive: ctx.archive(), seenOf: ctx.seenOf,
        planned: ctx.planned(), catalogue, today, limit: TODAY.unfinished });
      if (!list.length) return;
      const names = list.slice(0, 2).map((a) => a.name).join(", ");
      doors.append(node(doc, liveDoor("discover", "Unfinished business", `${names}${list.length > 2 ? ` and ${list.length - 2} more` : ""} · Live · Discover`)));
      if (!inLive.isConnected) {
        const loading = blocks.querySelector(".ink-today__loading");
        if (loading) loading.before(inLive); else blocks.append(inLive);
      }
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
