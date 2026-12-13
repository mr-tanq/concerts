// strata.js — The Strata: an artist's weekly plays across every year (§6.6).
//
// The bright top line IS the data: a step per week (no smoothing, so no
// invented peaks). The fainter lines beneath follow the same outline with
// shrinking amplitude: engraved fill of the area, not extra data — the
// legend says so. Where a week is unknown (no source confirmed to cover it,
// and no plays observed) the line stops: a gap is drawn as a gap. Tap or
// drag for "week · plays".

import { fullSeriesFor, weekCoverage } from "../insights.js";
import { weekOfNight } from "./echo.js";

const SVG_NS = "http://www.w3.org/2000/svg";
export const STRATA_FILL_LINES = Object.freeze([0.82, 0.64, 0.47, 0.31, 0.16]);

/**
 * The weeks to draw: from the artist's first week with plays to the last
 * week of the data, each { week, plays, known }. Null when the artist has
 * no plays.
 */
export function strataModel(timeseries, entry, { nights = [] } = {}) {
  const coverage = weekCoverage(timeseries);
  if (!coverage.weeks.length || !entry) return null;
  const series = fullSeriesFor(entry, coverage.weeks, coverage);
  const first = series.findIndex((w) => w.playcount > 0);
  if (first < 0) return null;
  const weeks = series.slice(first).map((w) => ({ week: w.weekStart, plays: w.playcount, known: !(w.playcount === 0 && w.covered === false) }));
  const total = weeks.reduce((s, w) => s + w.plays, 0);
  const max = Math.max(...weeks.map((w) => w.plays));
  const peak = weeks.find((w) => w.plays === max);
  const index = new Map(weeks.map((w, i) => [w.week, i]));
  const marks = [];
  for (const n of nights) {
    const i = index.get(weekOfNight(n.date));
    if (i !== undefined) marks.push({ ...n, i });
  }
  const years = [];
  let lastYear = null;
  weeks.forEach((w, i) => { const y = w.week.slice(0, 4); if (y !== lastYear) { years.push({ year: y, i }); lastYear = y; } });
  return { weeks, total, max, peak, marks, years, firstWeek: weeks[0].week, gaps: weeks.filter((w) => !w.known).length };
}

/** Geometry for a width × height box. Each known week is one horizontal step. */
export function strataGeometry(m, { width = 340, height = 150, top = 10, bottom = 22 } = {}) {
  const n = m.weeks.length;
  const step = width / n;
  const base = height - bottom;
  const amp = base - top;
  const y = (plays) => base - (plays / m.max) * amp;
  // Runs of known weeks; the line breaks between runs.
  const runs = [];
  let run = null;
  m.weeks.forEach((w, i) => {
    if (!w.known) { run = null; return; }
    if (!run) { run = []; runs.push(run); }
    run.push({ i, plays: w.plays });
  });
  const pathFor = (k) => runs.map((r) => {
    let d = `M${(r[0].i * step).toFixed(2)} ${(base - (r[0].plays / m.max) * amp * k).toFixed(2)}`;
    for (const p of r) {
      const yy = (base - (p.plays / m.max) * amp * k).toFixed(2);
      d += `V${yy}H${((p.i + 1) * step).toFixed(2)}`;
    }
    return d;
  }).join("");
  return { width, height, base, step, y, line: pathFor(1), fills: STRATA_FILL_LINES.map((k) => pathFor(k)), runs };
}

const fmtWeek = (w) => new Date(`${w}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function renderStrata(doc, m, { name = "" } = {}) {
  const g = strataGeometry(m);
  const fig = doc.createElement("figure");
  fig.className = "ink-strata-chart";
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${g.width} ${g.height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "ink-strata-chart__svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${name ? `${name}: ` : ""}weekly plays from ${fmtWeek(m.firstWeek)}; ${m.total} plays in total, at most ${m.max} in one week.`);
  let markup = "";
  m.years.forEach((y, k) => {
    if (k === 0) return;
    const x = (y.i * g.step).toFixed(2);
    markup += `<line class="ink-strata-chart__year" x1="${x}" x2="${x}" y1="0" y2="${g.base}"/>`;
  });
  g.fills.forEach((d, k) => { markup += `<path class="ink-strata-chart__fill" style="--k:${k}" d="${d}"/>`; });
  markup += `<path class="ink-strata-chart__line" d="${g.line}"/>`;
  markup += `<line class="ink-strata-chart__base" x1="0" x2="${g.width}" y1="${g.base}" y2="${g.base}"/>`;
  for (const mk of m.marks) {
    const x = ((mk.i + 0.5) * g.step).toFixed(2);
    markup += `<line class="ink-strata-chart__night" x1="${x}" x2="${x}" y1="4" y2="${g.base}"/><circle class="ink-strata-chart__dot" cx="${x}" cy="4" r="2.4"/>`;
  }
  svg.innerHTML = markup;

  // Year labels in HTML, so they never stretch with the chart.
  const axis = doc.createElement("div");
  axis.className = "ink-strata-chart__axis";
  axis.setAttribute("aria-hidden", "true");
  const every = Math.max(1, Math.ceil(m.years.length / 6));
  m.years.forEach((y, k) => {
    if (k % every !== 0) return;
    const s = doc.createElement("span");
    s.textContent = y.year;
    s.style.left = `${(y.i / m.weeks.length) * 100}%`;
    axis.append(s);
  });

  const read = doc.createElement("output");
  read.className = "ink-strata-chart__read";
  read.setAttribute("aria-live", "polite");
  const cursor = doc.createElement("span");
  cursor.className = "ink-strata-chart__cursor";
  cursor.hidden = true;

  const plot = doc.createElement("div");
  plot.className = "ink-strata-chart__plot";
  plot.tabIndex = 0;
  plot.setAttribute("aria-label", "Weekly plays. Use the arrow keys to read each week.");
  plot.append(svg, cursor);

  let current = m.weeks.length - 1;
  const show = (i) => {
    current = Math.max(0, Math.min(m.weeks.length - 1, i));
    const w = m.weeks[current];
    read.textContent = w.known ? `Week of ${fmtWeek(w.week)} · ${w.plays} ${w.plays === 1 ? "play" : "plays"}` : `Week of ${fmtWeek(w.week)} · no data for this week`;
    cursor.hidden = false;
    cursor.style.left = `${((current + 0.5) / m.weeks.length) * 100}%`;
  };
  const at = (e) => {
    const r = plot.getBoundingClientRect();
    if (!r.width) return;
    show(Math.floor(((e.clientX - r.left) / r.width) * m.weeks.length));
  };
  plot.addEventListener("pointerdown", (e) => { plot.setPointerCapture?.(e.pointerId); at(e); });
  plot.addEventListener("pointermove", (e) => { if (e.buttons || e.pointerType === "mouse") at(e); });
  plot.addEventListener("keydown", (e) => {
    const k = { ArrowLeft: -1, ArrowRight: 1, PageDown: -52, PageUp: 52 }[e.key];
    if (k) { e.preventDefault(); show(current + k); }
    if (e.key === "Home") { e.preventDefault(); show(0); }
    if (e.key === "End") { e.preventDefault(); show(m.weeks.length - 1); }
  });

  read.textContent = `Peak: week of ${fmtWeek(m.peak.week)} · ${m.max} ${m.max === 1 ? "play" : "plays"}`;
  const legend = doc.createElement("figcaption");
  legend.className = "ink-legend";
  legend.textContent = `The top line is your plays per week${m.gaps ? "; where it breaks, no source covers that week" : ""}. The lines beneath are engraving, not data.${m.marks.length ? " Blue marks are your nights." : ""}`;
  fig.append(plot, axis, read, legend);
  return fig;
}
