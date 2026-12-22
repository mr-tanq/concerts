// LDE.6 end to end on a real (throwaway) database: the reviewed owner client,
// the vault provider, the compatibility adapters, the Self view and the
// dual-run report, against the deployed LDE schema with SYNTHETIC histories.
// The client's fetch is routed to psql as the signed-in owner (role
// authenticated, request.jwt.claims), the way PostgREST would call the RPCs.

import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";
import { project } from "./projection-helpers.mjs";
import { psqlTransport } from "../import/psql-transport.mjs";
import { createOwnerClient } from "../../../js/lde/owner-client.js";
import { createLdeProvider } from "../../../js/listening-data/lde-provider.js";
import { snapshotDataset } from "../../../js/listening-data/snapshot-provider.js";
import { selfView, createListeningDataController } from "../../../js/listening-data/index.js";
import { compareListening } from "../../../js/listening-data/parity.js";
import { normalizeArtistKey } from "../../../js/listening-data/provider.js";
import { legacyWeekOf } from "../../../js/listening-data/lde-adapters.js";
import { computeListeningLife, selectEditorialMoments } from "../../../js/self-timeline.js";
import { computeInsights } from "../../../js/insights.js";
import { mountWrapped } from "../../../js/listening-data/wrapped.js";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000006a1";
const B = "00000000-0000-4000-8000-0000000006b2";
const TZ = "Europe/Amsterdam";
const LASTFM = { ts_basis: "start", ms_played: null, reason_start: null, reason_end: null, skipped: null, shuffle: null, offline: null, private_session: null, platform: null };

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Synthetic Last.fm history: 2,400 scrobbles of 14 invented artists, 2021-2024. */
function lastfmHistory() {
  const rnd = mulberry32(11);
  const rows = [];
  for (let i = 0; i < 2400; i++) {
    const a = Math.floor(14 * rnd() ** 2);
    const t = Date.parse("2021-01-03T10:00:00Z") + Math.floor(rnd() * 1400) * 86_400_000 + Math.floor(rnd() * 12) * 3_600_000;
    rows.push(row(`lf-${i}`, { ...LASTFM, ts: new Date(t).toISOString(), artist: `Self Artist ${String.fromCharCode(65 + a)}${a === 3 ? "é" : ""}`, track: `Track ${Math.floor(rnd() * 4)}`, album: `Album ${a % 3}` }));
  }
  return rows;
}

/** The public-snapshot shape a Last.fm job would write for the same scrobbles (weekly charts run Sunday 12:00 UTC to Sunday 12:00 UTC, every Sunday listed). */
function snapshotOf(rows) {
  const counts = {}, weeks = {}, names = {}, tracks = {};
  for (const r of rows) {
    const k = normalizeArtistKey(r.artist);
    names[k] = r.artist;
    counts[k] = (counts[k] || 0) + 1;
    const w = legacyWeekOf(r.ts);
    (weeks[k] ||= {})[w] = (weeks[k][w] || 0) + 1;
    const tk = `${k}|${r.track}`;
    tracks[tk] = (tracks[tk] || { name: r.track, artist: r.artist, playcount: 0 }); tracks[tk].playcount++;
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const used = [...new Set(Object.values(weeks).flatMap((w) => Object.keys(w)))].sort();
  const weekStarts = [];
  for (let t = Date.parse(`${used[0]}T00:00:00Z`); new Date(t).toISOString().slice(0, 10) <= used.at(-1); t += 7 * 86_400_000)
    weekStarts.push(new Date(t).toISOString().slice(0, 10));
  return {
    identity: {
      meta: { lastUpdated: "2025-01-01T00:00:00.000Z", artistCountsComplete: true },
      profile: { totalScrobbles: rows.length, registeredAt: "2021-01-01T00:00:00.000Z", url: null },
      topArtistsOverall: top.slice(0, 12).map(([k, n]) => ({ name: names[k], playcount: n, url: null })),
      topArtistsMonth: [], artistCounts: { overall: counts, month: {} }, topTracksByArtist: {},
      topTracks: Object.values(tracks).sort((a, b) => b.playcount - a.playcount || (a.artist + a.name < b.artist + b.name ? -1 : 1)).slice(0, 12),
      topAlbums: [], recentTracks: [],
    },
    timeseries: { meta: { lastUpdated: "2025-01-01T00:00:00.000Z", weekStarts },
      artists: Object.fromEntries(Object.entries(weeks).map(([k, w]) => [k, { name: names[k], weeks: w }])) },
  };
}

/** A signed-in owner (fake session) whose client calls the database as that owner. */
function signedInClient(c, db, sub) {
  const t = psqlTransport(c, db, sub);
  const fetch = async (url, init) => {
    const fn = /\/rest\/v1\/rpc\/(\w+)$/.exec(url)[1];
    assert.equal(init.headers.Authorization, `Bearer token-${sub}`);
    try {
      const value = await t.call(fn, JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => value };
    } catch (e) {
      return { ok: false, status: 400, json: async () => ({ message: e.code }) };
    }
  };
  const listeners = new Set();
  const auth = { ownerId: () => sub, isSignedIn: () => true, getAccessToken: async () => `token-${sub}`, onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  const client = createOwnerClient({ auth, fetch, url: "https://vault.example.invalid", anonKey: "k" });
  return { client, auth, calls: t.calls, provider: createLdeProvider({ client, isSignedIn: () => true }) };
}

test("LDE.6: Self through the vault provider on a real database (synthetic histories)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("self6");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = owner(c, db, A);
  const lf = lastfmHistory();
  const snap = snapshotOf(lf);
  const snapshot = snapshotDataset(snap.identity, snap.timeseries);
  const now = new Date("2026-12-08T12:00:00Z");
  const A_ = signedInClient(c, db, A);

  await t.test("an empty vault: state empty, Self keeps the snapshot", async () => {
    const ds = await A_.provider.load({ now });
    assert.equal(ds.state, "empty");
    const v = selfView(snapshot, ds);
    assert.equal(v.identity, snap.identity);
    assert.ok(v.notes.some((n) => /vault is empty/i.test(n)));
    assert.equal(compareListening(snapshot, ds).overall, "unavailable");
  });

  await t.test("a build without a projection: not ready, Self keeps the snapshot", async () => {
    // The owner declares this export complete for its period (LDE.6b: only a
    // declared complete period can confirm silence; an observed range cannot).
    a.importAll(lf, { source: "lastfm_export", options: { declared_complete: true } });
    a.rebuild();
    const ds = await A_.provider.load({ now });
    assert.equal(ds.state, "not_ready");
    assert.equal(selfView(snapshot, ds).source, "snapshot");
  });

  let first;
  await t.test("a complete projection: the identity view matches the database and the synthetic oracle", async () => {
    assert.equal(project(c, db, A, TZ).done, true);
    first = await A_.provider.load({ now });
    assert.equal(first.state, "ok");
    const v = first.identity;
    const stats = a.call("lde_stats", lit("all"));
    assert.equal(v.profile.totalScrobbles, stats.rows[0].plays);
    assert.equal(v.profile.totalScrobbles, lf.length, "every scrobble is a source-asserted play");
    assert.deepEqual(v.topArtistsOverall.map((x) => [normalizeArtistKey(x.name), x.playcount]), snap.identity.topArtistsOverall.map((x) => [normalizeArtistKey(x.name), x.playcount]));
    assert.deepEqual(v.artistCounts.overall, snap.identity.artistCounts.overall, "per-artist counts, keys normalised like identity.js");
    assert.equal(v.meta.artistCountsComplete, true);
    assert.equal(v.listening.shareMeasured, 0, "Last.fm has no durations: none is invented");
    assert.ok(first.quality.notes.some((n) => /No play has a measured duration/.test(n)));
    assert.equal(v.listening.measuredMs, 0);
    assert.equal(v.profile.registeredAt.slice(0, 4), "2021");
    assert.equal(first.quality.crossSourceReconciled, false);
    assert.equal(first.quality.provenance.timezone, TZ);
    assert.equal(first.quality.provenance.versions.matcher, "m0");
    assert.ok(first.quality.provenance.projectionHash);
    assert.deepEqual(new Set(A_.calls), new Set(["lde_projection_status", "lde_stats", "lde_top", "lde_coverage_report", "lde_weekly_artist_series"]), "only the allowlisted reads");
    const view = selfView(snapshot, first);
    assert.deepEqual(view.sections, { hero: "lde", rankings: "lde", artistSheet: "lde", moments: "lde", timeline: "lde", insights: "lde" });
    assert.equal(view.timeseries, first.timeseries);
  });

  await t.test("private creations are ranked separately before the limit, without losing counts or history", async () => {
    const before = a.call("lde_top", lit("artist"), lit("all"), 2, lit("plays"));
    const marked = before.items[0];
    const stats = a.call("lde_stats", lit("all"));
    c.sql(`update lde.owner_state set settings = settings || jsonb_build_object('creation_artist_keys', jsonb_build_array(${lit(marked.key)}::text)) where owner_id = ${lit(A)}`, { db });
    try {
      const after = a.call("lde_top", lit("artist"), lit("all"), 2, lit("plays"));
      assert.equal(after.items.length, 2, "the next artist fills the vacated rank");
      assert.equal(after.items[0].key, before.items[1].key);
      assert.equal(after.items[0].rank, 1);
      assert.deepEqual(after.my_creations.map(x => [x.key, x.plays]), [[marked.key, marked.plays]]);
      assert.equal(after.entities, before.entities - 1);
      assert.equal(after.creation_entities, 1);
      assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, stats.rows[0].plays);
      A_.client.invalidate();
      const ds = await A_.provider.load({ now });
      assert.equal(ds.identity.profile.totalScrobbles, lf.length);
      assert.equal(ds.identity.myCreations.overall[0].name, marked.name);
      assert.equal(ds.identity.artistCounts.overall[normalizeArtistKey(marked.name)], marked.plays);
      assert.equal(ds.identity.meta.artistCountsComplete, true);
      assert.ok(!ds.identity.topArtistsOverall.some(x => x.name === marked.name));
      assert.deepEqual(ds.timeseries, first.timeseries, "weekly history stays intact");
      const annual = a.call("lde_top", lit("artist"), lit("2023"), 1, lit("plays"));
      assert.ok(!annual.items.some(x => x.key === marked.key));
      assert.equal(annual.my_creations[0].key, marked.key);
      const wrapped = a.call("lde_wrapped", 2023).wrapped;
      assert.equal(wrapped.my_creations[0].plays, annual.my_creations[0].plays);
      assert.ok(!wrapped.top_artists.some(x => x.key === marked.key));
      const measured = a.call("lde_top", lit("artist"), lit("all"), 2, lit("ms"));
      assert.ok(!measured.items.some(x => x.key === marked.key));
    } finally {
      c.sql(`update lde.owner_state set settings = settings - 'creation_artist_keys' where owner_id = ${lit(A)}`, { db });
      A_.client.invalidate();
    }
  });

  await t.test("LDE.6b: the weekly series equals the snapshot's weeks, and the Timeline, moments and Insights tell the same stories", () => {
    assert.equal(first.quality.weekly.state, "complete");
    assert.ok(first.capabilities.has("weeklyArtistSeries"));
    const ts = first.timeseries;
    assert.deepEqual(ts.meta.weekStarts, snap.timeseries.meta.weekStarts, "Sunday 12:00 UTC weeks, every covered Sunday");
    // The vault adds the sources of each artist's first week (firstSources);
    // the weeks themselves must be exactly the scrobbles.
    const withoutFirst = (artists) => Object.fromEntries(Object.entries(artists).map(([k, { firstSources, ...a }]) => [k, a]));
    assert.deepEqual(withoutFirst(ts.artists), snap.timeseries.artists, "per artist, per week, exactly the scrobbles");
    assert.ok(Object.values(ts.artists).every((a) => Array.isArray(a.firstSources) && a.firstSources.length > 0 && a.firstSources.every((s) => s === "lastfm_export")),
      "every artist's first week names its source");
    assert.equal(ts.meta.lastUpdated, first.quality.provenance.computedAt);
    // The run froze the declared period of its build: from the first to the last scrobble, complete.
    const page = a.call("lde_weekly_artist_series", 0, 1);
    const times = lf.map((r) => Date.parse(r.ts)), lo = Math.min(...times), hi = Math.max(...times);
    assert.equal(page.coverage.length, 1);
    assert.deepEqual([page.coverage[0].source, page.coverage[0].completeness, page.coverage[0].basis], ["lastfm_export", "complete", "declared_by_owner"]);
    assert.deepEqual([Date.parse(page.coverage[0].from), Date.parse(page.coverage[0].to)], [lo, hi]);
    // Only weeks wholly inside it are confirmed: the first and last weeks
    // start before the first scrobble or end after the last one.
    const partial = ts.meta.weekStarts.filter((w) => { const s0 = Date.parse(`${w}T12:00:00Z`); return !(lo <= s0 && s0 + 7 * 86_400_000 <= hi + 1); });
    assert.deepEqual(ts.meta.unconfirmedWeekStarts, partial);
    assert.equal(partial.length, 2, "exactly the two boundary weeks");
    assert.equal(ts.meta.confirmedWeeks, ts.meta.weekStarts.length - 2);
    // The same history read the same way: the snapshot-shaped oracle with the same coverage.
    const oracle = { ...snap.timeseries, meta: { ...snap.timeseries.meta, unconfirmedWeekStarts: partial } };
    const concerts = [{ artist: "Self Artist B", date: "2023-05-20", venue: "Synthetic Hall", city: "Nowhere" }];
    const strip = (life) => ({ ...life, lastUpdated: null, lastFetchedAt: null, backfillComplete: null });
    const vl = computeListeningLife(ts, concerts, { now }), sl = computeListeningLife({ ...oracle, meta: { ...oracle.meta, backfillComplete: true } }, concerts, { now });
    assert.ok(sl.traces.length > 0);
    assert.deepEqual(strip(vl), strip(sl));
    assert.deepEqual(selectEditorialMoments(vl.traces, { now }), selectEditorialMoments(sl.traces, { now }));
    assert.deepEqual(computeInsights(ts, concerts, { now }), computeInsights(oracle, concerts, { now }));
  });

  await t.test("dual-run report: Last.fm alone is like for like, and parity is still not established", () => {
    const r = compareListening(snapshot, first, { now });
    assert.equal(r.overall, "not_established");
    const byId = Object.fromEntries(r.checks.map((x) => [x.id, x]));
    assert.equal(byId.total_plays.verdict, "match");
    assert.equal(byId.artist_counts.verdict, "match");
    assert.equal(byId.top_artists.verdict, "match");
    assert.equal(byId.top_tracks.verdict, "match");
    // Every snapshot week lists fewer than 40 artists (complete). The vault's
    // two boundary weeks are unconfirmed, so an artist without plays there is
    // a lower bound of 0: unknown, never a match. Nothing differs.
    const wk = byId.weekly_artist_counts;
    assert.equal(wk.verdict, "incomplete");
    assert.equal(wk.detail.rows.reduce((n, x) => n + x.differs, 0), 0);
    assert.ok(wk.detail.rows.every((x) => x.unknown <= 2), "unknown only in the two unconfirmed weeks");
    assert.equal(r.weekly.vaultUnconfirmedWeeks, 2);
    assert.equal(r.weekly.weeksCompared, snap.timeseries.meta.weekStarts.length);
    assert.equal(r.weekly.snapshotTruncatedWeeks, 0);
    assert.equal(r.vault.projectionHash, first.quality.provenance.projectionHash);
  });

  await t.test("new listening waits for a rebuild: stale, shown with a note; after the rebuild: not ready until projected", async () => {
    a.importAll(lf.slice(0, 600).map((r, i) => row(`sp-${i}`, { ts: new Date(Date.parse(r.ts) + 180_000).toISOString(), artist: r.artist, track: r.track, album: r.album,
      ms_played: i % 3 ? 210_000 : 20_000, reason_end: 1 })), { source: "spotify_extended", options: { declared_complete: true } });
    const stale = await A_.provider.load({ now });
    assert.equal(stale.state, "stale");
    // The new batch is not in the projected build: its declaration confirms nothing in this run.
    assert.deepEqual(a.call("lde_weekly_artist_series", 0, 1).coverage.map((x) => x.source), ["lastfm_export"]);
    assert.equal(stale.timeseries.meta.declaredCoverage.complete, 1);
    assert.equal(selfView(snapshot, stale).source, "lde");
    assert.ok(selfView(snapshot, stale).notes.some((n) => /waiting for a rebuild/.test(n)));
    a.rebuild();
    assert.equal((await A_.provider.load({ now })).state, "not_ready", "the projection of the old build is not shown for the new one");
  });

  await t.test("two unreconciled sources: notes say so, counts are not compared, measured time only from Spotify", async () => {
    assert.equal(project(c, db, A, TZ).done, true);
    const ds = await A_.provider.load({ now });
    assert.equal(ds.state, "ok");
    assert.notEqual(ds.quality.provenance.projectionHash, first.quality.provenance.projectionHash);
    assert.deepEqual(a.call("lde_weekly_artist_series", 0, 1).coverage.map((x) => x.source), ["lastfm_export", "spotify_extended"], "rebuilt and projected: both declarations");
    assert.ok(ds.quality.monthsWithMultipleSources.length > 0);
    assert.ok(ds.quality.notes.some((n) => /not reconciled/.test(n)));
    assert.ok(ds.identity.listening.shareMeasured > 0 && ds.identity.listening.shareMeasured < 1);
    const spotifyMs = Number(c.sql(`select sum(l.ms_played) from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id
      where s.owner_id = ${lit(A)} and l.flags & 34 = 0`, { db }));
    assert.equal(ds.identity.listening.measuredMs, spotifyMs, "measured time is exactly the sum of measured plays");
    const r = compareListening(snapshot, ds);
    assert.equal(r.overall, "not_established");
    for (const id of ["total_plays", "artist_counts", "yearly_totals", "weekly_artist_counts"]) assert.equal(r.checks.find((x) => x.id === id).verdict, "not_comparable", id);
  });

  await t.test("LDE.7: Wrapped from the real lde_wrapped documents, bound to one projection, honest about overlap and time", async () => {
    const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    const root = { innerHTML: "", addEventListener() {} };
    const view = mountWrapped(root, { esc, client: A_.client, auth: A_.auth, now: () => now.getTime(), doc: null, win: null, base: "https://owner.example.invalid/" });
    for (let i = 0; i < 50 && view.state.phase !== "ready"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(view.state.phase, "ready");
    assert.deepEqual(view.state.years, [2021, 2022, 2023, 2024]);
    const overlapYear = Number(a.call("lde_coverage_report").months_with_multiple_sources[0].slice(0, 4));
    const deck = await view.deck(overlapYear);
    assert.equal(deck.available, true);
    const doc = a.call("lde_wrapped", overlapYear).wrapped;
    const plays = deck.stories.find((x) => x.id === "plays");
    assert.equal(plays.plays, doc.plays, "the document's plays, unchanged");
    assert.match(plays.note, /aren't reconciled yet/);
    for (const id of ["top-artists", "top-tracks", "top-albums"]) assert.ok(deck.stories.find((x) => x.id === id).items.length <= 5, id);
    const time = deck.stories.find((x) => x.id === "time");
    if (time) assert.equal(time.lead, "You spent at least", "Last.fm plays have no duration: a lower bound");
    assert.notEqual(deck.framing.mode, "companion");
    const first = await view.deck(2021);
    assert.ok(first.stories.some((x) => x.id === "first-year"), "the first year on record has no discoveries count");
    assert.ok(A_.calls.includes("lde_wrapped"));
    view.dispose();
  });

  await t.test("a newer projection run replaces cached reads: never a mix of runs (real meta)", async () => {
    // Reads of the current run are now in the client's cache.
    const before = await A_.provider.load({ now });
    assert.equal(before.state, "ok");
    assert.ok(A_.client.cachedEntries > 0);
    // A second complete run of the same build (another time zone) becomes the
    // latest: every read must come from it, none from the cache of the first.
    assert.equal(project(c, db, A, "UTC").done, true);
    const status = await A_.client.status();
    const latest = status.runs.filter((r) => r.build_id === status.active_build_id && r.status === "complete")
      .sort((x, y) => Number(y.run_id) - Number(x.run_id))[0];
    assert.equal(latest.timezone, "UTC");
    const after = await A_.provider.load({ now });
    assert.equal(after.state, "ok");
    assert.equal(after.quality.provenance.runId, latest.run_id);
    assert.equal(after.quality.provenance.projectionHash, latest.projection_hash);
    assert.notEqual(after.quality.provenance.runId, before.quality.provenance.runId);
    assert.equal(after.identity.meta.timezone, "UTC", "the identity was built from the new run's reads");
    // The client refuses a read for the old run outright.
    const old = { build_id: before.quality.provenance.buildId, projection_run_id: before.quality.provenance.runId, projection_hash: before.quality.provenance.projectionHash };
    await assert.rejects(A_.client.top("artist", "all", 5, { projection: old }), { code: "projection_mismatch" });
  });

  await t.test("owner isolation: another owner's session sees an empty vault and none of these rows", async () => {
    const B_ = signedInClient(c, db, B);
    const ds = await B_.provider.load({ now });
    assert.equal(ds.state, "empty");
    owner(c, db, B).importAll(lf.slice(0, 50).map((r, i) => row(`b-${i}`, { ...LASTFM, ts: r.ts, artist: "Owner B Artist", track: "B" })), { source: "lastfm_export" });
    owner(c, db, B).rebuild();
    assert.equal(project(c, db, B, TZ).done, true);
    const b = await B_.provider.load({ now });
    assert.deepEqual(b.identity.topArtistsOverall.map((x) => x.name), ["Owner B Artist"]);
    // B declared nothing: an observed range only. No week is confirmed, so no silence is claimed.
    const bPage = owner(c, db, B).call("lde_weekly_artist_series", 0, 1);
    assert.deepEqual(bPage.coverage.map((x) => [x.completeness, x.basis]), [["unknown", "observed_range"]]);
    assert.equal(b.quality.weekly.confirmedWeeks, 0);
    assert.deepEqual(b.timeseries.meta.unconfirmedWeekStarts, b.timeseries.meta.weekStarts);
    assert.ok(b.quality.notes.some((n) => /no week is confirmed/.test(n)));
    assert.ok(!computeInsights(b.timeseries, [], { now }).some((x) => ["comeback", "postConcertSurge", "concertRevival"].includes(x.type)));
    const aAgain = await A_.provider.load({ now });
    assert.ok(!aAgain.identity.topArtistsOverall.some((x) => x.name === "Owner B Artist"));
  });

  await t.test("controller in shadow mode on the real vault: the screen keeps the snapshot, the report is in memory", async () => {
    const ctl = createListeningDataController({ mode: "shadow", provider: A_.provider, auth: A_.auth, now: () => now });
    ctl.setSnapshot(snap.identity, snap.timeseries);
    await ctl.refresh();
    assert.equal(ctl.view, null);
    assert.equal(ctl.report.overall, "not_established");
  });
});
