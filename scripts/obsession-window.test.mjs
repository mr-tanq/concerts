import test from "node:test";
import assert from "node:assert/strict";
import { detectObsessions, weekStatus } from "../js/insights.js";

// The existing straightforward implementation is an independent oracle
// for the optimized loop, including size-first and earliest-start tie order.
function original(artistName, series) {
  const total = series.reduce((sum, w) => sum + w.playcount, 0);
  if (total < 15) return null;
  let best = null;
  for (let size = 1; size <= 6; size++) {
    for (let start = 0; start <= series.length - size; start++) {
      const window = series.slice(start, start + size);
      if (window.some(w => weekStatus(w) === "unknown")) continue;
      const plays = window.reduce((sum, w) => sum + w.playcount, 0);
      const share = plays / total;
      if (share >= 0.3 && plays >= 10 && (!best || share > best.share))
        best = { size, start, plays, share };
    }
  }
  return best && {
    type: "obsession", artistName, windowWeeks: best.size,
    windowStart: series[best.start].weekStart, windowPlays: best.plays,
    share: best.share, score: Math.min(1, best.share) * Math.min(1, best.plays / 40),
  };
}

function seriesFrom(counts, unknown = []) {
  const gaps = new Set(unknown);
  return counts.map((playcount, i) => ({
    weekStart: new Date(Date.UTC(2007, 0, 7) + i * 604800000).toISOString().slice(0, 10),
    playcount,
    covered: !gaps.has(i),
  }));
}

test("obsession detection creates no temporary array per calendar window", () => {
  const counts = Array.from({ length: 1000 }, (_, i) => i % 151 === 0 ? 20 : i % 29 === 0 ? 1 : 0);
  const series = seriesFrom(counts, [2, 15, 73, 600]);
  const expected = original("Synthetic artist", series);
  let copies = 0;
  series.slice = (...args) => { copies++; return Array.prototype.slice.apply(series, args); };
  assert.deepEqual(detectObsessions("Synthetic artist", series), expected);
  assert.equal(copies, 0, "reuse the existing series rather than copying all 5,985 windows");
});

test("obsession window scores, coverage, ties and thresholds match the prior detector", () => {
  const cases = [
    seriesFrom([]), seriesFrom([14]), seriesFrom([15]), seriesFrom([8, 8, 0, 8, 8]),
    seriesFrom([10, 0, 10, 0, 10], [1, 3]),
    seriesFrom([10, 0, 10, 0, 10], [0, 1, 3]),
    seriesFrom([10, 10, 0, 0, 0, 10, 10]),
    seriesFrom([10.25, 4.75, 0, 12.5]),
  ];
  let seed = 123456;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32; };
  for (let c = 0; c < 180; c++) {
    const n = Math.floor(rand() * 150);
    const counts = Array.from({ length: n }, () => rand() < 0.8 ? 0 : Math.floor(rand() * 30));
    const unknown = Array.from({ length: n }, (_, i) => i).filter(() => rand() < 0.3);
    cases.push(seriesFrom(counts, unknown));
  }
  for (const series of cases) assert.deepEqual(detectObsessions("Synthetic artist", series), original("Synthetic artist", series));
});
