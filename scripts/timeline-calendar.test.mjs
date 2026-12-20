import test from "node:test";
import assert from "node:assert/strict";
import { computeListeningLife } from "../js/self-timeline.js";
import { fullSeriesFor, weekCoverage, weekStatus } from "../js/insights.js";

const week = i => new Date(Date.UTC(2007, 0, 7) + i * 604800000).toISOString().slice(0, 10);
const now = "2026-12-20T12:00:00Z";
const timeline = (weekStarts, artists, unconfirmedWeekStarts = []) =>
  ({ meta: { weekStarts, unconfirmedWeekStarts }, artists });

test("the calendar year for an unplayed week is extracted once across all artists", () => {
  const starts = Array.from({ length: 1000 }, (_, i) => week(i));
  const artists = Object.fromEntries(Array.from({ length: 250 }, (_, i) =>
    ["artist-" + i, { name: "Artist " + i, weeks: { [starts[i]]: 5, [starts[999]]: 3 } }]));
  const originalSlice = String.prototype.slice;
  let yearReads = 0;
  let result;
  // Count only an unplayed week's year extraction, not detectors examining
  // dates of actual plays, and restore the built-in before making assertions.
  try {
    String.prototype.slice = function (start, end) {
      if (start === 0 && end === 4 && String(this) === starts[500]) yearReads++;
      return originalSlice.apply(this, arguments);
    };
    result = computeListeningLife(timeline(starts, artists), [], { now });
  } finally {
    String.prototype.slice = originalSlice;
  }
  assert.equal(result.allTraces.length, 250);
  assert.equal(yearReads, 1, "calendar year conversion should not be repeated for each artist");
});

test("shared calendar totals preserve per-artist annual plays and known coverage", () => {
  const starts = Array.from({ length: 210 }, (_, i) => week(i));
  const listed = starts.filter((_, i) => i === 0 || i === 209 || i % 9 !== 0);
  const unconfirmed = listed.filter(w => w.startsWith("2008") || w.startsWith("2009"));
  const artists = Object.fromEntries(Array.from({ length: 70 }, (_, i) => {
    const weeks = { [starts[0]]: 5, [starts[209]]: 1 };
    for (let j = 0; j < 1 + i % 15; j++) weeks[starts[(i * 43 + j * 11) % starts.length]] = 5 + j / 2;
    return ["artist-" + i, { name: "Artist " + i, weeks }];
  }));
  const source = timeline(listed, artists, unconfirmed);
  const coverage = weekCoverage(source);
  const results = computeListeningLife(source, [], { now }).allTraces;
  assert.equal(results.length, Object.keys(artists).length);
  for (const trace of results) {
    const entry = artists[trace.name.toLowerCase().replace(" ", "-")];
    const totals = {}, known = {}, weeks = {};
    for (const w of fullSeriesFor(entry, listed, coverage)) {
      const y = Number(w.weekStart.slice(0, 4));
      weeks[y] = (weeks[y] || 0) + 1;
      totals[y] = (totals[y] || 0) + w.playcount;
      if (weekStatus(w) !== "unknown") known[y] = (known[y] || 0) + 1;
    }
    const ratio = Object.fromEntries(Object.keys(weeks).map(y => [y, (known[y] || 0) / weeks[y]]));
    assert.deepEqual(trace.yearTotals, totals);
    assert.deepEqual(trace.yearCoverage, ratio);
  }
  assert.ok(results.some(t => t.yearCoverage[2008] === 0), "fully unknown year remains unknown");
  assert.ok(results.some(t => t.yearCoverage[2008] > 0 && t.yearCoverage[2008] < 1), "observed plays in unconfirmed weeks remain known");
  assert.ok(results.some(t => t.yearCoverage[2011] === 1), "confirmed year remains fully known");
});
