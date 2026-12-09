// Temporal coverage in the Self detectors (LDE.6b follow-up). The vault's
// weekly series leaves out weeks no source covers; the detectors must never
// bridge those weeks or read them as silence, while the legacy public
// snapshot (every Sunday listed) behaves exactly as before.
// SYNTHETIC data only: every artist and count below is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  weekCoverage, fullSeriesFor, weekStatus, knownThroughout,
  detectComebacks, detectObsessions, detectPostConcertSurge, detectConcertRevival, detectStayed, computeInsights,
} from "../js/insights.js";
import { computeListeningLife, strandSegments } from "../js/self-timeline.js";
import { weeklyToTimeseries, completeCoverage } from "../js/listening-data/lde-adapters.js";
import { createLdeProvider } from "../js/listening-data/lde-provider.js";
import { compareListening } from "../js/listening-data/parity.js";

const DAY = 86_400_000, WEEK = 7 * DAY;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
/** n consecutive Sundays from `from` (a Sunday). */
const sundays = (from, n) => Array.from({ length: n }, (_, i) => iso(Date.parse(`${from}T00:00:00Z`) + i * WEEK));
const between = (a, b) => { const out = []; for (let t = Date.parse(`${a}T00:00:00Z`); iso(t) < b; t += WEEK) out.push(iso(t)); return out; };
const weeksOf = (list, n) => Object.fromEntries(list.map((w) => [w, n]));
const ts = (weekStarts, artists, meta = {}) => ({ meta: { weekStarts: [...weekStarts].sort(), lastUpdated: "2026-12-01T00:00:00Z", ...meta }, artists });
const series = (t, key) => fullSeriesFor(t.artists[key], t.meta.weekStarts, weekCoverage(t));
/** What the components saw before LDE.6b's follow-up: only the listed weeks, adjacent. */
const legacySeries = (t, key) => fullSeriesFor(t.artists[key], t.meta.weekStarts);

// ---------------------------------------------------------------- the model
test("coverage: listed weeks are known; missing Sundays are unknown; unconfirmed weeks hold observed plays only", () => {
  const listed = [...sundays("2020-01-05", 4), ...sundays("2020-03-01", 2)];
  const t = ts(listed, { a: { name: "A", weeks: { "2020-01-05": 3 } }, b: { name: "B", weeks: { "2020-03-08": 2 } } },
    { unconfirmedWeekStarts: ["2020-03-08"] });
  const c = weekCoverage(t);
  assert.deepEqual(c.weeks, sundays("2020-01-05", 10), "every calendar week from the first to the last");
  assert.equal(c.unknownWeeks, 4);
  assert.equal(c.unconfirmedWeeks, 1);
  assert.equal(c.complete, false);
  assert.equal(c.isConfirmed("2020-01-12"), true);
  assert.equal(c.isConfirmed("2020-02-09"), false, "a missing Sunday");
  assert.equal(c.isConfirmed("2020-03-08"), false, "plays observed, coverage not confirmed");
  const status = (k, w) => weekStatus(series(t, k).find((x) => x.weekStart === w));
  assert.equal(status("a", "2020-01-05"), "played");
  assert.equal(status("a", "2020-01-12"), "silent", "confirmed coverage, no plays");
  assert.equal(status("a", "2020-02-09"), "unknown", "no coverage: never silence");
  assert.equal(status("b", "2020-03-08"), "played", "an observed play is a fact without confirmed coverage");
  assert.equal(status("a", "2020-03-08"), "unknown", "another artist's play does not confirm this artist's silence");
  assert.equal(knownThroughout(series(t, "a"), "2020-01-05", "2020-02-01"), true);
  assert.equal(knownThroughout(series(t, "a"), "2020-01-05", "2020-02-10"), false);
});

test("the legacy snapshot shape is fully covered: same weeks, every week confirmed, series unchanged", () => {
  const listed = sundays("2018-01-07", 200);
  const t = ts(listed, { a: { name: "A", weeks: { [listed[3]]: 4, [listed[150]]: 9 } } });
  const c = weekCoverage(t);
  assert.equal(c.complete, true);
  assert.deepEqual(c.weeks, listed);
  assert.deepEqual(series(t, "a"), legacySeries(t, "a"));
  assert.ok(series(t, "a").every((w) => w.covered));
  // The real public snapshot is contiguous: the coverage-aware path is the legacy path.
  const real = JSON.parse(readFileSync(new URL("../data/listening-timeseries.json", import.meta.url), "utf8"));
  const rc = weekCoverage(real);
  assert.equal(rc.complete, true, "every Sunday of the public snapshot is listed");
  assert.deepEqual(rc.weeks, [...real.meta.weekStarts].sort());
});

// ---------------------------------------------------------------- comebacks
// Plays all through 2019, nothing known in 2020 (no source), plays again in 2021.
function discontinuous() {
  const y19 = between("2019-01-06", "2020-01-01"), y21 = between("2021-01-03", "2022-01-01");
  return { y19, y21, t: ts([...y19, ...y21], {
    fan: { name: "Synthetic Fan", weeks: { ...weeksOf(y19.slice(0, 20), 3), ...weeksOf(y21.slice(0, 10), 4) } },
    filler: { name: "Synthetic Filler", weeks: weeksOf([...y19, ...y21], 1) },
  }) };
}

test("comeback: an unknown year between two listening periods is never a gap", () => {
  const { t } = discontinuous();
  assert.ok(detectComebacks("Fan", legacySeries(t, "fan")), "the old, adjacent reading bridged the hole and invented a comeback");
  assert.equal(detectComebacks("Fan", series(t, "fan")), null);
  assert.ok(!computeInsights(t, []).some((c) => c.type === "comeback"));
  assert.ok(!computeListeningLife(t, [], { now: new Date("2021-12-20T12:00:00Z") }).allTraces.some((x) => x.comeback));
});

test("comeback: a confirmed silence is measured in calendar weeks; one unknown week inside it cancels it", () => {
  const all = between("2019-01-06", "2022-01-01");
  const silenceStart = "2019-05-19", back = "2020-07-05";
  const plays = { ...weeksOf(all.filter((w) => w < silenceStart), 2), ...weeksOf(all.filter((w) => w >= back && w < "2020-09-01"), 3) };
  const full = ts(all, { fan: { name: "Fan", weeks: plays }, filler: { name: "F", weeks: weeksOf(all, 1) } });
  const c = detectComebacks("Fan", series(full, "fan"));
  assert.ok(c);
  assert.equal(c.gapWeeks, between(silenceStart, back).length);
  assert.equal(c.returnWeekStart, back);
  // Partially covered: one week of the silence has no source.
  const holed = ts(all.filter((w) => w !== "2019-11-03"), full.artists);
  assert.equal(detectComebacks("Fan", series(holed, "fan")), null);
  // Confirmed in a week, but unconfirmed for this artist: still unknown.
  const unconfirmed = ts(all, full.artists, { unconfirmedWeekStarts: ["2019-11-03"] });
  assert.equal(detectComebacks("Fan", series(unconfirmed, "fan")), null);
});

// ---------------------------------------------------------------- obsessions
test("obsession: a stretch never spans unknown weeks", () => {
  const a = between("2020-01-05", "2020-02-05"), b = between("2020-08-02", "2020-09-03");
  // 7 plays in the last known week before the hole, 7 in the first after it, 1 a week elsewhere.
  const weeks = { ...weeksOf(a, 1), ...weeksOf(b, 1), [a.at(-1)]: 7, [b[0]]: 7 };
  const t = ts([...a, ...b], { x: { name: "X", weeks } });
  const old = detectObsessions("X", legacySeries(t, "x"));
  // Either side alone holds at most 11 plays; anything more crosses the hole.
  assert.ok(old && old.windowPlays > 11, "the old reading glued weeks six months apart into one stretch");
  const now = detectObsessions("X", series(t, "x"));
  assert.ok(!now || now.windowPlays <= 11, "no window crosses the unknown weeks");
  if (now) assert.ok(knownThroughout(series(t, "x"), now.windowStart, iso(Date.parse(`${now.windowStart}T00:00:00Z`) + now.windowWeeks * WEEK)));
  // The same plays over contiguous coverage do form the stretch.
  const cont = ts(between("2020-01-05", "2020-12-31"), { x: { name: "X", weeks: { ...weeksOf(a, 1), [a.at(-1)]: 7, [iso(Date.parse(`${a.at(-1)}T00:00:00Z`) + WEEK)]: 7 } } });
  assert.ok(detectObsessions("X", series(cont, "x")).windowPlays > 11, "contiguous coverage: the two bursts are one stretch");
});

// ---------------------------------------------------------------- dormancy
test("dormancy: quiet since the last play only when every later week is covered", () => {
  const now = new Date("2024-06-03T12:00:00Z");
  const all = between("2016-01-03", "2024-06-01");
  const make = (listed, meta) => ts(listed, {
    old: { name: "Old Favourite", weeks: weeksOf(all.filter((w) => w < "2018-01-01"), 3) },
    cur: { name: "Current", weeks: weeksOf(listed.filter((w) => w >= "2023-01-01"), 2) },
  }, meta);
  const dormant = (t) => computeListeningLife(t, [], { now }).allTraces.find((x) => x.key === "old favourite").archetypes.includes("dormant");
  assert.equal(dormant(make(all)), true, "covered through 2024: dormant");
  assert.equal(dormant(make(all.filter((w) => w < "2018-06-01" || w >= "2023-01-01"))), false, "2018-2022 unknown: not dormant");
  assert.equal(dormant(make(all.filter((w) => w < "2021-01-01" || w >= "2021-03-01"))), false, "two unknown months are enough to withhold it");
  assert.equal(dormant(make(all, { unconfirmedWeekStarts: ["2022-05-01"] })), false, "an unconfirmed week too");
});

// ---------------------------------------------------------------- concerts
test("post-concert surge: 'barely listened before' needs every earlier week covered and the history to start before the show", () => {
  const all = between("2019-01-06", "2022-01-01");
  const concert = "2021-06-12";
  const after = all.filter((w) => w >= concert && w < "2021-07-10");
  const t = (listed) => ts(listed, { new: { name: "New", weeks: weeksOf(after, 5) }, f: { name: "F", weeks: weeksOf(listed, 1) } });
  assert.ok(detectPostConcertSurge("New", series(t(all), "new"), concert));
  const holed = t(all.filter((w) => w < "2020-02-01" || w >= "2020-05-01"));
  assert.ok(detectPostConcertSurge("New", legacySeries(holed, "new"), concert), "the old reading read the hole as silence");
  assert.equal(detectPostConcertSurge("New", series(holed, "new"), concert), null);
  const late = t(all.filter((w) => w >= "2021-06-06"));
  assert.equal(detectPostConcertSurge("New", series(late, "new"), "2021-06-01"), null, "a history that starts after the show knows nothing before it");
});

test("concert revival: the quiet window and the time away must be covered", () => {
  const all = between("2015-01-04", "2022-01-01");
  const concert = "2021-05-15";
  const weeks = { ...weeksOf(all.filter((w) => w < "2017-01-01"), 3), ...weeksOf(all.filter((w) => w >= concert && w < "2021-07-01"), 2) };
  const t = (listed) => ts(listed, { fan: { name: "Fan", weeks }, f: { name: "F", weeks: weeksOf(listed, 1) } });
  const r = detectConcertRevival("Fan", series(t(all), "fan"), concert);
  assert.ok(r);
  // Unknown inside the two-year quiet window.
  const inWindow = t(all.filter((w) => w < "2020-01-01" || w >= "2020-04-01"));
  assert.ok(detectConcertRevival("Fan", legacySeries(inWindow, "fan"), concert), "the old reading");
  assert.equal(detectConcertRevival("Fan", series(inWindow, "fan"), concert), null);
  // Unknown between the last play and the quiet window ("N days away").
  const before = t(all.filter((w) => w < "2017-06-01" || w >= "2018-01-01"));
  assert.equal(detectConcertRevival("Fan", series(before, "fan"), concert), null);
  // An unknown stretch in the last 60 days before the show, which the claim does not cover, changes nothing.
  const recent = t(all.filter((w) => w < "2021-04-01" || w >= "2021-04-20"));
  assert.ok(detectConcertRevival("Fan", series(recent, "fan"), concert));
});

test("stayed counts only observed plays and needs no coverage", () => {
  const listed = ["2010-01-03", "2013-01-06", "2016-01-03", "2019-01-06", "2022-01-02"];
  const t = ts(listed, { a: { name: "A", weeks: weeksOf(listed, 1) } });
  assert.equal(detectStayed("A", series(t, "a")).yearSpan, 5);
  assert.deepEqual(detectStayed("A", series(t, "a")), detectStayed("A", legacySeries(t, "a")));
});

// ---------------------------------------------------------------- timeline
test("the timeline keeps unknown years on the axis and draws them as unknown, not as quiet", () => {
  const { t } = discontinuous();
  const life = computeListeningLife(t, [], { now: new Date("2021-12-20T12:00:00Z") });
  assert.deepEqual(life.years, [2019, 2020, 2021], "2020 has no listed week but keeps its place");
  const fan = life.allTraces.find((x) => x.key === "synthetic fan");
  assert.equal(fan.yearCoverage[2020], 0);
  assert.equal(fan.yearCoverage[2019], 1);
  const svg = strandSegments(fan, life.years);
  assert.equal((svg.match(/strand-unknown/g) || []).length, 1);
  // Legacy: fully covered, no unknown marks, the same bars as before.
  const legacy = ts(between("2019-01-06", "2022-01-01"), t.artists);
  const ll = computeListeningLife(legacy, [], { now: new Date("2021-12-20T12:00:00Z") });
  const lf = ll.allTraces.find((x) => x.key === "synthetic fan");
  assert.ok(Object.values(lf.yearCoverage).every((v) => v === 1));
  assert.doesNotMatch(strandSegments(lf, ll.years), /strand-unknown/);
  const { yearCoverage, ...withoutCoverage } = lf;
  assert.equal(strandSegments(withoutCoverage, ll.years), strandSegments(lf, ll.years), "identical markup when everything is covered");
});

// ---------------------------------------------------------------- end to end
const anchor = (y) => { const d = Date.UTC(y, 0, 1); return d + ((7 - new Date(d).getUTCDay()) % 7) * DAY + 12 * 3_600_000; };
/** A declared coverage period as the run freezes it. */
const period = (source, from, to, completeness = "complete", o = {}) => ({ source, from, to, from_inclusive: true, to_inclusive: true,
  completeness, basis: completeness === "complete" ? "declared_by_owner" : "observed_range", ...o });
function pagesOf(cells, coverage = []) {
  // cells: { name: { "YYYY-MM-DD" (Sunday): plays } } → one RPC page.
  const years = new Set();
  const artists = Object.entries(cells).map(([name, weeks]) => {
    const per = new Map();
    let plays = 0;
    for (const [w, n] of Object.entries(weeks).sort()) {
      const t = Date.parse(`${w}T12:00:00Z`);
      let y = new Date(t).getUTCFullYear(); if (t < anchor(y)) y--;
      years.add(y);
      const row = per.get(y) || [y, [], [], []];
      row[1].push(Math.round((t - anchor(y)) / WEEK)); row[2].push(n); row[3].push(1);
      per.set(y, row); plays += n;
    }
    return { name, plays, weeks: [...per.values()] };
  }).sort((a, b) => b.plays - a.plays).map((a, i) => ({ rank: i + 1, key: a.name.toLowerCase(), ...a }));
  const all = Object.values(cells).flatMap((w) => Object.keys(w)).sort();
  return [{ available: true, entities: artists.length, artists, next_cursor: null, first_week: all[0], last_week: all.at(-1),
    week_years: Object.fromEntries([...years].map((y) => [String(y), iso(anchor(y))])), week_basis: { start: "Sunday 12:00 UTC" }, coverage }];
}

// Plays Jan-May 2019 and Jan-Mar 2021; nothing in between.
function twoPeriods() {
  const y19 = between("2019-01-06", "2019-06-01"), y21 = between("2021-01-03", "2021-04-01");
  return { "Synthetic Fan": { ...weeksOf(y19, 3), ...weeksOf(y21, 4) }, "Synthetic Filler": weeksOf([...y19, ...y21], 1) };
}
const comeback = (t) => detectComebacks("Fan", series(t, "synthetic fan"));

test("end to end: a hole between two declared periods tells no story across it; one complete period around both does", () => {
  const cells = twoPeriods();
  const holed = weeklyToTimeseries(pagesOf(cells, [
    period("lastfm_export", "2019-01-01T00:00:00Z", "2019-06-30T00:00:00Z"),
    period("spotify_extended", "2020-12-28T00:00:00Z", "2021-04-30T00:00:00Z")])).timeseries;
  assert.ok(holed.meta.uncoveredWeeks > 50);
  assert.equal(comeback(holed), null);
  assert.ok(!computeInsights(holed, []).some((c) => c.type === "comeback"));
  const covered = weeklyToTimeseries(pagesOf(cells, [period("lastfm_export", "2018-12-01T00:00:00Z", "2021-05-01T00:00:00Z")])).timeseries;
  assert.equal(covered.meta.uncoveredWeeks, 0);
  assert.ok(comeback(covered), "declared complete across the silence: a real comeback");
});

test("an observed range is not coverage: the same span with completeness unknown or partial confirms no week", () => {
  const cells = twoPeriods();
  const span = ["2018-12-01T00:00:00Z", "2021-05-01T00:00:00Z"];
  for (const completeness of ["unknown", "partial"]) {
    const t = weeklyToTimeseries(pagesOf(cells, [period("lastfm_export", ...span, completeness)])).timeseries;
    assert.equal(t.meta.confirmedWeeks, 0, completeness);
    assert.deepEqual(t.meta.unconfirmedWeekStarts, t.meta.weekStarts, `${completeness}: only weeks with plays, all unconfirmed`);
    assert.ok(series(t, "synthetic fan").every((w) => weekStatus(w) !== "silent"), `${completeness}: no silence anywhere`);
    assert.equal(comeback(t), null, completeness);
    assert.deepEqual(t.meta.declaredCoverage[completeness], 1);
  }
  // "complete" needs the owner's declaration: an observed range marked complete is not trusted.
  const odd = weeklyToTimeseries(pagesOf(cells, [period("lastfm_export", ...span, "complete", { basis: "observed_range" })])).timeseries;
  assert.equal(odd.meta.confirmedWeeks, 0);
  // Unreadable or open bounds confirm nothing.
  assert.deepEqual(completeCoverage([period("lastfm_export", null, span[1]), period("lastfm_export", span[0], "not a date")]).spans, []);
});

test("silence-based stories need confirmed coverage: dormancy, 'barely listened before' and revivals vanish over an observed range", () => {
  // An old favourite (2015-2016), a quiet stretch, a show in 2021 and plays after it; a newcomer first heard at a show.
  const all = between("2015-01-04", "2022-01-01");
  const cells = {
    "Old Favourite": { ...weeksOf(all.filter((w) => w < "2017-01-01"), 3), ...weeksOf(all.filter((w) => w >= "2021-05-16" && w < "2021-07-01"), 2) },
    "Newcomer": weeksOf(all.filter((w) => w >= "2021-06-13" && w < "2021-07-11"), 5),
    "Gone": weeksOf(all.filter((w) => w < "2017-06-01"), 2),
    "Filler": weeksOf(all, 1),
  };
  const concerts = [
    { artist: "Old Favourite", date: "2021-05-15", venue: "Synthetic Hall", city: "Nowhere" },
    { artist: "Newcomer", date: "2021-06-12", venue: "Synthetic Hall", city: "Nowhere" },
  ];
  const now = new Date("2021-12-20T12:00:00Z");
  const run = (coverage) => {
    const t = weeklyToTimeseries(pagesOf(cells, coverage)).timeseries;
    const life = computeListeningLife(t, concerts, { now });
    const trace = (k) => life.allTraces.find((x) => x.key === k);
    return { t, insights: computeInsights(t, concerts, { now }), trace };
  };
  const span = ["2014-12-01T00:00:00Z", "2022-01-31T00:00:00Z"];
  const confirmed = run([period("lastfm_export", ...span)]);
  assert.ok(confirmed.insights.some((c) => c.type === "concertRevival"), "revival with declared complete coverage");
  assert.ok(confirmed.insights.some((c) => c.type === "postConcertSurge"), "surge with declared complete coverage");
  assert.ok(confirmed.trace("gone").archetypes.includes("dormant"), "dormant with declared complete coverage");
  for (const completeness of ["unknown", "partial"]) {
    const observed = run([period("lastfm_export", ...span, completeness)]);
    assert.ok(!observed.insights.some((c) => ["concertRevival", "postConcertSurge", "comeback"].includes(c.type)), completeness);
    assert.ok(!observed.trace("gone").archetypes.includes("dormant"), completeness);
    assert.ok(!observed.trace("old favourite").comeback, completeness);
    assert.ok(observed.trace("filler").stayed, `${completeness}: 'stayed' needs only observed plays`);
  }
});

test("boundary weeks: a week is confirmed only when its whole Sunday-12:00-UTC interval is inside complete periods", () => {
  const cells = { A: weeksOf(between("2020-03-01", "2020-04-30"), 2) };
  const confirmedOf = (coverage) => {
    const t = weeklyToTimeseries(pagesOf(cells, coverage)).timeseries;
    return t.meta.weekStarts.filter((w) => !t.meta.unconfirmedWeekStarts.includes(w));
  };
  // A period from Wednesday 4 March to Saturday 18 April: the edge weeks are partly covered.
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-04T00:00:00Z", "2020-04-18T23:00:00Z")]),
    between("2020-03-08", "2020-04-12"), "1 March and 12 April weeks run past the period: unconfirmed");
  // Exact edges: from Sunday 12:00 to the next Sunday 11:59:59.999 inclusive covers the week…
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-08T12:00:00.000Z", "2020-03-15T11:59:59.999Z")]), ["2020-03-08"]);
  // …one millisecond less does not, and neither does an exclusive end before the next Sunday's noon.
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-08T12:00:00.000Z", "2020-03-15T11:59:59.998Z")]), []);
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-08T12:00:00.001Z", "2020-03-15T12:00:00.000Z", "complete", { to_inclusive: false })]), []);
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-08T12:00:00.000Z", "2020-03-15T12:00:00.000Z", "complete", { to_inclusive: false })]), ["2020-03-08"]);
  // Two complete periods meeting inside a week cover it together; a gap of a millisecond between them does not.
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-01T00:00:00Z", "2020-03-11T09:00:00Z"),
    period("spotify_extended", "2020-03-11T09:00:00Z", "2020-03-31T00:00:00Z")]), between("2020-03-01", "2020-03-29"));
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-01T00:00:00Z", "2020-03-11T09:00:00Z"),
    period("spotify_extended", "2020-03-11T09:00:00.002Z", "2020-03-31T00:00:00Z")]).includes("2020-03-08"), false);
  // A partial period next to a complete one does not complete the week.
  assert.deepEqual(confirmedOf([period("lastfm_export", "2020-03-01T00:00:00Z", "2020-03-11T09:00:00Z"),
    period("spotify_extended", "2020-03-11T09:00:00Z", "2020-03-31T00:00:00Z", "partial")]), ["2020-03-01"]);
});

test("pages disagreeing about coverage are a mixed read; the provider ignores the coverage report's observed range", async () => {
  const cells = twoPeriods();
  const a = pagesOf(cells, [period("lastfm_export", "2018-12-01T00:00:00Z", "2021-05-01T00:00:00Z")])[0];
  const pages = [{ ...a, artists: a.artists.slice(0, 1), next_cursor: 1 }, { ...a, artists: a.artists.slice(1), cursor: 1, coverage: [] }];
  assert.throws(() => weeklyToTimeseries(pages), { code: "inconsistent" });
  // The provider: a coverage report saying "Last.fm 2019-2021, no gap months" (observed) while the run declares nothing.
  const meta = { build_id: 7, projection_run_id: 3, projection_hash: "h1", versions: { projection: "p2" }, timezone: "UTC", computed_at: "2026-12-08T10:00:00Z", needs_rebuild: false, cross_source_reconciled: false };
  const page = { ...pagesOf(cells, [])[0], meta };
  const total = page.artists.reduce((x, y) => x + y.plays, 0);
  const client = {
    invalidate() {},
    async status() { return { active_build_id: 7, ready: true, runs: [{ run_id: 3, build_id: 7, status: "complete", projection_hash: "h1", completed_at: meta.computed_at, timezone: "UTC" }] }; },
    async stats(grain) { return { rows: grain === "all" ? [{ period: "all", plays: total, qualified: total, source_asserted: 0, indeterminate: 0, not_qualified: 0, listening_ms_measured: 0, listens_measured: 0, listens_unmeasured: total, share_measured: null }] : [], meta }; },
    async top(kind, p) { return { kind, period: p, entities: page.artists.length, items: page.artists.map((x, i) => ({ rank: i + 1, key: x.key, name: x.name, artist: kind === "artist" ? undefined : x.name, plays: x.plays })), meta }; },
    async coverage() { return { sources: { lastfm_export: { first_day: "2019-01-06", last_day: "2021-03-28", gap_months: [], declared_coverage: [] } }, months_with_multiple_sources: [], meta }; },
    async weeklySeries() { return page; },
  };
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.quality.weekly.state, "complete");
  assert.equal(ds.quality.weekly.confirmedWeeks, 0);
  assert.equal(ds.timeseries.meta.confirmedWeeks, 0);
  assert.ok(ds.quality.notes.some((n) => /no week is confirmed/.test(n)));
  assert.equal(comeback(ds.timeseries), null);
});

test("parity: a vault week with observed plays but no confirmed coverage is a lower bound", () => {
  const W = "2020-06-14";
  const snap = { meta: { weekStarts: [W] }, artists: { a: { name: "A", weeks: { [W]: 10 } }, b: { name: "B", weeks: { [W]: 5 } } } };
  const vault = (aPlays, unconfirmed) => ({ source: "lde", state: "ok", timeseries: { meta: { source: "lde", weekStarts: [W], unconfirmedWeekStarts: unconfirmed ? [W] : [] }, artists: { a: { name: "A", weeks: { [W]: aPlays } }, b: { name: "B", weeks: { [W]: 5 } } } },
    identity: { profile: { totalScrobbles: 1 }, artistCounts: { overall: {} }, topArtistsOverall: [], topTracks: [], meta: {} },
    capabilities: new Set(["weeklyArtistSeries"]), quality: { crossSourceReconciled: false, coverage: { sources: { lastfm_export: {} } }, weekly: { state: "complete" }, notes: [] } });
  const check = (v) => compareListening({ identity: { profile: { totalScrobbles: 1 }, artistCounts: { overall: {} }, topArtistsOverall: [], topTracks: [] }, timeseries: snap }, v).checks.find((c) => c.id === "weekly_artist_counts");
  assert.equal(check(vault(3, false)).verdict, "differs", "confirmed: 3 is exact");
  assert.equal(check(vault(3, true)).verdict, "incomplete", "unconfirmed: at least 3, consistent with 10");
  assert.equal(check(vault(30, true)).verdict, "differs", "at least 30 exceeds the snapshot's 10");
  assert.equal(check(vault(3, true)).detail.vaultUnconfirmedWeeks, 1);
});
