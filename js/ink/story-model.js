// story-model.js — the data behind Story (Master Spec §4.6–4.7): the
// Listening Landscape, Chapters with their Liner Notes, and the Time Machine.
// Pure; tested with synthetic data.
//
// Truth rules:
// - Plays are the weekly series as read (vault or snapshot). A week is
//   "known" when it has plays or a source confirms it was covered; any other
//   week is unknown and stays unknown — it is never drawn as zero.
// - Years with nights but no listening yet are "lived" ground: nights only.
// - Chapter boundaries are proposed from the data (a change of country in
//   the Archive, a lasting change in who you play, the start or end of
//   unknown time). Titles default to what the data says and can be renamed
//   by the owner (the names are kept in data/story-chapters.json).

import { weekCoverage } from "../insights.js";
import { artistKey } from "./artist-identity.js";

export const STORY = Object.freeze({ minKnownWeeks: 8, topPerUnit: 10, weakLink: 0.2, minUnits: 2, maxUnits: 4, nightWindowDays: 3, topWeek: 8 });

const DAY = 86_400_000;
const t = (iso) => Date.parse(`${iso}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
// Chapters are made of whole years: a quarter or a month is too short to be
// an era, and listening swings a lot from one month to the next.
const quarterOf = (d) => d.slice(0, 4);
const quarterStart = (q) => `${q}-01-01`;
const nextQuarter = (q) => String(Number(q) + 1);
const COUNTRY = { NL: "Netherlands", GR: "Greece", BE: "Belgium", DE: "Germany", DK: "Denmark", IT: "Italy", GB: "United Kingdom", UK: "United Kingdom" };
export const countryName = (c) => COUNTRY[String(c || "").toUpperCase()] || (c ? String(c) : "");

/** The Sunday that starts a date's week (the weekly series' basis). */
export function weekOf(date) { const ms = t(date); return Number.isFinite(ms) ? iso(ms - new Date(ms).getUTCDay() * DAY) : null; }

/**
 * Weekly totals over every artist: [{ week, plays, known }] for every
 * calendar week of the series, plus a per-artist bucket reader.
 */
export function storyWeeks(ts) {
  const coverage = weekCoverage(ts);
  if (!coverage.weeks.length) return { weeks: [], coverage, first: null, last: null };
  const totals = new Map();
  for (const a of Object.values(ts?.artists || {})) {
    for (const [w, n] of Object.entries(a?.weeks || {})) {
      const v = Number(n) || 0;
      if (v > 0) totals.set(w, (totals.get(w) || 0) + v);
    }
  }
  const weeks = coverage.weeks.map((week) => {
    const plays = totals.get(week) || 0;
    return { week, plays, known: plays > 0 || coverage.isConfirmed(week) };
  });
  const firstPlayed = weeks.findIndex((w) => w.plays > 0);
  const trimmed = firstPlayed < 0 ? [] : weeks.slice(firstPlayed);
  return { weeks: trimmed, coverage, first: trimmed[0]?.week || null, last: trimmed.at(-1)?.week || null };
}

/** Months for the ridge: plays, and known only when at least one week of it is known. */
export function storyMonths(weeks) {
  const m = new Map();
  for (const w of weeks) {
    const k = w.week.slice(0, 7);
    const row = m.get(k) || { month: k, plays: 0, knownWeeks: 0, weeks: 0 };
    row.weeks++;
    if (w.known) { row.knownWeeks++; row.plays += w.plays; }
    m.set(k, row);
  }
  return [...m.values()].map((r) => ({ ...r, known: r.knownWeeks > 0, partial: r.knownWeeks > 0 && r.knownWeeks < r.weeks }));
}

/** Per quarter: plays, known weeks and the artists by plays. */
function quarterBuckets(ts, weeks) {
  const q = new Map();
  for (const w of weeks) {
    const k = quarterOf(w.week);
    const row = q.get(k) || { quarter: k, plays: 0, knownWeeks: 0, weeks: 0, artists: new Map() };
    row.weeks++;
    if (w.known) row.knownWeeks++;
    row.plays += w.plays;
    q.set(k, row);
  }
  for (const a of Object.values(ts?.artists || {})) {
    const name = a?.name;
    if (!name) continue;
    for (const [w, n] of Object.entries(a.weeks || {})) {
      const v = Number(n) || 0;
      if (!v) continue;
      const row = q.get(quarterOf(w));
      if (!row) continue;
      const key = artistKey(name);
      const cur = row.artists.get(key) || { key, name, plays: 0 };
      cur.plays += v;
      row.artists.set(key, cur);
    }
  }
  return q;
}

const topOf = (map, n) => [...map.values()].sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, n);

/** Where you lived, by the Archive: the year a new country takes over, with the date of its first night. */
export function countryMoves(archive, today) {
  const byYear = new Map();
  for (const c of archive) {
    if (!c?.date || c.date > today) continue;
    const y = c.date.slice(0, 4), k = countryName(c.country);
    if (!k) continue;
    const m = byYear.get(y) || new Map();
    m.set(k, (m.get(k) || 0) + 1);
    byYear.set(y, m);
  }
  const moves = [];
  let prev = null;
  for (const y of [...byYear.keys()].sort()) {
    const [top] = [...byYear.get(y).entries()].sort((a, b) => b[1] - a[1]);
    if (prev && top[0] !== prev) {
      const first = archive.filter((c) => c.date?.startsWith(y) && countryName(c.country) === top[0]).map((c) => c.date).sort()[0];
      moves.push({ date: first, from: prev, to: top[0] });
    }
    prev = top[0];
  }
  return moves;
}

/**
 * Chapters, oldest first: { id, kind: lived|listened|unknown, start, end
 * (exclusive), plays, knownWeeks, weeks, top, nights, newArtists,
 * firstLive, cities, country, title, subtitle }.
 */
export function chaptersOf({ ts = null, archive = [], seenOf = () => [], today, names = {} }) {
  const past = archive.filter((c) => c?.date && c.date <= today).sort((a, b) => a.date.localeCompare(b.date));
  const sw = ts ? storyWeeks(ts) : { weeks: [], first: null };
  const buckets = sw.weeks.length ? quarterBuckets(ts, sw.weeks) : new Map();
  const moves = countryMoves(past, today);
  const moveQuarters = new Set(moves.map((m) => quarterOf(m.date)));
  const firstDate = [past[0]?.date, sw.first].filter(Boolean).sort()[0];
  if (!firstDate) return [];
  const listenStart = sw.first ? quarterOf(sw.first) : null;

  // 1. Quarters with their status.
  const quarters = [];
  for (let q = quarterOf(firstDate), end = quarterOf(today); q <= end; q = nextQuarter(q)) {
    const b = buckets.get(q);
    let status;
    if (!listenStart || q < listenStart) status = "lived";
    // A year the record only starts (or ends) in counts with the weeks it has.
    else if (b && b.plays > 0 && b.knownWeeks >= Math.min(STORY.minKnownWeeks, b.weeks)) status = "listened";
    else status = "unknown";
    quarters.push({ quarter: q, status, b, top: b ? topOf(b.artists, STORY.topPerUnit) : [] });
  }

  // 2. Runs. Hard breaks: a change of status (lived / listened / unknown) or
  // a move to another country. Within listened time, a run is cut at its
  // weakest link — the pair of consecutive years that share the least of
  // their listening — while that link is weak (< STORY.weakLink) or the run
  // is longer than STORY.maxUnits years; no piece shorter than STORY.minUnits.
  const pieces = [];
  let cur = null;
  for (const q of quarters) {
    if (!cur || q.status !== cur.status || moveQuarters.has(q.quarter)) { cur = { status: q.status, quarters: [] }; pieces.push(cur); }
    cur.quarters.push(q);
  }
  const shareOf = (q) => {
    const total = q.b ? [...q.b.artists.values()].reduce((s, a) => s + a.plays, 0) : 0;
    const m = new Map();
    if (total) for (const a of q.b.artists.values()) m.set(a.key, a.plays / total);
    return m;
  };
  const link = (a, b) => { const A = shareOf(a), B = shareOf(b); let s = 0; for (const [k, v] of A) if (B.has(k)) s += Math.min(v, B.get(k)); return s; };
  const cut = (qs) => {
    if (qs.length < 2 * STORY.minUnits) return [qs];
    let best = -1, weakest = Infinity;
    for (let i = STORY.minUnits; i <= qs.length - STORY.minUnits; i++) {
      const l = link(qs[i - 1], qs[i]);
      if (l < weakest) { weakest = l; best = i; }
    }
    if (best < 0 || (weakest >= STORY.weakLink && qs.length <= STORY.maxUnits)) return [qs];
    return [...cut(qs.slice(0, best)), ...cut(qs.slice(best))];
  };
  const runs = [];
  for (const p of pieces) {
    for (const qs of p.status === "listened" ? cut(p.quarters) : [p.quarters]) {
      const artists = new Map();
      for (const q of qs) for (const a of q.b ? q.b.artists.values() : []) {
        const x = artists.get(a.key) || { key: a.key, name: a.name, plays: 0 };
        x.plays += a.plays;
        artists.set(a.key, x);
      }
      runs.push({ status: p.status, quarters: qs, artists });
    }
  }

  // 3. Chapters.
  const firstWeekOf = new Map();
  for (const a of Object.values(ts?.artists || {})) {
    if (!a?.name) continue;
    const w = Object.keys(a.weeks || {}).filter((k) => a.weeks[k] > 0).sort()[0];
    if (w) firstWeekOf.set(artistKey(a.name), { name: a.name, week: w });
  }
  const seenBefore = new Set();
  const chapters = runs.map((r, idx) => {
    const start = quarterStart(r.quarters[0].quarter);
    const end = idx + 1 < runs.length ? quarterStart(runs[idx + 1].quarters[0].quarter) : iso(t(today) + DAY);
    const plays = r.quarters.reduce((s, q) => s + (q.b?.plays || 0), 0);
    const knownWeeks = r.quarters.reduce((s, q) => s + (q.b?.knownWeeks || 0), 0);
    const weeks = Math.round((t(end) - t(start)) / (7 * DAY));
    const nights = past.filter((c) => c.date >= start && c.date < end);
    const top = r.status === "listened" ? topOf(r.artists, 8) : [];
    // The first listened chapter is where the record begins: everything in it
    // is "first heard" only because nothing was recorded before.
    const recordBegins = r.status === "listened" && !runs.slice(0, idx).some((x) => x.status === "listened");
    const newArtists = r.status === "listened" && !recordBegins
      ? [...r.artists.values()].filter((a) => { const f = firstWeekOf.get(a.key); return f && f.week >= start && f.week < end; })
        .sort((a, b) => b.plays - a.plays).slice(0, 6) : [];
    const firstLive = [];
    for (const c of nights) {
      for (const n of seenOf(c) || []) {
        const k = artistKey(n);
        if (!k || seenBefore.has(k)) continue;
        seenBefore.add(k);
        firstLive.push({ key: k, name: n, night: c });
      }
    }
    const cities = [...new Set(nights.map((c) => c.city).filter(Boolean))];
    const countries = [...new Set(nights.map((c) => countryName(c.country)).filter(Boolean))];
    const id = r.quarters[0].quarter;
    const auto = defaultTitle(r.status, top, cities, countries);
    return { id, number: idx + 1, kind: r.status, start, end, plays, knownWeeks, weeks, top, nights, newArtists, firstLive,
      cities, countries, title: (typeof names[id] === "string" && names[id].trim()) || auto.title, autoTitle: auto.title, subtitle: auto.subtitle, renamed: !!names[id] };
  });
  return chapters;
}

function defaultTitle(kind, top, cities, countries) {
  if (kind === "lived") return { title: cities.length ? `Before the record: ${cities.slice(0, 2).join(" and ")}` : "Before the record", subtitle: "Nights from before any listening was recorded" };
  if (kind === "unknown") return { title: "Unrecorded time", subtitle: "No source confirms these weeks" };
  const [a, b, c] = top;
  const the = (n) => (/^the\s/i.test(n) ? n : `The ${n}`);
  return { title: a ? `${the(a.name)} chapter` : "A quiet chapter", subtitle: [b, c].filter(Boolean).length ? `with ${[b, c].filter(Boolean).map((x) => x.name).join(" and ")}` : "" };
}

const fmt = (n) => Number(n).toLocaleString("en-GB");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthYear = (d) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
function span(start, end) {
  const months = (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + Number(end.slice(5, 7)) - Number(start.slice(5, 7));
  if (months < 12) return `${months} month${months === 1 ? "" : "s"}`;
  const y = Math.floor(months / 12), m = months % 12;
  return `${y} year${y === 1 ? "" : "s"}${m ? ` and ${m} month${m === 1 ? "" : "s"}` : ""}`;
}
const list = (xs) => xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/** The chapter's Liner Notes: sentences built only from its facts. */
export function linerNotes(ch) {
  const lines = [];
  const endShown = new Date(t(ch.end) - DAY).toISOString().slice(0, 10);
  lines.push(`${monthYear(ch.start)} to ${monthYear(endShown)}: ${span(ch.start, ch.end)}.`);
  if (ch.kind === "listened") {
    const unknown = ch.weeks - ch.knownWeeks;
    lines.push(`${fmt(ch.plays)} plays recorded${unknown > 0 ? `; ${unknown} week${unknown === 1 ? "" : "s"} have no confirmed data` : ""}.`);
    const [a, b, c] = ch.top;
    if (a) lines.push(b ? `${a.name} led, with ${list([b, c].filter(Boolean).map((x) => x.name))} close behind.` : `${a.name} led.`);
    if (ch.newArtists.length) lines.push(`First heard in this chapter: ${list(ch.newArtists.slice(0, 4).map((x) => x.name))}.`);
  } else if (ch.kind === "lived") {
    lines.push("No listening was recorded yet: these years are told by the nights alone.");
  } else {
    lines.push("No source confirms these weeks, so nothing is said about what you played.");
  }
  if (ch.nights.length) {
    const f = ch.nights[0], l = ch.nights.at(-1);
    const where = (c) => `${c.isFestival && c.festivalName ? c.festivalName : c.artist} at ${c.venue}`;
    lines.push(ch.nights.length === 1 ? `One night out: ${where(f)}.` : `${ch.nights.length} nights out${ch.cities.length ? ` in ${list(ch.cities.slice(0, 4))}${ch.cities.length > 4 ? " and more" : ""}` : ""}: the first, ${where(f)}; the last, ${where(l)}.`);
  } else lines.push("No nights out in the Archive for this chapter.");
  if (ch.firstLive.length) lines.push(`Seen live for the first time: ${list(ch.firstLive.slice(0, 4).map((x) => x.name))}${ch.firstLive.length > 4 ? `, and ${ch.firstLive.length - 4} more` : ""}.`);
  return lines;
}

/** Day-of-year distance, ignoring the year (29 February counts as 28 February in a common year). */
function calendarDistance(d, ref) {
  const [, m, dd] = d.split("-").map(Number);
  let best = Infinity;
  const y = Number(ref.slice(0, 4));
  for (const yy of [y - 1, y, y + 1]) {
    const leap = yy % 4 === 0 && (yy % 100 !== 0 || yy % 400 === 0);
    const day = m === 2 && dd === 29 && !leap ? 28 : dd;
    best = Math.min(best, Math.abs(Math.round((t(`${yy}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`) - t(ref)) / DAY)));
  }
  return best;
}

/**
 * The Time Machine for one date: that week's listening (or why it is
 * unknown), the same week in the other years, the nights of that week and
 * of the same days in other years, and the chapter it belongs to.
 */
export function timeMachine({ ts = null, archive = [], date, chapters = [], today }) {
  const week = weekOf(date);
  const past = archive.filter((c) => c?.date && c.date <= today);
  const out = { date, week, state: "none", plays: 0, top: [], otherYears: [], nights: [], sameDays: [], chapter: null };
  out.chapter = chapters.find((c) => date >= c.start && date < c.end) || null;
  out.nights = past.filter((c) => weekOf(c.date) === week).sort((a, b) => a.date.localeCompare(b.date));
  out.sameDays = past.filter((c) => c.date.slice(0, 4) !== date.slice(0, 4) && calendarDistance(c.date, date) <= STORY.nightWindowDays)
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!ts) { out.state = "no-listening"; return out; }
  const coverage = weekCoverage(ts);
  const inRange = coverage.weeks.length && week >= coverage.weeks[0] && week <= coverage.weeks.at(-1);
  const rows = [];
  const otherWeeks = new Map();
  const md = date.slice(5);
  for (const a of Object.values(ts.artists || {})) {
    const n = Number(a?.weeks?.[week]) || 0;
    if (n) rows.push({ key: artistKey(a.name), name: a.name, plays: n });
  }
  out.plays = rows.reduce((s, r) => s + r.plays, 0);
  out.top = rows.sort((a, b) => b.plays - a.plays || a.name.localeCompare(b.name)).slice(0, STORY.topWeek);
  out.state = out.plays > 0 ? "played" : !inRange ? "before" : coverage.isConfirmed(week) ? "silent" : "unknown";
  // The same week in the other years: the week holding the same day.
  const years = coverage.weeks.length ? [...new Set(coverage.weeks.map((w) => w.slice(0, 4)))] : [];
  for (const y of years) {
    if (y === date.slice(0, 4)) continue;
    const day = md === "02-29" ? "02-28" : md;
    const w = weekOf(`${y}-${day}`);
    if (!w || w < coverage.weeks[0] || w > coverage.weeks.at(-1)) continue;
    otherWeeks.set(w, { year: y, week: w, plays: 0, top: null, known: coverage.isConfirmed(w) });
  }
  for (const a of Object.values(ts.artists || {})) {
    for (const [w, row] of otherWeeks) {
      const n = Number(a?.weeks?.[w]) || 0;
      if (!n) continue;
      row.plays += n;
      if (!row.top || n > row.top.plays) row.top = { key: artistKey(a.name), name: a.name, plays: n };
    }
  }
  out.otherYears = [...otherWeeks.values()].map((r) => ({ ...r, known: r.known || r.plays > 0 })).sort((a, b) => b.year.localeCompare(a.year));
  return out;
}

/** Landscape geometry: months (or the weeks of one year) as a stepped ridge. */
export function ridgeGeometry(points, { width = 360, height = 160, top = 14, bottom = 26 } = {}) {
  const n = points.length;
  if (!n) return { runs: [], step: 0, base: height - bottom, max: 0 };
  const max = Math.max(1, ...points.map((p) => (p.known ? p.plays : 0)));
  const step = width / n, base = height - bottom, amp = base - top;
  const runs = [];
  let run = null;
  points.forEach((p, i) => {
    if (!p.known) { run = null; return; }
    if (!run) { run = []; runs.push(run); }
    run.push({ i, x: i * step, y: base - (p.plays / max) * amp, plays: p.plays });
  });
  return { runs, step, base, amp, max };
}
