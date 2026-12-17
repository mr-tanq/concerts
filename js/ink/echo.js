// echo.js — The Echo: what listening did around a night (Master Spec §6.7, §9.2).
//
// echoFor() is pure. It compares N weeks before the night's week with the N
// weeks after it — ALWAYS the same N on both sides. The final result has
// N = 8; from two weeks after the night a provisional "so far" result
// compares 2 ↔ 2, 3 ↔ 3 … never 8 before with 2 after. The night's own week
// belongs to neither window.
//
// Nothing is claimed where the data cannot carry it:
//   - every week of both windows must be known (plays observed, or silence
//     confirmed by a source declared complete: insights.js knownThroughout);
//   - both windows must lie inside ONE source's declared complete period, so
//     a change of source cannot read as a change of listening;
//   - otherwise, from a complete paged vault read only, positive recorded
//     plays can be displayed descriptively ("recorded"). No inference of
//     silence, change, discovery, return, ratio or baseline is made.
//
// Wording never says "because of the show" (§5).

import { fullSeriesFor, knownThroughout, weekCoverage } from "../insights.js";

export const ECHO = Object.freeze({
  finalWeeks: 8,
  firstWeeks: 2,          // a provisional result appears from here
  baselineWeeks: 52,
  baselineMinKnown: 26,   // fewer known weeks: no baseline band
  sustainedWeeks: 13,     // "high through the three months after"
  // Floors, so a handful of plays is never a story.
  riseMinAfter: 6,
  returnMinAfter: 5,
  discoveredMinAfter: 3,
  returnQuietDays: 730,   // as detectConcertRevival
  returnQuietGapDays: 60,
  returnQuietMax: 2,
});

const DAY = 86400000, WEEK = 7 * DAY;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const addWeeks = (w, n) => iso(Date.parse(`${w}T00:00:00Z`) + n * WEEK);
const addDays = (d, n) => iso(Date.parse(`${d}T00:00:00Z`) + n * DAY);

/** The week key (its Sunday) of an evening on `date`: the Sunday on or before it. */
export function weekOfNight(date) {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return iso(t - new Date(t).getUTCDay() * DAY);
}

/** True when one source's declared complete period covers [fromWeek, toWeek + 1 week). */
export function oneSourceCovers(spans, fromWeek, toWeekExclusive) {
  if (!Array.isArray(spans) || !spans.length) return false;
  const lo = Date.parse(`${fromWeek}T12:00:00Z`), hi = Date.parse(`${toWeekExclusive}T12:00:00Z`);
  return spans.some((s) => Date.parse(s.from) <= lo && hi <= Date.parse(s.to));
}

/**
 * @param {object} timeseries   the vault timeseries view (meta + artists)
 * @param {object|null} entry   the artist's series ({ weeks }), from artist-identity seriesFor
 * @param {string} nightDate    YYYY-MM-DD
 * @param {object} o
 * @param {string} o.today      YYYY-MM-DD
 * @param {"headliner"|"support"} [o.role]
 */
export function echoFor(timeseries, entry, nightDate, { today, role = "headliner" } = {}) {
  const nightWeek = weekOfNight(nightDate);
  if (!nightWeek || !today) return { state: "insufficient", reason: "no_date" };
  if (timeseries?.meta?.source !== "lde") return { state: "insufficient", reason: "no_vault" };
  const coverage = weekCoverage(timeseries);
  if (!coverage.weeks.length) return { state: "insufficient", reason: "no_weeks" };
  const series = fullSeriesFor(entry || { weeks: {} }, coverage.weeks, coverage);
  const byWeek = new Map(series.map((w) => [w.weekStart, w]));
  const lastListed = coverage.weeks[coverage.weeks.length - 1];

  // Weeks after the night that have ended by today and that the data reaches.
  const now = Date.parse(`${today}T00:00:00Z`);
  let elapsed = 0;
  for (let k = 1; k <= ECHO.sustainedWeeks; k++) {
    const w = addWeeks(nightWeek, k);
    if (Date.parse(`${w}T12:00:00Z`) + WEEK > now + DAY || w > lastListed) break;
    elapsed = k;
  }
  const n = Math.min(ECHO.finalWeeks, elapsed);
  if (n < ECHO.firstWeeks) return { state: "pending", nightWeek, weeksElapsed: elapsed, readyFrom: addWeeks(nightWeek, ECHO.firstWeeks + 1) };

  const week = (k) => {
    const w = addWeeks(nightWeek, k);
    const v = byWeek.get(w);
    return { week: w, plays: v ? v.playcount : 0, known: !!v && !(v.playcount === 0 && v.covered === false) };
  };
  const before = Array.from({ length: n }, (_, i) => week(i - n));
  const after = Array.from({ length: n }, (_, i) => week(i + 1));
  const night = week(0);
  const base = { nightWeek, n, provisional: n < ECHO.finalWeeks, before, after, night };

  const startBefore = before[0].week, endAfter = addWeeks(after[n - 1].week, 1);
  const beforeTotal = before.reduce((s, w) => s + w.plays, 0);
  const afterTotal = after.reduce((s, w) => s + w.plays, 0);
  // A descriptive fallback is not a classified Echo. Require the validated
  // full vault series, both windows inside the recorded range, and actual
  // recorded plays in at least one of the windows. Unknown weeks remain gaps.
  const incomplete = (reason) => {
    if (timeseries.meta.artistsComplete !== true || timeseries.meta.backfillComplete !== true
        || startBefore < coverage.weeks[0] || beforeTotal + afterTotal === 0)
      return { ...base, state: "insufficient", reason };
    return { ...base, state: "recorded", reason, beforeTotal, afterTotal };
  };
  if (before.some((w) => !w.known) || after.some((w) => !w.known)
      || !knownThroughout(series, startBefore, nightWeek) || !knownThroughout(series, addWeeks(nightWeek, 1), endAfter)) {
    return incomplete("gap");
  }
  if (!oneSourceCovers(timeseries.meta.sourceSpans, startBefore, endAfter)) {
    return incomplete("source_boundary");
  }

  // Baseline: the mean of the 52 weeks before the night's week, known weeks only.
  const year = Array.from({ length: ECHO.baselineWeeks }, (_, i) => week(i - ECHO.baselineWeeks)).filter((w) => w.known);
  const baseline = year.length >= ECHO.baselineMinKnown ? year.reduce((s, w) => s + w.plays, 0) / year.length : null;

  // Whole history before the night, for "discovered" (0 before, ever).
  const firstWeek = coverage.weeks[0];
  const historyKnown = firstWeek < nightWeek && knownThroughout(series, firstWeek, nightWeek);
  const playsBeforeEver = series.filter((w) => w.weekStart < nightWeek).reduce((s, w) => s + w.playcount, 0);

  let category = "steady";
  if (role === "support" && historyKnown && playsBeforeEver === 0 && afterTotal >= ECHO.discoveredMinAfter) {
    category = "discovered";
  } else if (isReturn(series, nightDate, afterTotal)) {
    category = "return";
  } else if (afterTotal >= ECHO.riseMinAfter && afterTotal >= 2 * beforeTotal) {
    category = isSustained(base, beforeTotal, week) ? "sustained" : "rise";
  } else if (beforeTotal >= ECHO.riseMinAfter && afterTotal * 2 <= beforeTotal) {
    // Not in the spec's list, but "steady" would be untrue: half or less.
    category = "quieter";
  }

  return {
    ...base, state: "ready", category, beforeTotal, afterTotal, baseline,
    ratio: beforeTotal > 0 ? afterTotal / beforeTotal : null,
    quiet: beforeTotal === 0 && afterTotal === 0,
  };
}

// "return": the revival shape of detectConcertRevival, on the after window.
function isReturn(series, nightDate, afterTotal) {
  if (afterTotal < ECHO.returnMinAfter) return false;
  const quietStart = addDays(nightDate, -ECHO.returnQuietDays), quietEnd = addDays(nightDate, -ECHO.returnQuietGapDays);
  const quiet = series.filter((w) => w.weekStart >= quietStart && w.weekStart < quietEnd).reduce((s, w) => s + w.playcount, 0);
  if (quiet > ECHO.returnQuietMax) return false;
  let lastActive = null;
  for (const w of series) {
    if (w.weekStart >= quietStart) break;
    if (w.playcount > 0) lastActive = w.weekStart;
  }
  return !!lastActive && knownThroughout(series, addDays(lastActive, 1), quietEnd);
}

// "sustained": the rise held through the three months after (weeks 9–13 too),
// only once those weeks have passed and are known.
function isSustained(base, beforeTotal, week) {
  if (base.provisional) return false;
  const later = Array.from({ length: ECHO.sustainedWeeks - ECHO.finalWeeks }, (_, i) => week(ECHO.finalWeeks + 1 + i));
  if (later.some((w) => !w.known) || later.length === 0) return false;
  const perWeekBefore = beforeTotal / ECHO.finalWeeks;
  const perWeekLater = later.reduce((s, w) => s + w.plays, 0) / later.length;
  return perWeekLater >= Math.max(1, 2 * perWeekBefore);
}

const fmtWeek = (w) => new Date(`${w}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One sentence, per §5. Null when there is nothing to say. */
export function echoSentence(e) {
  if (e?.state === "recorded") {
    const recorded = (n) => n > 0 ? plural(n, "recorded play") : "No recorded plays";
    return `${recorded(e.beforeTotal)} in the ${plural(e.n, "week")} before; ${recorded(e.afterTotal)} in the ${plural(e.n, "week")} after${e.provisional ? " so far" : ""}. Coverage incomplete or unconfirmed; totals may be incomplete.`;
  }
  if (e?.state !== "ready" || e.quiet) return null;
  const span = plural(e.n, "week");
  const soFar = e.provisional ? " so far" : "";
  const after = `${plural(e.afterTotal, "play")} in the ${span} after${soFar}`;
  switch (e.category) {
    case "discovered": return `No earlier plays recorded. ${after}.`;
    case "return": return `Back after a long quiet: ${after}.`;
    case "sustained": return `${after} — ${ratioText(e)} — and it held for three months.`;
    case "rise": return `${after}: ${ratioText(e)}.`;
    case "quieter": return `${after}, down from ${plural(e.beforeTotal, "play")} in the ${span} before.`;
    default: return `${after}, ${plural(e.beforeTotal, "play")} in the ${span} before.`;
  }
}

function ratioText(e) {
  if (!e.beforeTotal) return `from none in the ${plural(e.n, "week")} before`;
  const r = e.afterTotal / e.beforeTotal;
  return `${r >= 10 ? Math.round(r) : Math.round(r * 10) / 10}× the ${plural(e.n, "week")} before`;
}

export const ECHO_LABEL = Object.freeze({ rise: "Rise", sustained: "Sustained", return: "Return", discovered: "Discovered", steady: "Steady", quieter: "Quieter" });

// A recorded-only result has no pattern label and is never a quiet result.
export const echoVisible = (e) => e?.state === "recorded" || (e?.state === "ready" && !e.quiet);
export const echoLabel = (e) => e.state === "recorded" ? "Recorded plays" : ECHO_LABEL[e.category];

// ---------------------------------------------------------------- drawing
//
// The night is a vertical accent line; N weeks either side. Each week is a
// pulse whose HEIGHT is its plays (the outline is data); the fine parallel
// lines inside are engraving texture, the same for every week. The mean of
// the 52 weeks before is a dashed band. Tap a pulse for its exact count.

const SVG_NS = "http://www.w3.org/2000/svg";

export function echoGeometry(e, { width = 320, height = 120, pad = 8 } = {}) {
  const weeks = [...e.before, ...e.after];
  const max = Math.max(1, ...weeks.map((w) => w.plays), e.baseline || 0);
  const mid = height / 2;
  const amp = mid - pad;
  const slots = e.n * 2 + 1;            // the night's week sits in the middle slot
  const slot = (width - pad * 2) / slots;
  const pulseW = Math.max(3, slot * 0.56);
  const x = (i) => pad + slot * i + slot / 2;   // i: 0..slots-1
  const pulses = weeks.map((w, j) => {
    const i = j < e.n ? j : j + 1;
    const h = (w.plays / max) * amp;
    return { week: w.week, plays: w.plays, known: w.known, side: j < e.n ? "before" : "after", cx: x(i), w: pulseW, h, top: mid - h, bottom: mid + h };
  });
  const nightX = x(e.n);
  const band = e.baseline != null ? (e.baseline / max) * amp : null;
  return { width, height, mid, max, pulses, nightX, band };
}

export const ECHO_LEGEND = "Each pulse is one week; its height is the plays that week. The line is the night. The dashed band, where shown, is the weekly average of the year before. Hatching is texture, not data. Gaps are weeks with unknown coverage, not silence.";

export function renderEcho(doc, e, { label = "", compact = false, legend: withLegend = false } = {}) {
  const g = echoGeometry(e, compact ? { width: 300, height: 70, pad: 4 } : {});
  const wrap = doc.createElement("figure");
  wrap.className = `ink-echo${compact ? " ink-echo--compact" : ""}`;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${g.width} ${g.height}`);
  svg.setAttribute("class", "ink-echo__svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${label ? `${label}: ` : ""}${e.beforeTotal} ${e.state === "recorded" ? "recorded " : ""}plays in the ${e.n} weeks before the night, ${e.afterTotal} in the ${e.n} weeks after.${e.state === "recorded" ? " Coverage incomplete or unconfirmed; gaps are unknown." : ""}`);
  const id = `echo-hatch-${Math.random().toString(36).slice(2, 8)}`;
  let markup = `<defs><pattern id="${id}" width="3" height="3" patternUnits="userSpaceOnUse"><path d="M0 1.5H3" class="ink-echo__hatch"/></pattern></defs>`;
  if (g.band != null) {
    markup += `<rect class="ink-echo__band" x="0" y="${(g.mid - g.band).toFixed(2)}" width="${g.width}" height="${(g.band * 2).toFixed(2)}"/>`;
  }
  markup += `<line class="ink-echo__axis" x1="0" x2="${g.width}" y1="${g.mid}" y2="${g.mid}"/>`;
  for (const p of g.pulses) {
    // A missing value is a gap on the axis, never a zero pulse.
    if (!p.known) continue;
    if (p.h <= 0) { markup += `<line class="ink-echo__zero" x1="${(p.cx - p.w / 2).toFixed(2)}" x2="${(p.cx + p.w / 2).toFixed(2)}" y1="${g.mid}" y2="${g.mid}"/>`; continue; }
    const d = `M${(p.cx - p.w / 2).toFixed(2)} ${g.mid}L${p.cx.toFixed(2)} ${p.top.toFixed(2)}L${(p.cx + p.w / 2).toFixed(2)} ${g.mid}L${p.cx.toFixed(2)} ${p.bottom.toFixed(2)}Z`;
    markup += `<path class="ink-echo__pulse ink-echo__pulse--${p.side}" d="${d}" fill="url(#${id})"><title>${fmtWeek(p.week)} · ${plural(p.plays, "play")}</title></path>`;
  }
  markup += `<line class="ink-echo__night" x1="${g.nightX}" x2="${g.nightX}" y1="2" y2="${g.height - 2}"/>`;
  svg.innerHTML = markup;
  wrap.append(svg);
  if (withLegend && !compact) {
    const legend = doc.createElement("figcaption");
    legend.className = "ink-legend";
    legend.textContent = `Each pulse is one week; its height is the plays that week. The line is the night. ${g.band != null ? "The dashed band is the weekly average of the year before. " : ""}Hatching is texture, not data.${e.state === "recorded" ? " Gaps are weeks with unknown coverage, not silence." : ""}`;
    wrap.append(legend);
  }
  return wrap;
}

/** The exact numbers, one row per week, for the tap-to-open details. */
export function echoTable(doc, e) {
  const table = doc.createElement("table");
  table.className = "ink-table";
  const rows = [
    ...e.before.map((w) => [fmtWeek(w.week), w.known ? w.plays : "Unknown", "before"]),
    [fmtWeek(e.night.week), e.night.known ? e.night.plays : "Unknown", "the night's week (in neither window)"],
    ...e.after.map((w) => [fmtWeek(w.week), w.known ? w.plays : "Unknown", "after"]),
  ];
  table.innerHTML = `<thead><tr><th scope="col">Week of</th><th scope="col">${e.state === "recorded" ? "Recorded plays" : "Plays"}</th><th scope="col"></th></tr></thead><tbody>${rows.map(([a, b, c]) => `<tr><td>${a}</td><td>${b}</td><td>${c}</td></tr>`).join("")}</tbody>`;
  return table;
}
