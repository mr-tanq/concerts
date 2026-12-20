import test from "node:test";
import assert from "node:assert/strict";
import { computeListeningLife } from "../js/self-timeline.js";
import { fullSeriesFor, weekCoverage } from "../js/insights.js";

const week = i => new Date(Date.UTC(2007, 0, 7) + i * 604800000).toISOString().slice(0, 10);
const now = "2026-12-20T12:00:00Z";
const timeline = (weekStarts, artists, unconfirmedWeekStarts = []) =>
  ({ meta: { weekStarts, unconfirmedWeekStarts }, artists });

test("artists below the existing five-play minimum do not scan empty calendar weeks", () => {
  const starts = Array.from({ length: 1000 }, (_, i) => week(i));
  let emptyWeekReads = 0;
  const artists = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [
    "quiet-" + i, {
      name: "Quiet " + i,
      weeks: new Proxy({ [starts[i]]: 1 + i % 4 }, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d{4}-\d{2}-\d{2}$/.test(key) && !Object.hasOwn(target, key)) emptyWeekReads++;
          return Reflect.get(target, key, receiver);
        },
      }),
    },
  ]));
  const active = { name: "Active", weeks: { [starts[0]]: 8, [starts[999]]: 12 } };
  const expected = computeListeningLife(timeline(starts, { active }), [], { now });
  assert.deepEqual(computeListeningLife(timeline(starts, { ...artists, active }), [], { now }), expected);
  assert.equal(emptyWeekReads, 0, "avoid 249,750 missing-week reads for artists already below the threshold");
});

test("sparse prefilter matches the dense threshold, including missing weeks and unusual maps", () => {
  const artists = {
    four: { name: "Four", weeks: { [week(0)]: 2, [week(1)]: 2 } },
    five: { name: "Five", weeks: { [week(0)]: 2, [week(1)]: 3 } },
    gap: { name: "Gap", weeks: { [week(2)]: 5 } },
    outside: { name: "Outside", weeks: { [week(1)]: 4, [week(90)]: 100 } },
    fraction: { name: "Fraction", weeks: { [week(0)]: 2.5, [week(1)]: 2.5 } },
    negative: { name: "Negative", weeks: { [week(0)]: 10, [week(1)]: -6 } },
    inherited: { name: "Inherited", weeks: Object.create({ [week(1)]: 5 }) },
    hidden: { name: "Hidden", weeks: Object.defineProperty({}, week(1), { value: 5 }) },
    getter: { name: "Getter", weeks: { get [week(1)]() { return 5; } } },
    nullProto: { name: "Null prototype", weeks: Object.assign(Object.create(null), { [week(1)]: 4 }) },
    string: { name: "String", weeks: { [week(1)]: "5" } },
    empty: { name: "Empty", weeks: {} },
    absent: { name: "Absent" },
  };
  const source = timeline([week(0), week(1), week(3)], artists, [week(1)]);
  const coverage = weekCoverage(source);
  const included = Object.fromEntries(Object.entries(artists).filter(([, a]) =>
    !(fullSeriesFor(a, source.meta.weekStarts, coverage).reduce((sum, w) => sum + w.playcount, 0) < 5)));
  const expected = computeListeningLife({ ...source, artists: included }, [], { now });
  const result = computeListeningLife(source, [], { now });
  assert.deepEqual(result, expected);
  assert.deepEqual(result.allTraces.map(t => t.name).sort(), [
    "Five", "Fraction", "Gap", "Getter", "Hidden", "Inherited", "String",
  ]);
  assert.equal(result.allTraces.find(t => t.name === "Gap").totalPlays, 5);
  assert.equal(result.allTraces.find(t => t.name === "Five").totalPlays, 5);
});
