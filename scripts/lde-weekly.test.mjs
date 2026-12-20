// LDE.6b weekly artist series on the client: the adapter from the weekly
// RPC pages to the snapshot's timeseries shape, the existing components on
// it (Listening Timeline, editorial moments, Insights), the provider's
// all-or-nothing read, the Self view's fallback notes and the weekly parity
// checks. SYNTHETIC data only: every artist and count below is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { weeklyToTimeseries, legacyWeekOf, WEEKLY } from "../js/listening-data/lde-adapters.js";
import { createLdeProvider } from "../js/listening-data/lde-provider.js";
import { selfView } from "../js/listening-data/index.js";
import { snapshotDataset } from "../js/listening-data/snapshot-provider.js";
import { compareListening, SNAPSHOT_TOP_N_PER_WEEK } from "../js/listening-data/parity.js";
import { normalizeArtistKey } from "../js/listening-data/provider.js";
import { computeListeningLife, selectEditorialMoments } from "../js/self-timeline.js";
import { computeInsights } from "../js/insights.js";

const DAY = 86_400_000, WEEK = 7 * DAY;
const iso = (t) => new Date(t).toISOString().slice(0, 10);

// ---------------------------------------------------------------- synthetic vault
// Week-year Y: [first Sunday >= Jan 1 of Y at 12:00 UTC, the same for Y+1),
// as lde._week_anchor in the LDE.6b migration.
function anchor(y) {
  const d = Date.UTC(y, 0, 1);
  return d + ((7 - new Date(d).getUTCDay()) % 7) * DAY + 12 * 3_600_000;
}
function weekOf(t) {
  let y = new Date(t).getUTCFullYear();
  if (t < anchor(y)) y--;
  return { wyear: y, wk: Math.floor((t - anchor(y)) / WEEK) };
}

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

const NAMES = ["Synthetic Alpha", "Synthetic Béta", "Synthetic Gamma", "Synthetic Delta", "Synthetic Epsilon", "Synthetic Zeta", "Synthetic Eta"];
const SOURCES = ["lastfm_export", "spotify_extended"];

/** Deterministic synthetic listens: per artist, bursts across 2019-2021, with weekly-boundary edge cases. */
function syntheticListens() {
  seed = 7;
  const out = [];
  const start = Date.UTC(2019, 0, 1), span = Date.UTC(2021, 11, 31) - start;
  NAMES.forEach((name, i) => {
    const n = 300 - i * 35;
    for (let k = 0; k < n; k++) {
      // Some artists cluster (an obsession), some spread (stayed), one stops early (dormant).
      const base = i === 2 ? start + span * 0.8 : i === 5 ? start : start + rnd() * span;
      const t = Math.floor(i === 2 || i === 5 ? base + rnd() * 60 * DAY : base);
      out.push({ name, t, src: rnd() < 0.3 ? 2 : 1 });
    }
  });
  // Boundaries: Sunday 11:59:59 belongs to the previous week; 12:00 opens the next.
  out.push({ name: NAMES[0], t: Date.UTC(2020, 5, 7, 11, 59, 59), src: 1 });
  out.push({ name: NAMES[0], t: Date.UTC(2020, 5, 7, 12, 0, 0), src: 2 });
  // New Year: Jan 1 2021 (Friday) is still in week-year 2020.
  out.push({ name: NAMES[1], t: Date.UTC(2021, 0, 1, 9), src: 1 });
  // The same artist with another spelling (same display key): summed.
  out.push({ name: "SYNTHETIC ALPHA", t: Date.UTC(2020, 5, 10), src: 1 });
  return out;
}

/** A declared coverage period as the run freezes it (lde.coverage of the build's batches). */
const declared = (source, from, to, completeness = "complete") => ({ source, from, to, from_inclusive: true, to_inclusive: true,
  completeness, basis: completeness === "complete" ? "declared_by_owner" : "observed_range" });
// Complete, declared by the owner, well around the synthetic history (2019-2021).
const COVER_ALL = [declared("lastfm_export", "2018-12-01T00:00:00+00:00", "2022-01-31T00:00:00+00:00")];

const META = (o = {}) => ({ build_id: 7, projection_run_id: 3, projection_hash: "h1", versions: { projection: "p2" },
  timezone: "Europe/Amsterdam", computed_at: "2026-12-08T10:00:00.000Z", needs_rebuild: false, cross_source_reconciled: false, ...o });

/** Pages as lde_weekly_artist_series returns them (one vault artist per distinct spelling). */
function pagesFrom(listens, { limit = 3, meta = META(), coverage = COVER_ALL } = {}) {
  const by = new Map();
  for (const l of listens) {
    const a = by.get(l.name) || { name: l.name, plays: 0, cells: new Map() };
    const { wyear, wk } = weekOf(l.t);
    const k = `${wyear}:${wk}`;
    const c = a.cells.get(k) || { wyear, wk, plays: 0, srcs: 0 };
    c.plays++; c.srcs |= l.src; a.plays++;
    a.cells.set(k, c); by.set(l.name, a);
  }
  const ranked = [...by.values()].sort((a, b) => b.plays - a.plays || (a.name < b.name ? -1 : 1));
  const years = new Set(), weekTimes = [];
  const artists = ranked.map((a, i) => {
    const per = new Map();
    for (const c of [...a.cells.values()].sort((x, y) => x.wyear - y.wyear || x.wk - y.wk)) {
      years.add(c.wyear);
      weekTimes.push(anchor(c.wyear) + c.wk * WEEK);
      const row = per.get(c.wyear) || [c.wyear, [], [], []];
      row[1].push(c.wk); row[2].push(c.plays); row[3].push(c.srcs);
      per.set(c.wyear, row);
    }
    return { rank: i + 1, key: a.name.toLowerCase(), name: a.name, plays: a.plays, weeks: [...per.values()] };
  });
  const week_years = Object.fromEntries([...years].sort().map((y) => [String(y), iso(anchor(y))]));
  const common = { available: true, week_basis: { start: "Sunday 12:00 UTC" }, week_years,
    first_week: iso(Math.min(...weekTimes)), last_week: iso(Math.max(...weekTimes)), source_bits: SOURCES, entities: artists.length, coverage, meta };
  const pages = [];
  for (let c = 0; c < artists.length; c += limit) {
    const slice = artists.slice(c, c + limit);
    pages.push({ ...common, cursor: c, limit, returned: slice.length, artists: slice, next_cursor: c + limit < artists.length ? c + limit : null });
  }
  return pages;
}

/** The snapshot-shaped oracle: every Sunday in range, plays per legacy week. */
function oracleTimeseries(listens) {
  const artists = {};
  for (const l of listens) {
    const key = normalizeArtistKey(l.name);
    const a = (artists[key] ||= { name: l.name, weeks: {}, plays: 0 });
    const w = legacyWeekOf(new Date(l.t).toISOString());
    a.weeks[w] = (a.weeks[w] || 0) + 1;
    a.plays++;
  }
  // The display name is the most played spelling (as the adapter does).
  const byName = {};
  for (const l of listens) byName[l.name] = (byName[l.name] || 0) + 1;
  for (const [k, a] of Object.entries(artists)) {
    a.name = Object.entries(byName).filter(([n]) => normalizeArtistKey(n) === k).sort((x, y) => y[1] - x[1])[0][0];
  }
  const all = Object.values(artists).flatMap((a) => Object.keys(a.weeks)).sort();
  const weekStarts = [];
  for (let t = Date.parse(`${all[0]}T00:00:00Z`); iso(t) <= all.at(-1); t += WEEK) weekStarts.push(iso(t));
  return { meta: { weekStarts, lastUpdated: "2026-12-08T10:00:00.000Z", backfillComplete: true },
    artists: Object.fromEntries(Object.entries(artists).map(([k, a]) => [k, { name: a.name, weeks: a.weeks }])) };
}


// ---------------------------------------------------------------- adapter
test("legacy weeks: Sunday 12:00 UTC to Sunday 12:00 UTC, keyed by the Sunday, whatever the time zone", () => {
  assert.equal(legacyWeekOf("2020-06-07T11:59:59Z"), "2020-05-31");
  assert.equal(legacyWeekOf("2020-06-07T12:00:00Z"), "2020-06-07");
  assert.equal(legacyWeekOf("2020-06-13T23:59:59Z"), "2020-06-07");
  assert.equal(legacyWeekOf("2020-06-14T11:59:59+00:00"), "2020-06-07");
  assert.equal(legacyWeekOf("2020-06-14T13:59:59+02:00"), "2020-06-07", "an offset is the same instant");
  assert.equal(legacyWeekOf("2021-01-01T09:00:00Z"), "2020-12-27");
  // The snapshot's own first week (Last.fm weekly chart from 1108296000).
  assert.equal(legacyWeekOf(new Date(1108296000 * 1000).toISOString()), "2005-02-13");
  // The server's week-year arithmetic lands on the same Sunday as legacyWeekOf.
  for (let t = Date.UTC(2018, 11, 20); t < Date.UTC(2022, 0, 15); t += 5 * 3_600_000 + 17_000) {
    const { wyear, wk } = weekOf(t);
    assert.equal(iso(anchor(wyear) + wk * WEEK), legacyWeekOf(new Date(t).toISOString()), new Date(t).toISOString());
  }
});

const withoutFirstSources = (artists) => Object.fromEntries(Object.entries(artists).map(([k, { firstSources, ...rest }]) => [k, rest]));

test("the adapter rebuilds the snapshot's shape exactly: same weeks, same per-artist counts, spellings merged", () => {
  const listens = syntheticListens();
  const oracle = oracleTimeseries(listens);
  const { timeseries, info } = weeklyToTimeseries(pagesFrom(listens), { computedAt: "2026-12-08T10:00:00.000Z" });
  assert.deepEqual(timeseries.meta.weekStarts, oracle.meta.weekStarts);
  assert.deepEqual(withoutFirstSources(timeseries.artists), oracle.artists);
  // The only addition to the snapshot's shape: the source(s) of each
  // artist's first week with plays (for "First recorded week" details).
  for (const [key, a] of Object.entries(timeseries.artists)) {
    const first = Object.keys(a.weeks).filter((w) => a.weeks[w] > 0).sort()[0];
    const mask = listens.filter((l) => normalizeArtistKey(l.name) === key && legacyWeekOf(new Date(l.t).toISOString()) === first)
      .reduce((m, l) => m | l.src, 0);
    assert.deepEqual(a.firstSources, SOURCES.filter((_, i) => mask & (1 << i)), key);
  }
  assert.equal(timeseries.meta.source, "lde");
  assert.equal(timeseries.meta.artistsComplete, true);
  assert.equal(info.artists, NAMES.length + 1, "one vault entity per spelling");
  assert.equal(Object.keys(timeseries.artists).length, NAMES.length, "merged by display key");
  assert.ok(info.multiSourceWeeks > 0, "weeks with plays from both sources are counted");
  assert.equal(timeseries.artists[normalizeArtistKey(NAMES[0])].weeks["2020-05-31"] >= 1, true);
  assert.equal(timeseries.artists[normalizeArtistKey(NAMES[0])].weeks["2020-06-07"] >= 2, true);
  assert.equal(timeseries.artists[normalizeArtistKey(NAMES[1])].weeks["2020-12-27"] >= 1, true);
  // Page size does not change the result.
  assert.deepEqual(withoutFirstSources(weeklyToTimeseries(pagesFrom(listens, { limit: 1 })).timeseries.artists), oracle.artists);
  assert.deepEqual(withoutFirstSources(weeklyToTimeseries(pagesFrom(listens, { limit: 50 })).timeseries.artists), oracle.artists);
});

test("the Listening Timeline, editorial moments and Insights read the vault series exactly as the snapshot-shaped oracle", () => {
  const listens = syntheticListens();
  const oracle = oracleTimeseries(listens);
  const { timeseries } = weeklyToTimeseries(pagesFrom(listens), { computedAt: oracle.meta.lastUpdated });
  const now = new Date("2021-12-20T12:00:00Z");
  const concerts = [{ artist: NAMES[2], date: "2021-10-20", venue: "Synthetic Hall", city: "Nowhere" }];
  const a = computeListeningLife(timeseries, concerts, { now }), b = computeListeningLife(oracle, concerts, { now });
  assert.ok(b.traces.length > 0, "the oracle tells stories");
  assert.deepEqual(a, b);
  assert.deepEqual(selectEditorialMoments(a.traces, { now }), selectEditorialMoments(b.traces, { now }));
  assert.deepEqual(computeInsights(timeseries, concerts, { now }), computeInsights(oracle, concerts, { now }));
});

test("a partial or inconsistent series is never used: missing pages, open cursors, sums or unknown week-years throw", () => {
  const pages = pagesFrom(syntheticListens());
  assert.ok(pages.length >= 3);
  const code = (f) => { try { f(); return null; } catch (e) { return e.code; } };
  assert.equal(code(() => weeklyToTimeseries([])), "incomplete");
  assert.equal(code(() => weeklyToTimeseries([pages[0], pages[2]])), "incomplete", "a page missing in the middle");
  assert.equal(code(() => weeklyToTimeseries(pages.slice(0, -1))), "incomplete", "the last page missing");
  assert.equal(code(() => weeklyToTimeseries([...pages.slice(0, -1), { ...pages.at(-1), next_cursor: 99 }])), "incomplete");
  assert.equal(code(() => weeklyToTimeseries([...pages, pages.at(-1)])), "incomplete", "a duplicated page");
  const bad = structuredClone(pages);
  bad[1].artists[0].plays += 1;
  assert.equal(code(() => weeklyToTimeseries(bad)), "inconsistent", "weeks must add up to the artist's plays");
  const noYear = structuredClone(pages);
  delete noYear[0].week_years[String(noYear[0].artists[0].weeks[0][0])];
  assert.equal(code(() => weeklyToTimeseries(noYear)), "inconsistent");
  assert.equal(code(() => weeklyToTimeseries([{ available: false, reason: "weekly_not_projected" }])), "not_projected");
});

test("only weeks wholly inside declared complete periods are confirmed; observed plays elsewhere are listed unconfirmed", () => {
  // Plays in 2019 and 2021 only; Last.fm declared complete around March 2019,
  // Spotify declared complete for spring 2021 and for June-10 July 2021 (May not declared).
  const listens = [
    { name: "Synthetic Alpha", t: Date.UTC(2019, 2, 6, 15), src: 1 },
    { name: "Synthetic Alpha", t: Date.UTC(2021, 2, 3, 15), src: 2 },
    { name: "Synthetic Béta", t: Date.UTC(2021, 6, 7, 15), src: 2 },
  ];
  const coverage = [
    declared("lastfm_export", "2019-03-01T00:00:00+00:00", "2019-03-20T00:00:00+00:00"),
    declared("spotify_extended", "2021-02-25T00:00:00+00:00", "2021-04-30T00:00:00+00:00"),
    declared("spotify_extended", "2021-06-01T00:00:00+00:00", "2021-07-10T00:00:00+00:00"),
  ];
  const { timeseries, info } = weeklyToTimeseries(pagesFrom(listens, { limit: 5, coverage }));
  const ws = timeseries.meta.weekStarts, un = timeseries.meta.unconfirmedWeekStarts;
  assert.ok(ws.includes("2019-03-03") && ws.includes("2021-02-28") && ws.includes("2021-07-04"), "weeks with plays are always listed");
  assert.ok(!ws.some((w) => w > "2019-03-10" && w < "2021-02-21"), "the hole between declared periods is unknown, not zero");
  assert.ok(!ws.some((w) => w >= "2021-04-25" && w <= "2021-05-30"), "May is not declared: unknown, including the weeks at its edges");
  assert.ok(ws.includes("2021-04-18") && ws.includes("2021-06-06"), "full weeks inside the periods are confirmed");
  assert.deepEqual(un, ["2021-07-04"], "the week of 7 July runs past 10 July: plays observed, coverage not confirmed");
  assert.equal(info.confirmedWeeks, ws.length - un.length);
  assert.equal(info.uncoveredWeeks, timeseries.meta.uncoveredWeeks);
  assert.ok(info.uncoveredWeeks > 90);
  // No declared period at all: only weeks with plays are listed, and none is confirmed.
  const bare = weeklyToTimeseries(pagesFrom(listens, { limit: 5, coverage: [] })).timeseries;
  assert.deepEqual(bare.meta.weekStarts, ["2019-03-03", "2021-02-28", "2021-07-04"]);
  assert.deepEqual(bare.meta.unconfirmedWeekStarts, bare.meta.weekStarts);
  assert.equal(bare.meta.confirmedWeeks, 0);
});

// ---------------------------------------------------------------- provider
const ARTIST_PLAYS = (listens) => {
  const m = {};
  for (const l of listens) m[l.name] = (m[l.name] || 0) + 1;
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
};

/** A fake owner client with the LDE.5 reads plus weeklySeries. */
function weeklyClient({ listens = syntheticListens(), weekly = "ok", hashes = null, limit = 3 } = {}) {
  let hashIdx = 0;
  const hashNow = () => (hashes ? hashes[Math.min(hashIdx, hashes.length - 1)] : "h1");
  const calls = [];
  const total = listens.length;
  const top = ARTIST_PLAYS(listens);
  const client = {
    calls,
    invalidate() {},
    async status() {
      calls.push("status");
      const h = hashNow();
      return { active_build_id: 7, ready: true, runs: [{ run_id: 3, build_id: 7, status: "complete", projection_hash: h, completed_at: "2026-12-08T10:00:00.000Z", timezone: "Europe/Amsterdam" }] };
    },
    async stats(grain) {
      const meta = META({ projection_hash: hashNow() });
      if (grain === "all") return { rows: [{ period: "all", plays: total, qualified: total, source_asserted: 0, indeterminate: 0, not_qualified: 0, listening_ms_measured: 0, listens_measured: 0, listens_unmeasured: total, share_measured: null }], meta };
      return { rows: [2019, 2020, 2021].map((y) => ({ period: String(y), plays: listens.filter((l) => new Date(l.t).getUTCFullYear() === y).length })), meta };
    },
    async top(kind, period) {
      return { kind, period, entities: top.length, items: top.map(([name, plays], i) => ({ rank: i + 1, key: name.toLowerCase(), name: kind === "artist" ? name : `Song ${i}`, artist: kind === "artist" ? undefined : name, plays })), meta: META({ projection_hash: hashNow() }) };
    },
    async coverage() {
      return { sources: { lastfm_export: { first_day: "2019-01-01", last_day: "2021-12-31", gap_months: [], plays: total } }, months_with_multiple_sources: [], meta: META({ projection_hash: hashNow() }) };
    },
    async weeklySeries(cursor, lim) {
      calls.push(`weekly:${cursor}`);
      assert.equal(lim, WEEKLY.pageLimit, "the provider asks for full pages");
      const h = hashNow();
      // The projection changes after the first weekly page (once): the provider must retry.
      if (hashes && cursor > 0) hashIdx++;
      if (weekly === "not_projected") return { available: false, reason: "weekly_not_projected", meta: META({ projection_hash: h }) };
      if (weekly === "error") { const e = new Error("x"); e.code = "network"; throw e; }
      if (weekly === "endless") return { ...pagesFrom(listens, { limit, meta: META({ projection_hash: h }) })[0], cursor, next_cursor: cursor + 1 };
      if (weekly === "stuck") return { ...pagesFrom(listens, { limit, meta: META({ projection_hash: h }) })[0], next_cursor: 0 };
      const pages = pagesFrom(listens, { limit, meta: META({ projection_hash: h }) });
      const p = pages.find((x) => x.cursor === cursor);
      if (weekly === "sum" && p.cursor === 0) return { ...p, artists: p.artists.map((a, i) => (i === 0 ? { ...a, plays: a.plays + 1 } : a)) };
      return p;
    },
  };
  return client;
}

test("the provider serves the weekly series only complete: Timeline, moments and Insights switch to the vault together", async () => {
  const listens = syntheticListens();
  const client = weeklyClient({ listens });
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.state, "ok");
  assert.ok(ds.capabilities.has("weeklyArtistSeries"));
  assert.equal(ds.quality.weekly.state, "complete");
  assert.deepEqual(ds.timeseries.artists, weeklyToTimeseries(pagesFrom(listens)).timeseries.artists);
  assert.deepEqual(client.calls.filter((c) => c.startsWith("weekly")), ["weekly:0", "weekly:3", "weekly:6"]);
  const snap = snapshotDataset({ meta: {}, profile: { totalScrobbles: 1 } }, oracleTimeseries(listens));
  const v = selfView(snap, ds);
  assert.deepEqual(v.sections, { hero: "lde", rankings: "lde", artistSheet: "lde", moments: "lde", timeline: "lde", insights: "lde" });
  assert.equal(v.timeseries, ds.timeseries);
  assert.ok(!v.notes.some((n) => /weekly series/.test(n)), "no fallback note when the vault serves it");
});

test("anything short of a complete weekly series keeps the snapshot for stories, the timeline and Insights, with the reason", async () => {
  const snapTs = oracleTimeseries(syntheticListens());
  const snap = snapshotDataset({ meta: {}, profile: { totalScrobbles: 1 } }, snapTs);
  const cases = [
    ["not_projected", "not_projected", /no weekly series yet/],
    ["error", "error", /could not be read\./],
    ["endless", "too_large", /larger than this page reads/],
    ["stuck", "incomplete", /could not be read completely/],
    ["sum", "inconsistent", /did not add up/],
  ];
  for (const [mode, state, note] of cases) {
    const client = weeklyClient({ weekly: mode, limit: 1 });
    const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
    assert.equal(ds.state, "ok", mode);
    assert.equal(ds.quality.weekly.state, state, mode);
    assert.equal(ds.timeseries, null, `${mode}: no partial series`);
    assert.ok(!ds.capabilities.has("weeklyArtistSeries"), mode);
    if (mode === "endless") assert.equal(client.calls.filter((c) => c.startsWith("weekly")).length, WEEKLY.maxPages, "bounded");
    const v = selfView(snap, ds);
    assert.equal(v.sections.hero, "lde", `${mode}: the hero still comes from the vault`);
    assert.deepEqual([v.sections.moments, v.sections.timeline, v.sections.insights], ["snapshot", "snapshot", "snapshot"], mode);
    assert.equal(v.timeseries, snapTs, mode);
    assert.ok(v.notes.some((n) => note.test(n)), `${mode}: ${v.notes.join(" | ")}`);
  }
});

test("a projection that changes between weekly pages is never mixed: the provider retries the whole read", async () => {
  const client = weeklyClient({ hashes: ["h1", "h2"] });
  const ds = await createLdeProvider({ client, isSignedIn: () => true }).load();
  assert.equal(ds.state, "ok");
  assert.equal(ds.quality.provenance?.projectionHash ?? "h2", "h2");
  assert.equal(client.calls.filter((c) => c === "status").length, 2, "status read again after the mismatch");
  assert.equal(ds.quality.weekly.state, "complete");
  // Keeps changing: "projecting", the snapshot stays.
  const moving = weeklyClient({ hashes: ["h1", "h2", "h3", "h4", "h5", "h6", "h7"] });
  const ds2 = await createLdeProvider({ client: moving, isSignedIn: () => true }).load();
  assert.equal(ds2.state, "projecting");
  assert.equal(ds2.timeseries, null);
});

// ---------------------------------------------------------------- parity
function weeklyParityFixture() {
  // Snapshot weeks: W1 lists 40 artists (truncated), W2 lists 3 (complete).
  const W1 = "2020-06-07", W2 = "2020-06-14";
  const artists = {};
  for (let i = 0; i < SNAPSHOT_TOP_N_PER_WEEK; i++) artists[`synthetic filler ${String(i).padStart(2, "0")}`] = { name: `Synthetic Filler ${i}`, weeks: { [W1]: 10 + i } };
  artists["synthetic alpha"] = { name: "Synthetic Alpha", weeks: { [W2]: 200 } };
  artists["synthetic beta"] = { name: "Synthetic Beta", weeks: { [W2]: 150 } };
  artists["synthetic gamma"] = { name: "Synthetic Gamma", weeks: { [W2]: 100 } };
  const snapTs = { meta: { weekStarts: [W1, W2] }, artists };
  const vault = structuredClone(snapTs);
  vault.meta = { source: "lde", weekStarts: [W1, W2] };
  return { W1, W2, snapTs, vault };
}

const lastfmOnly = (vaultTs, years = []) => ({
  source: "lde", state: "ok", identity: { profile: { totalScrobbles: 1 }, artistCounts: { overall: {} }, topArtistsOverall: [], topTracks: [], meta: {} },
  timeseries: vaultTs, capabilities: new Set(vaultTs ? ["weeklyArtistSeries"] : []), years,
  quality: { crossSourceReconciled: false, coverage: { sources: { lastfm_export: {} } }, weekly: { state: vaultTs ? "complete" : "not_projected" }, notes: [] },
});
const snapshotOf = (ts) => ({ identity: { profile: { totalScrobbles: 1 }, artistCounts: { overall: {} }, topArtistsOverall: [], topTracks: [] }, timeseries: ts });
const weeklyCheck = (r) => r.checks.find((c) => c.id === "weekly_artist_counts");

test("weekly parity: equal series match; a top-40 snapshot week makes absence unknown, never 0; a bound still proves a difference", () => {
  const { W1, W2, snapTs, vault } = weeklyParityFixture();
  let c = weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault)));
  // Alpha, Beta and Gamma are absent from W1, which lists 40 artists: their
  // W1 values are unknown (at most 10), even though the vault says 0.
  assert.equal(c.verdict, "incomplete");
  assert.equal(c.detail.weeksCompared, 2);
  assert.equal(c.detail.snapshotTruncatedWeeks, 1);
  const row = (a) => c.detail.rows.find((r) => r.artist === a);
  assert.deepEqual([row("synthetic alpha").match, row("synthetic alpha").unknown, row("synthetic alpha").differs], [1, 1, 0]);
  assert.deepEqual([row("synthetic filler 39").match, row("synthetic filler 39").unknown], [2, 0], "absent from the complete W2 is 0");

  // 5 vault plays in W1: below the week's smallest listed count, still unknown.
  vault.artists["synthetic alpha"].weeks[W1] = 5;
  c = weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault)));
  assert.equal(c.verdict, "incomplete");

  // 60 plays in W1 is above the week's smallest listed count (10): the
  // snapshot would have listed Alpha, so this is a real difference.
  vault.artists["synthetic alpha"].weeks[W1] = 60;
  c = weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault)));
  assert.equal(c.verdict, "differs");
  assert.deepEqual(c.detail.rows.find((r) => r.artist === "synthetic alpha").examples, [{ week: W1, snapshot: null, snapshotAtMost: 10, vault: 60 }]);

  // Over the complete week only: equal series match; absence is zero there.
  delete vault.artists["synthetic alpha"].weeks[W1];
  vault.meta.weekStarts = [W2];
  c = weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault)));
  assert.equal(c.verdict, "match");
  vault.artists["synthetic beta"].weeks[W2] = 151;
  assert.equal(weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault))).verdict, "match", "within tolerance");
  vault.artists["synthetic gamma"].weeks[W2] = 90;
  assert.equal(weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault))).verdict, "differs");
  delete vault.artists["synthetic gamma"].weeks[W2];
  vault.artists["synthetic gamma"].weeks[W2] = 100;
  vault.artists["synthetic filler 39"].weeks[W2] = 9;
  assert.equal(weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault))).verdict, "differs", "vault plays where the complete snapshot week has none");
});

test("weekly parity: weeks the vault does not cover are not compared; no vault series is not comparable; unlike sources are not comparable", () => {
  const { W2, snapTs, vault } = weeklyParityFixture();
  vault.meta.weekStarts = [W2];
  let c = weeklyCheck(compareListening(snapshotOf(snapTs), lastfmOnly(vault)));
  assert.equal(c.detail.weeksCompared, 1);
  assert.equal(c.detail.weeksNotInVault, 1);
  const r = compareListening(snapshotOf(snapTs), lastfmOnly(null));
  c = weeklyCheck(r);
  assert.equal(c.verdict, "not_comparable");
  assert.match(c.reason, /weekly artist series is not available/);
  assert.equal(r.weekly.vaultWeekly, "not_projected");
  const mixed = lastfmOnly(vault);
  mixed.quality.coverage.sources = { lastfm_export: {}, spotify_extended: {} };
  c = weeklyCheck(compareListening(snapshotOf(snapTs), mixed));
  assert.equal(c.verdict, "not_comparable");
  assert.equal(compareListening(snapshotOf(snapTs), mixed).overall, "not_established");
});

test("yearly totals: a year with a top-40 snapshot week is a lower bound, never a match or a false difference", () => {
  const { snapTs, vault } = weeklyParityFixture();
  const sum = Object.values(snapTs.artists).reduce((a, e) => a + Object.values(e.weeks).reduce((x, y) => x + y, 0), 0);
  const yearly = (plays) => compareListening(snapshotOf(snapTs), lastfmOnly(vault, [{ year: 2020, plays }])).checks.find((c) => c.id === "yearly_totals");
  assert.equal(yearly(sum).verdict, "incomplete", "equal, but the snapshot year is truncated");
  assert.equal(yearly(sum + 5000).verdict, "incomplete", "more in the vault is consistent with a truncated snapshot");
  assert.equal(yearly(sum - 500).verdict, "differs", "the snapshot's lower bound already exceeds the vault");
  // A year without any truncated week is complete: equal matches.
  const small = { meta: { weekStarts: ["2020-06-14"] }, artists: { a: { name: "A", weeks: { "2020-06-14": 7 } } } };
  const c = compareListening(snapshotOf(small), lastfmOnly(small, [{ year: 2020, plays: 7 }])).checks.find((x) => x.id === "yearly_totals");
  assert.equal(c.verdict, "match");
  assert.equal(c.detail.rows[0].snapshotComplete, true);
});

test("weekly conversion computes each calendar date once across artists and pages", () => {
  const count = 400, weeks = 26;
  const start = anchor(2022);
  const listens = Array.from({ length: count }, (_, artist) =>
    Array.from({ length: weeks }, (_, i) => ({
      name: `Synthetic artist ${artist}`,
      t: start + (i + 1) * WEEK,
      src: i === 0 ? 3 : 1,
    }))).flat();
  const pages = pagesFrom(listens, { limit: 100, coverage: [] });
  const expectedWeeks = Object.fromEntries(Array.from({ length: weeks }, (_, i) =>
    [iso(start + (i + 1) * WEEK), 1]));
  const base = `${iso(start)}T00:00:00Z`;
  const parse = Date.parse;
  let conversions = 0, result;
  // This is synchronous; restore the native parser even if validation fails.
  // The range starts a week after the base, so coverage enumeration never
  // parses this exact anchor. Only per-artist calendar conversion does.
  try {
    Date.parse = value => {
      if (value === base) conversions++;
      return parse(value);
    };
    result = weeklyToTimeseries(pages);
  } finally {
    Date.parse = parse;
  }
  assert.equal(result.info.pairs, count * weeks);
  assert.equal(result.info.multiSourceWeeks, count);
  assert.equal(result.info.confirmedWeeks, 0);
  assert.deepEqual(result.timeseries.meta.unconfirmedWeekStarts, Object.keys(expectedWeeks));
  assert.equal(Object.keys(result.timeseries.artists).length, count);
  for (const artist of Object.values(result.timeseries.artists)) {
    assert.deepEqual(artist.weeks, expectedWeeks);
    assert.deepEqual(artist.firstSources, SOURCES);
  }
  assert.equal(conversions, weeks, "one calendar conversion per distinct week, not per artist-week");
});
