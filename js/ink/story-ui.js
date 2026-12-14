// story-ui.js — shared pieces of the Story pages: the Listening Landscape
// (data, drawn as an engraved ridge) and the chapter cover (art, no data).

import { storyWeeks, storyMonths, ridgeGeometry, weekOf, chaptersOf } from "./story-model.js";
import { esc, plural, headerArt } from "./ui.js";

const SVG = "http://www.w3.org/2000/svg";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII", "XIII", "XIV", "XV", "XVI", "XVII", "XVIII", "XIX", "XX"];
export const roman = (n) => ROMAN[n] || String(n);
const FILL = [0.84, 0.68, 0.52, 0.36, 0.2];

const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
function addMonth(m, n) { const y = Number(m.slice(0, 4)), mm = Number(m.slice(5, 7)) - 1 + n; return `${y + Math.floor(mm / 12)}-${String(((mm % 12) + 12) % 12 + 1).padStart(2, "0")}`; }

/**
 * The points of the Landscape: every month from the first night (or first
 * listen) to today. kind: lived (before any listening), listened, unknown.
 * With `year`, the weeks of that year instead.
 */
export function landscapePoints({ ts, archive, today, year = null }) {
  const sw = ts ? storyWeeks(ts) : { weeks: [], first: null };
  const past = archive.filter((c) => c?.date && c.date <= today);
  if (year) {
    const weeks = sw.weeks.filter((w) => w.week.slice(0, 4) === year);
    const lived = !weeks.length;
    if (lived) {
      // A lived-only year: its weeks as ground, nights marked.
      const pts = [];
      for (let d = weekOf(`${year}-01-01`); d <= `${year}-12-31`; d = new Date(Date.parse(`${d}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10)) pts.push({ id: d, label: d, plays: 0, known: false, kind: ts ? "lived" : "unread" });
      return { points: pts, unit: "week", nights: past.filter((c) => c.date.startsWith(year)) };
    }
    return { points: weeks.map((w) => ({ id: w.week, label: w.week, plays: w.plays, known: w.known, kind: w.known ? "listened" : "unknown" })), unit: "week", nights: past.filter((c) => c.date.startsWith(year)) };
  }
  const months = storyMonths(sw.weeks);
  const byMonth = new Map(months.map((m) => [m.month, m]));
  const first = [past[0]?.date?.slice(0, 7), sw.first?.slice(0, 7)].filter(Boolean).sort()[0];
  if (!first) return { points: [], unit: "month", nights: [] };
  const listenFirst = sw.first?.slice(0, 7) || null;
  const points = [];
  for (let m = first, i = 0, n = monthsBetween(first, today.slice(0, 7)); i <= n; i++, m = addMonth(m, 1)) {
    const row = byMonth.get(m);
    if (!ts) points.push({ id: m, label: m, plays: 0, known: false, kind: "unread" });
    else if (!listenFirst || m < listenFirst) points.push({ id: m, label: m, plays: 0, known: false, kind: "lived" });
    else if (row && row.known) points.push({ id: m, label: m, plays: row.plays, known: true, kind: "listened", partial: row.partial });
    else points.push({ id: m, label: m, plays: 0, known: false, kind: "unknown" });
  }
  return { points, unit: "month", nights: past };
}

const pointLabel = (p, unit) => {
  if (unit === "week") return `Week of ${Number(p.id.slice(8, 10))} ${MONTHS[Number(p.id.slice(5, 7)) - 1]} ${p.id.slice(0, 4)}`;
  return `${MONTHS[Number(p.id.slice(5, 7)) - 1]} ${p.id.slice(0, 4)}`;
};

/**
 * Draw the Landscape. The bright ridge IS the data (plays per month or per
 * week, stepped, never smoothed); the fainter lines beneath follow it as an
 * engraved fill (not more data, the legend says so). Unknown time is a gap
 * with a hatched band; lived-only time is a dotted ground line. Nights are
 * marks on the ridge; chapters are bands below it.
 */
export function renderLandscape(doc, { points, unit, nights }, { chapters = [], onPick = () => {}, title = "Listening Landscape" } = {}) {
  const W = 360, H = 220, top = 16, bottomAxis = 40;
  const g = ridgeGeometry(points, { width: W, height: H, top, bottom: bottomAxis });
  const n = points.length;
  const idx = new Map(points.map((p, i) => [p.id, i]));
  const keyOf = (date) => (unit === "week" ? weekOf(date) : date.slice(0, 7));
  const yAt = (i) => {
    const p = points[i];
    return p && p.known ? g.base - (p.plays / g.max) * g.amp : g.base;
  };
  const parts = [];
  // Unknown and lived spans.
  let s = null;
  points.forEach((p, i) => {
    const k = p.kind === "listened" ? null : p.kind;
    if (s && s.kind !== k) { parts.push(spanRect(s, i)); s = null; }
    if (k && !s) s = { kind: k, from: i };
  });
  if (s) parts.push(spanRect(s, n));
  function spanRect(sp, to) {
    const x = sp.from * g.step, w = (to - sp.from) * g.step;
    if (sp.kind === "unknown") return `<rect class="ink-land__unknown" x="${x.toFixed(1)}" y="${top}" width="${Math.max(1, w).toFixed(1)}" height="${(g.base - top).toFixed(1)}"/>`;
    return `<line class="ink-land__ground" x1="${x.toFixed(1)}" x2="${(x + w).toFixed(1)}" y1="${g.base}" y2="${g.base}"/>`;
  }
  // Engraved fill, then the ridge.
  // Each known month is a point at its centre; a run of known months is one
  // line, closed down to the ground at both ends. A single known month
  // between unknowns is a flat step, so it still shows.
  const path = (k) => g.runs.map((r) => {
    const y = (p) => (g.base - (g.base - p.y) * k).toFixed(1);
    const c = (p) => (p.x + g.step / 2).toFixed(1);
    if (r.length === 1) return `M${r[0].x.toFixed(1)} ${g.base}L${r[0].x.toFixed(1)} ${y(r[0])}L${(r[0].x + g.step).toFixed(1)} ${y(r[0])}L${(r[0].x + g.step).toFixed(1)} ${g.base}`;
    let d = `M${r[0].x.toFixed(1)} ${g.base}L${r[0].x.toFixed(1)} ${y(r[0])}`;
    for (const p of r) d += `L${c(p)} ${y(p)}`;
    const last = r.at(-1);
    return `${d}L${(last.x + g.step).toFixed(1)} ${y(last)}L${(last.x + g.step).toFixed(1)} ${g.base}`;
  }).join("");
  for (const k of FILL) parts.push(`<path class="ink-land__fill" d="${path(k)}" style="opacity:${(0.18 + k * 0.5).toFixed(2)}"/>`);
  parts.push(`<path class="ink-land__ridge" d="${path(1)}"/>`);
  parts.push(`<line class="ink-land__base" x1="0" x2="${W}" y1="${g.base}" y2="${g.base}"/>`);
  // Nights.
  const marks = [];
  for (const c of nights) {
    const i = idx.get(keyOf(c.date));
    if (i === undefined) continue;
    marks.push(`<circle class="ink-land__night" cx="${(i * g.step + g.step / 2).toFixed(1)}" cy="${(yAt(i) - 3).toFixed(1)}" r="1.9"/>`);
  }
  parts.push(`<g class="ink-land__nights">${marks.join("")}</g>`);
  // Year ticks.
  const ticks = [];
  let lastYear = null;
  points.forEach((p, i) => {
    const y = p.id.slice(0, 4);
    if (y === lastYear) return;
    lastYear = y;
    if (unit === "month" && Number(y) % (n > 180 ? 5 : 2) !== 0 && i !== 0) return;
    ticks.push(`<line class="ink-land__tick" x1="${(i * g.step).toFixed(1)}" x2="${(i * g.step).toFixed(1)}" y1="${g.base}" y2="${g.base + 4}"/><text class="ink-land__year" x="${(i * g.step + 2).toFixed(1)}" y="${g.base + 13}">${unit === "week" ? MONTHS[Number(p.id.slice(5, 7)) - 1] : y}</text>`);
  });
  if (unit === "week") {
    ticks.length = 0;
    let lastM = null;
    points.forEach((p, i) => { const m = p.id.slice(5, 7); if (m !== lastM && Number(m) % 3 === 1) ticks.push(`<text class="ink-land__year" x="${(i * g.step + 2).toFixed(1)}" y="${g.base + 13}">${MONTHS[Number(m) - 1]}</text>`); lastM = m; });
  }
  parts.push(...ticks);
  // Chapter bands.
  const bands = [];
  if (unit === "month") {
    chapters.forEach((ch, k) => {
      const from = idx.get(ch.start.slice(0, 7)) ?? 0;
      const endM = ch.end.slice(0, 7);
      const to = idx.has(endM) ? idx.get(endM) : n;
      const x = from * g.step, w = Math.max(1, (to - from) * g.step);
      bands.push(`<g class="ink-land__chapter${k % 2 ? " is-alt" : ""}" data-chapter="${esc(ch.id)}" role="link" tabindex="0" aria-label="Chapter ${roman(ch.number)}: ${esc(ch.title)}"><rect x="${x.toFixed(1)}" y="${g.base + 18}" width="${w.toFixed(1)}" height="18"/>${w > 14 ? `<text x="${(x + w / 2).toFixed(1)}" y="${g.base + 31}">${roman(ch.number)}</text>` : ""}</g>`);
    });
  }
  parts.push(...bands);

  const fig = doc.createElement("figure");
  fig.className = "ink-land";
  fig.innerHTML = `<svg class="ink-land__svg" tabindex="0" viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(title)}: plays per ${unit}, nights as points${unit === "month" ? ", chapters below" : ""}">
      <defs><pattern id="ink-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" class="ink-land__hatch"/></pattern></defs>
      ${parts.join("")}
      <line class="ink-land__cursor" x1="0" x2="0" y1="${top}" y2="${g.base}" hidden/>
    </svg>
    <figcaption class="ink-land__readout" aria-live="polite">Tap the landscape (or use the arrow keys) to read a ${unit}.</figcaption>`;
  const svg = fig.querySelector("svg");
  const cursor = fig.querySelector(".ink-land__cursor");
  const out = fig.querySelector(".ink-land__readout");
  const at = (clientX) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.floor(((clientX - r.left) / r.width) * n)));
    return i;
  };
  let cur = -1;
  const read = (i) => {
    cur = i;
    const p = points[i];
    const x = i * g.step + g.step / 2;
    cursor.setAttribute("x1", x); cursor.setAttribute("x2", x); cursor.hidden = false;
    const ns = nights.filter((c) => keyOf(c.date) === p.id);
    const what = p.kind === "unread" ? "listening not read" : p.kind === "lived" ? "no listening recorded yet" : p.kind === "unknown" ? "unknown: no source confirms this time" : p.plays ? `${plural(p.plays, "play")}${p.partial ? " (some weeks unknown)" : ""}` : `no plays: a source confirms the ${unit} was recorded`;
    out.textContent = `${pointLabel(p, unit)} · ${what}${ns.length ? ` · ${plural(ns.length, "night")}` : ""}`;
    onPick(p, ns);
  };
  svg.addEventListener("pointerdown", (e) => {
    const band = e.target.closest?.("[data-chapter]");
    if (band) return;
    read(at(e.clientX));
  });
  svg.addEventListener("pointermove", (e) => { if (e.buttons || e.pointerType === "mouse") read(at(e.clientX)); });
  svg.addEventListener("click", (e) => {
    const band = e.target.closest?.("[data-chapter]");
    if (band) onPick(null, [], band.dataset.chapter);
  });
  svg.addEventListener("keydown", (e) => {
    const band = e.target.closest?.("[data-chapter]");
    if (band && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onPick(null, [], band.dataset.chapter); return; }
    // Arrow keys walk the landscape a month (or a week) at a time.
    if (e.target === svg && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      read(Math.max(0, Math.min(n - 1, (cur < 0 ? n : cur) + (e.key === "ArrowLeft" ? -1 : 1))));
    }
  });
  return fig;
}

export const LAND_LEGEND = "The bright ridge is your plays; the lines beneath it are engraving, not more data. Hatched time is unknown — no source confirms it. A dotted ground is time before any listening was recorded. Points are nights out.";

const COVER_KINDS = ["mountain", "ocean", "forest"];
/** A chapter cover: decorative engraving (no data), the numeral and the title. */
export function chapterCover(ch, { size = "card" } = {}) {
  const kind = ch.kind === "listened" ? COVER_KINDS[(ch.number - 1) % 3] : ch.kind === "lived" ? "forest" : "ocean";
  const y0 = ch.start.slice(0, 4), y1 = String(Number(ch.end.slice(0, 4)) - (ch.end.endsWith("-01-01") ? 1 : 0));
  return `<div class="ink-cover ink-cover--${size}${ch.kind !== "listened" ? ` is-${ch.kind}` : ""}">
    <div class="ix-art ink-cover__art" aria-hidden="true">${headerArt(kind)}</div>
    <span class="ink-cover__num" data-num="${roman(ch.number)}" aria-hidden="true"></span>
    <span class="ink-cover__years">${y0 === y1 ? y0 : `${y0}–${y1}`}</span>
    <span class="ink-cover__title">${esc(ch.title)}</span>
    ${ch.subtitle ? `<span class="ink-cover__sub">${esc(ch.subtitle)}</span>` : ""}
  </div>`;
}

/** What every Story page reads: listening, the Archive, the chapters. */
// Computed once per change of the data (the chapters take tens of
// milliseconds on a full history), not once per page.
let stateMemo = null;
export function storyState(ctx) {
  const listening = ctx.listening();
  const ts = listening.state === "ready" ? listening.timeseries : null;
  const today = ctx.today();
  const archive = ctx.archive();
  const key = [ts, archive, archive.length, today, JSON.stringify(ctx.names || {})];
  if (stateMemo && stateMemo.key.every((v, i) => v === key[i])) return { ...stateMemo.value, listening };
  const past = archive.filter((c) => c?.date && c.date <= today).sort((a, b) => a.date.localeCompare(b.date));
  const chapters = chaptersOf({ ts, archive, seenOf: ctx.seenOf, today, names: ctx.names || {} });
  stateMemo = { key, value: { ts, today, archive, past, chapters } };
  return { listening, ...stateMemo.value };
}
