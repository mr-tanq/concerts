import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as nights from "../js/ink/unfinished.js";

const today = "2026-12-20";
const event = (patch = {}) => ({
  date: "2027-01-03", venue: "Hall", city: "City", country: "NL",
  stale: false, cancelled: false, lineup: ["Artist 0"],
  sourceUrl: "https://example.test/night", ticketUrl: "https://example.test/ticket",
  ...patch,
});
const artistHistory = n => ({
  meta: { source: "lde" },
  artists: Object.fromEntries(Array.from({ length: n }, (_, i) =>
    ["artist " + i, { name: "Artist " + i, weeks: { "2026-11-29": 200 - i } }])),
});

test("Unfinished Business validates unrelated catalogue events once for the candidate pool", () => {
  let checks = 0;
  const unrelated = Array.from({ length: 500 }, (_, i) => Object.defineProperty(event({
    venue: "Other venue " + i, lineup: ["Other artist " + i],
  }), "stale", { get() { checks++; return false; } }));
  const catalogue = { events: [...unrelated, event(), event({ venue: "Second", lineup: ["Artist 1"] })] };
  const result = nights.unfinishedBusiness({ timeseries: artistHistory(100), archive: [], seenOf: () => [],
    planned: [], catalogue, today });
  assert.deepEqual(result.map(r => [r.name, r.upcoming[0].venue]), [["Artist 0", "Hall"], ["Artist 1", "Second"]]);
  assert.equal(checks, 500, "500 unrelated events must not be revalidated for all 100 artists");
});

test("batched upcoming matches the standalone lookup: alias, order, dedupe, support, freshness and safety", () => {
  const planned = [
    { ...event({ venue: "HALL", artist: "Chilly Gonzales", lineup: ["Gonzales"] }), id: "saved", practical: { ticketBought: true } },
    { ...event({ venue: "Ongoing", date: "2026-12-19", endDate: "2026-12-21", artist: "Other", supportingArtists: ["Múm"], lineup: [] }), id: "ongoing" },
    { ...event({ venue: "Past", date: "2026-12-01", artist: "Gonzales" }), id: "past" },
  ];
  const catalogue = { events: [
    event({ lineup: ["Gonzales"] }),
    event({ venue: "First", lineup: ["Other", "Chilly Gonzales", "Gonzales", "MÚM"] }),
    event({ venue: "Second", lineup: ["Gonzales", "Múm"] }),
    event({ venue: "Second", lineup: ["Gonzales"] }),
    event({ venue: "Stale", stale: true, lineup: ["Gonzales"] }),
    event({ venue: "Cancelled", cancelled: true, lineup: ["Gonzales"] }),
    event({ venue: "Bad date", date: "not-a-date", lineup: ["Gonzales"] }),
    event({ venue: "Past", date: "2026-11-15", lineup: ["Gonzales"] }),
    event({ venue: "Unsafe", sourceUrl: "http://example.test", lineup: ["Gonzales"] }),
    event({ venue: "Credentials", sourceUrl: "https://x:y@example.test", lineup: ["Gonzales"] }),
    event({ venue: "No lineup", lineup: null, artist: "Gonzales" }),
    event({ venue: "Tribute", lineup: ["Tribute to Gonzales", "Gonzales"] }),
    event({ venue: "Festival", isFestival: true, festivalName: "Fest", lineup: ["Tribute to Other", "Gonzales", "Múm"] }),
    event({ venue: "National", lineup: ["The National"] }),
    event({ venue: "Other billing", artist: "Múm", lineup: ["DJ Other"], supportingArtists: ["Artist 0"] }),
    event({ venue: "Bad ticket", lineup: ["Múm"], ticketUrl: "javascript:alert(1)" }),
    null,
  ] };
  const names = ["Gonzales", "CHILLY GONZALES", "Mum", "The National", "National", "Artist 0", "", "Unknown", "Gonzales"];
  const opts = { planned, catalogue, today };
  const expected = new Map(names.map(name => [name, nights.upcomingFor(name, opts)]));
  const result = nights.upcomingForMany(names, opts);
  assert.deepEqual(result, expected);
  assert.deepEqual(result.get("Gonzales").map(x => x.venue), ["HALL", "First", "Second", "Festival"]);
  assert.equal(result.get("Gonzales")[0].ticketBought, true);
  assert.equal(result.get("National").length, 0);
  assert.equal(result.get("Mum").find(x => x.venue === "Bad ticket").ticketUrl, null);
  assert.deepEqual(nights.upcomingForMany(["Gonzales"], opts).get("Gonzales"), expected.get("Gonzales"));
  assert.equal(nights.upcomingForMany([], opts).size, 0);
  assert.deepEqual(nights.upcomingForMany(["Gonzales", "Mum"], { ...opts, today: "" }),
    new Map([["Gonzales", []], ["Mum", []]]));
});

test("Discover Coming nights shares the catalogue scan and retains row ordering and limits", () => {
  const source = readFileSync(new URL("../js/ink/discover.js", import.meta.url), "utf8");
  const a = source.indexOf("function upcomingRows("), b = source.indexOf("function upcomingList(", a);
  assert.ok(a >= 0 && b > a);
  let plannedReads = 0, checks = 0;
  const catalogue = { events: [
    event({ date: "2027-02-01", lineup: ["Artist 0"] }),
    event({ date: "2027-01-01", lineup: ["Artist 1"] }),
    event({ date: "2027-01-02", lineup: ["Artist 1"] }),
    Object.defineProperty(event({ lineup: ["Unrelated"] }), "stale", { get() { checks++; return false; } }),
  ] };
  const names = ["Artist 0", "Artist 1", "Artist 2", "Artist 1"];
  const opts = { planned: [], catalogue, today };
  const expected = names.flatMap(name => {
    const up = nights.upcomingFor(name, opts);
    return up.length ? [{ name, u: up[0], more: up.length - 1 }] : [];
  }).sort((a, b) => a.u.date.localeCompare(b.u.date)).slice(0, 3);
  checks = 0;
  const ctx = vm.createContext({ ...nights, names, catalogue, today,
    ctx: { planned: () => { plannedReads++; return []; } } });
  vm.runInContext(source.slice(a, b), ctx);
  const rows = vm.runInContext("upcomingRows(names, ctx, catalogue, today, 3)", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), expected);
  assert.equal(plannedReads, 1);
  assert.equal(checks, 1);
});
