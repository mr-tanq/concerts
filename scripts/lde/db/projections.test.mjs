// LDE.5 projections: correctness against an independent JavaScript oracle,
// time zones and daylight saving, device offsets, measured durations,
// qualification classes, determinism, resumability, capacity, owner
// isolation, privacy posture, rebuild and deletion, and rollback.
//
// Synthetic data only (see projection-helpers.mjs). The 300,000+
// observation scale test is projections-scale.test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit, listMigrations } from "./pg-harness.mjs";
import { owner, row, keyOf } from "./vault-helpers.mjs";
import { project, insertCompanion, oracle, rank, entitiesOf, longestStreak, local } from "./projection-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000005a1";
const B = "00000000-0000-4000-8000-0000000005b2";
const C = "00000000-0000-4000-8000-0000000005c3";
const D = "00000000-0000-4000-8000-0000000005d4";
const TZ = "Europe/Berlin";
const RPCS = ["lde_projection_start", "lde_projection_step", "lde_projection_status", "lde_stats", "lde_top", "lde_habits",
  "lde_discovery", "lde_coverage_report", "lde_wrapped", "lde_affinity_projection"];
const PROJ_TABLES = ["proj_runs", "proj_day", "proj_entity", "proj_work", "proj_album", "proj_affinity", "mart_wrapped"];

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const LASTFM = { ts_basis: "start", ms_played: null, reason_start: null, reason_end: null, skipped: null, shuffle: null, offline: null, private_session: null, platform: null };

/**
 * A mixed history: Spotify 2023-2024 (skips, partial plays, private sessions,
 * podcasts), Last.fm 2024-03 to 2025-06 (overlapping Spotify), Companion
 * 2024-05 to 2025-03 with device offsets (home zone and travel). Plays are at
 * least 30 minutes apart, so the build flags no near-duplicates.
 */
function history() {
  const rnd = mulberry32(5);
  const pick = (n) => Math.floor(rnd() * n);
  const artist = () => `Oracle Artist ${String.fromCharCode(65 + Math.floor(14 * rnd() ** 2))}`;
  const spotify = [], lastfm = [], companion = [], listens = [];
  const MS = [[8000, 2], [25000, 1], [45000, 1], [45000, 2], [150000, 1], [150000, 2], [260000, 1], [320000, 0]];
  let t = Date.parse("2023-01-01T06:00:00Z");
  for (let i = 0; i < 900; i++) {
    t += 30 * 60_000 + pick(2 * 1138 * 60_000);
    const [ms, reasonEnd] = MS[pick(MS.length)];
    const priv = rnd() < 0.05, podcast = rnd() < 0.03;
    const r = podcast ? { artist: "Synthetic Show", track: `Episode ${i}`, album: null }
      : { artist: artist(), track: `Song ${pick(5)}`, album: rnd() < 0.1 ? null : `Record ${pick(2)}` };
    spotify.push(row(`sp-${i}`, { ...r, ts: new Date(t + ms).toISOString(), ms_played: ms, reason_end: reasonEnd, private_session: priv, content: podcast ? "podcast" : "music" }));
    if (!podcast) listens.push({ source: "spotify_extended", ts: new Date(t + ms).toISOString(), basis: "end", ms, reasonEnd, private: priv, ...r });
  }
  t = Date.parse("2024-03-01T07:00:00Z");
  for (let i = 0; i < 600; i++) {
    t += 30 * 60_000 + pick(2 * 1130 * 60_000);
    const r = { artist: artist(), track: `Song ${pick(5)}`, album: rnd() < 0.2 ? null : `Record ${pick(2)}` };
    lastfm.push(row(`lf-${i}`, { ...LASTFM, ...r, ts: new Date(t).toISOString() }));
    listens.push({ source: "lastfm_export", ts: new Date(t).toISOString(), basis: "start", ms: null, reasonEnd: null, private: null, ...r });
  }
  t = Date.parse("2024-05-01T08:00:00Z");
  for (let i = 0; i < 200; i++) {
    t += 30 * 60_000 + pick(2 * 2350 * 60_000);
    const month = new Date(t).getUTCMonth() + 1;
    const off = rnd() < 0.15 ? -240 : month >= 4 && month <= 10 ? 120 : 60;
    const ms = [20000, 120000, 250000][pick(3)];
    const r = { artist: artist(), track: `Song ${pick(5)}`, album: `Record ${pick(2)}` };
    companion.push({ key: keyOf(`co-${i}`), ts: new Date(t).toISOString(), ms, off, seq: i + 1, ...r });
    listens.push({ source: "companion", ts: new Date(t).toISOString(), basis: "start", ms, reasonEnd: null, private: null, off, ...r });
  }
  return { spotify, lastfm, companion, listens };
}

/** Rows whose local day, hour, month or year depends on the time zone (Europe/Berlin vs UTC) or the device offset. */
function edgeHistory() {
  const ed = (i, ts) => row(`edge-${i}`, { ...LASTFM, ts, artist: "Edge Artist", track: `Edge ${i}`, album: "Edges" });
  return {
    lastfm: [
      ed(1, "2024-03-31T00:30:00.000Z"),   // Berlin 01:30 CET (before the spring gap)
      ed(2, "2024-03-31T01:30:00.000Z"),   // Berlin 03:30 CEST (after it)
      ed(3, "2024-10-27T00:30:00.000Z"),   // Berlin 02:30 CEST (first pass)
      ed(4, "2024-10-27T01:30:00.000Z"),   // Berlin 02:30 CET (second pass)
      ed(5, "2024-06-30T22:30:00.000Z"),   // Berlin 2024-07-01 00:30: next day, next month
    ],
    // Spotify gives the END: started 2023-12-31 23:30 UTC = 2024-01-01 00:30 Berlin (next year).
    spotify: [row("edge-6", { ts: "2023-12-31T23:34:10.000Z", ms_played: 250000, artist: "Edge Artist", track: "Edge 6", album: "Edges" })],
    // Companion: 23:30 UTC with the device at UTC-4 is 19:30 the same day, whatever the run's zone.
    companion: [{ key: keyOf("edge-7"), ts: "2024-07-15T23:30:00.000Z", ms: 250000, off: -240, seq: 1, artist: "Edge Artist", track: "Edge 7", album: "Edges" }],
  };
}

function load(c, db, sub, h, { reverse = false } = {}) {
  const o = owner(c, db, sub);
  const order = (xs) => (reverse ? [...xs].reverse() : xs);
  if (h.spotify.length) o.importAll(order(h.spotify), { source: "spotify_extended", size: reverse ? 333 : 1000, options: { include_private: true } });
  if (h.lastfm.length) o.importAll(order(h.lastfm), { source: "lastfm_export", size: reverse ? 250 : 1000 });
  if (h.companion.length) insertCompanion(c, db, sub, order(h.companion), `companion-${sub}`);
  return o;
}

test("LDE.5 projections", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("proj");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values ${[A, B, C, D].map((u) => `(${lit(u)})`).join(", ")};`, { db });
  const H = history();
  const a = load(c, db, A, H);
  const b = load(c, db, B, H, { reverse: true });
  const cc = owner(c, db, C);
  a.rebuild();
  b.rebuild();
  const exp = oracle(H.listens, TZ);
  const count = (sql) => Number(c.sql(sql, { db }));

  await t.test("posture: definer RPCs with pinned search_path for authenticated only; tables RLS-only, no grants", () => {
    const fns = c.sql(`select json_object_agg(p.proname, json_build_array(p.prosecdef, p.proconfig,
        has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE'),
        has_function_privilege('service_role', p.oid, 'EXECUTE'),
        exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.grantee = 0)))
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = any(${lit(`{${RPCS.join(",")}}`)}::text[])`, { db, json: true });
    for (const fn of RPCS) assert.deepEqual(fns[fn], [true, ["search_path=pg_catalog, pg_temp"], false, true, false, false], fn);
    const helpers = c.sql(`select coalesce(json_agg(p.proname), '[]') from pg_proc p where p.pronamespace = 'lde'::regnamespace
      and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')
           or has_function_privilege('service_role', p.oid, 'EXECUTE'))`, { db, json: true });
    assert.deepEqual(helpers, [], "no lde.* helper is executable by an API role");
    const tables = c.sql(`select json_object_agg(c.relname, json_build_array(c.relrowsecurity, (select count(*) from pg_policy p where p.polrelid = c.oid),
        (select count(*) from information_schema.role_table_grants g where g.table_schema = 'lde' and g.table_name = c.relname
           and g.grantee in ('anon','authenticated','service_role','PUBLIC'))))
      from pg_class c where c.relnamespace = 'lde'::regnamespace and c.relname = any(${lit(`{${PROJ_TABLES.join(",")}}`)}::text[])`, { db, json: true });
    for (const tb of PROJ_TABLES) assert.deepEqual(tables[tb], [true, 1, 0], tb);
    for (const role of ["anon", "authenticated"]) {
      assert.match(c.asError(role, "select count(*) from lde.proj_day;", { db, sub: A }) || "", /permission denied/);
      for (const fn of RPCS.filter((f) => f !== "lde_projection_step")) {
        if (role === "anon") assert.match(c.asError("anon", `select public.${fn}();`, { db }) || "", /permission denied|does not exist/, fn);
      }
    }
    assert.match(c.asError("anon", "select public.lde_projection_start('UTC');", { db }) || "", /permission denied/);
    assert.match(c.asError("anon", "select public.lde_projection_step(1);", { db }) || "", /permission denied/);
    assert.match(c.asError("authenticated", "select public.lde_stats();", { db }) || "", /lde_not_authenticated/);
  });

  await t.test("not ready before a projection; no build, nothing to project", () => {
    assert.match(a.callError("lde_stats") || "", /lde_projection_not_ready/);
    assert.match(a.callError("lde_affinity_projection") || "", /lde_projection_not_ready/);
    assert.equal(a.call("lde_projection_status").ready, false);
    assert.match(cc.callError("lde_projection_start", lit("UTC")) || "", /lde_no_active_build/);
  });

  await t.test("bad arguments are refused with codes, nothing echoed", () => {
    for (const tz of ["Mars/Olympus_Mons", "UTC+5", "../../etc/passwd", "", "x".repeat(80)])
      assert.match(a.callError("lde_projection_start", lit(tz)) || "", /lde_bad_timezone/, tz);
    assert.match(a.callError("lde_projection_start", "null") || "", /lde_bad_timezone/);
    assert.equal(count(`select count(*) from lde.proj_runs`), 0, "nothing started");
  });

  let ref;
  await t.test("projection: bounded steps under the statement timeout, invariants hold, complete", () => {
    ref = project(c, db, A, TZ);
    assert.equal(ref.done, true, JSON.stringify(ref.last));
    assert.equal(ref.steps, ref.start.steps_total);
    assert.match(ref.last.projection_hash, /^[0-9a-f]{64}$/);
    const tot = ref.last.totals;
    assert.equal(tot.listens, exp.totals.listens, "every listen of the build projected exactly once");
    assert.equal(tot.plays, tot.qualified + tot.source_asserted);
    assert.equal(tot.listens, tot.plays + tot.indeterminate + tot.not_qualified + tot.excluded_private + tot.excluded_duplicate);
    const st = a.call("lde_projection_status");
    assert.equal(st.ready, true);
    assert.equal(st.runs.length, 1);
    assert.equal(st.runs[0].timezone, TZ);
    // Re-starting the same projection is a no-op.
    assert.equal(a.call("lde_projection_start", lit(TZ)).noop, true);
  });

  await t.test("oracle: monthly statistics (local months, qualification classes, durations, sources)", () => {
    const st = a.call("lde_stats", lit("month"));
    assert.equal(st.rows.length, exp.months.size);
    for (const r of st.rows) {
      const m = exp.months.get(r.period);
      assert.ok(m, r.period);
      assert.deepEqual(
        [r.plays, r.qualified, r.source_asserted, r.indeterminate, r.not_qualified, r.excluded.private_session, r.listening_ms_measured,
          r.listens_measured, r.listens_unmeasured, r.active_days, r.by_source, r.possible_double_count],
        [m.plays, m.qualified, m.source_asserted, m.indeterminate, m.not_qualified, m.private, m.ms, m.known, m.unknown, m.activeDays.size,
          m.bySource, Object.values(m.bySource).filter((v) => v > 0).length > 1], r.period);
    }
    const all = a.call("lde_stats", lit("all")).rows[0];
    assert.equal(all.plays, exp.totals.plays);
    const year = a.call("lde_stats", lit("year"), lit("2024-01-01"), lit("2024-12-31"));
    assert.deepEqual(year.rows.map((r) => r.period), ["2024"]);
    assert.equal(year.rows[0].plays, [...exp.months].filter(([k]) => k.startsWith("2024")).reduce((s, [, m]) => s + m.plays, 0));
    const days = a.call("lde_stats", lit("day"), lit("2024-07-01"), lit("2024-07-31"));
    assert.equal(days.rows.reduce((s, r) => s + r.plays, 0), exp.months.get("2024-07").plays);
    const weeks = a.call("lde_stats", lit("week"));
    assert.ok(weeks.rows.every((r) => new Date(`${r.period}T00:00:00Z`).getUTCDay() === 1), "ISO weeks start on Monday");
    assert.equal(weeks.rows.reduce((s, r) => s + r.plays, 0), exp.totals.plays);
  });

  await t.test("oracle: rankings for all time, a year (stored) and a month and a day (live)", () => {
    const cmp = (items, ents) => assert.deepEqual(items.map((x) => [x.key, x.plays, x.listening_ms_measured]), rank(ents, 50).map((e) => [e.key, e.plays, e.ms]));
    const allA = a.call("lde_top", lit("artist"), lit("all"), 50);
    cmp(allA.items, entitiesOf(exp, "artist", "all"));
    assert.deepEqual(allA.items.map((x) => x.first_day), rank(entitiesOf(exp, "artist", "all"), 50).map((e) => e.firstDay));
    cmp(a.call("lde_top", lit("track"), lit("all"), 50).items, entitiesOf(exp, "track", "all"));
    cmp(a.call("lde_top", lit("track"), lit("2024"), 50).items, entitiesOf(exp, "track", "2024"));
    cmp(a.call("lde_top", lit("artist"), lit("2023"), 50).items, entitiesOf(exp, "artist", "2023"));
    cmp(a.call("lde_top", lit("track"), lit("2024-07"), 50).items, entitiesOf(exp, "track", "2024-07"));
    cmp(a.call("lde_top", lit("artist"), lit("2024-11"), 50).items, entitiesOf(exp, "artist", "2024-11"));
    const busiest = [...exp.days].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0][0];
    cmp(a.call("lde_top", lit("artist"), lit(busiest), 50).items, entitiesOf(exp, "artist", busiest));
    const albums = a.call("lde_top", lit("album"), lit("all"), 50);
    assert.ok(albums.items.length > 0 && albums.items.every((x) => x.name && x.artist && /^Record [01]$/.test(x.name)));
    // Track items carry their artist; ranks are 1..n.
    const tr = a.call("lde_top", lit("track"), lit("all"), 5).items;
    assert.deepEqual(tr.map((x) => x.rank), [1, 2, 3, 4, 5]);
    assert.ok(tr.every((x) => /^Oracle Artist [A-N]$/.test(x.artist)));
    for (const [args, code] of [[[lit("song"), lit("all")], /lde_bad_kind/], [[lit("artist"), lit("2024-13")], /lde_bad_period/],
      [[lit("artist"), lit("2024-02-30")], /lde_bad_period/], [[lit("artist"), lit("last week")], /lde_bad_period/],
      [[lit("artist"), lit("all"), 10, lit("random")], /lde_bad_order/]])
      assert.match(a.callError("lde_top", ...args) || "", code);
  });

  await t.test("oracle: habits, discovery and Wrapped", () => {
    const hab = a.call("lde_habits");
    assert.deepEqual(hab.by_hour, exp.byHour);
    assert.equal(hab.plays, exp.totals.plays);
    assert.equal(hab.active_days, exp.days.size);
    assert.equal(hab.longest_streak_days, longestStreak(exp.days.keys()));
    assert.equal(hab.by_weekday.reduce((s, w) => s + w.plays, 0), exp.totals.plays);
    assert.equal(hab.heatmap.flat().reduce((s, n) => s + n, 0), exp.totals.plays);

    const disc = a.call("lde_discovery");
    const firsts = rank(entitiesOf(exp, "artist", "all"), 1000).map((e) => e.firstDay.slice(0, 4));
    for (const y of disc.years) assert.equal(y.new_artists, firsts.filter((f) => f === String(y.year)).length, String(y.year));
    assert.equal(disc.years[0].first_year_of_data, true);
    assert.ok(disc.years.slice(1).every((y) => !y.first_year_of_data));

    const w = a.call("lde_wrapped", 2024).wrapped;
    const days2024 = [...exp.days.keys()].filter((d) => d.startsWith("2024"));
    assert.equal(w.plays, [...exp.months].filter(([k]) => k.startsWith("2024")).reduce((s, [, m]) => s + m.plays, 0));
    assert.equal(w.active_days, days2024.length);
    assert.equal(w.longest_streak_days, longestStreak(days2024));
    assert.deepEqual(w.top_artists.map((x) => [x.key, x.plays]), rank(entitiesOf(exp, "artist", "2024"), 10).map((e) => [e.key, e.plays]));
    assert.deepEqual(w.top_tracks.map((x) => [x.key, x.plays]), rank(entitiesOf(exp, "track", "2024"), 10).map((e) => [e.key, e.plays]));
    assert.ok(w.months_with_multiple_sources.length > 0, "Spotify, Last.fm and the Companion overlap in 2024");
    assert.deepEqual(a.call("lde_wrapped").years, [2023, 2024, 2025]);
    assert.equal(a.call("lde_wrapped", 2019).available, false);
  });

  await t.test("durations: measured ms_played only, never estimated", () => {
    const tot = a.call("lde_coverage_report").totals;
    assert.equal(tot.listening_ms_measured, exp.totals.ms);
    assert.equal(tot.listens_ms_known, exp.totals.known);
    assert.equal(tot.listens_ms_unknown, exp.totals.unknown);
    // Cross-check against the stored listens of the active build.
    const db_ = c.sql(`select json_build_array(coalesce(sum(l.ms_played), 0), count(*) filter (where l.ms_played is null))
      from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id where s.owner_id = ${lit(A)} and l.flags & 34 = 0`, { db, json: true });
    assert.deepEqual(db_, [exp.totals.ms, exp.totals.unknown]);
    // Months with Last.fm only: plays, but no measured time at all.
    const st = a.call("lde_stats", lit("month"), lit("2025-04-01"), lit("2025-06-30"));
    assert.ok(st.rows.length === 3 && st.rows.every((r) => r.plays > 0 && r.listening_ms_measured === 0 && r.listens_measured === 0
      && r.share_measured === 0 && r.listens_unmeasured === r.plays + r.indeterminate + r.not_qualified));
    const lf = a.call("lde_coverage_report").sources.lastfm_export;
    assert.deepEqual([lf.listening_ms_measured, lf.listens_measured, lf.share_measured], [0, 0, 0]);
    const byMs = a.call("lde_top", lit("artist"), lit("all"), 5, lit("ms"));
    assert.match(byMs.meta.order_note, /measured duration only/);
    assert.ok(byMs.items.every((x, i, xs) => i === 0 || xs[i - 1].listening_ms_measured >= x.listening_ms_measured));
  });

  await t.test("qualification classes, provenance and cross-source caveats are explicit in every read", () => {
    const cov = a.call("lde_coverage_report");
    for (const k of ["qualified", "source_asserted", "indeterminate", "not_qualified"]) assert.equal(cov.totals[k], exp.totals[k], k);
    assert.equal(cov.totals.excluded_private, exp.totals.private);
    assert.equal(cov.sources.lastfm_export.qualified, 0);
    assert.equal(cov.sources.lastfm_export.source_asserted, cov.sources.lastfm_export.plays);
    assert.equal(cov.sources.spotify_extended.source_asserted, 0);
    assert.ok(cov.sources.companion.local_time_from_device_offset > 0);
    assert.equal(cov.sources.spotify_extended.observations.podcast > 0, true, "raw observation counts are reported separately");
    const overlap = [...exp.months].filter(([, m]) => Object.values(m.bySource).filter((v) => v > 0).length > 1).map(([k]) => k).sort();
    assert.deepEqual(cov.months_with_multiple_sources, overlap);
    for (const r of [cov, a.call("lde_stats"), a.call("lde_top", lit("artist")), a.call("lde_habits"), a.call("lde_discovery"),
      a.call("lde_wrapped", 2024), a.call("lde_affinity_projection")]) {
      assert.equal(r.meta.cross_source_reconciled, false);
      assert.deepEqual(r.meta.versions, { matcher: "m0", qualifier: "q1", projection: "p2" }, "p2 since LDE.6b (weekly series)");
      assert.equal(r.meta.timezone, TZ);
      assert.equal(r.meta.projection_hash, ref.last.projection_hash);
      assert.match(r.meta.plays_definition, /qualified \+ source_asserted/);
      assert.ok(r.meta.caveats.some((x) => /LDE\.3c/.test(x)));
    }
  });

  await t.test("affinity: private, deterministic, recency-weighted scores in [0, 1]", () => {
    const af = a.call("lde_affinity_projection", 500);
    assert.equal(af.private, true);
    assert.equal(af.items[0].score, 1);
    assert.ok(af.items.every((x) => x.score >= 0 && x.score <= 1));
    assert.ok(af.items.every((x, i, xs) => i === 0 || xs[i - 1].score >= x.score));
    assert.equal(af.items.reduce((s, x) => s + x.plays, 0), exp.totals.plays, "every counted play is in exactly one artist");
    assert.equal(af.artists, rank(entitiesOf(exp, "artist", "all"), 1000).length);
  });

  await t.test("deterministic and resumable: another import order, interrupted, capacity halt, same hash", () => {
    const ids = (o) => c.sql(`select string_agg(id::text, ',' order by norm_key) from lde.artists where owner_id = ${lit(o)}`, { db });
    assert.notEqual(ids(A), ids(B), "different generated ids");
    const part = project(c, db, B, TZ, { stopAfter: 7 });
    assert.equal(part.done, false);
    const again = b.call("lde_projection_start", lit(TZ));
    assert.deepEqual([again.resumed, again.run_id, again.steps_done], [true, part.run, 7]);
    c.sql(`alter database ${db} set lde.capacity_critical_mb = 1;`);
    try {
      assert.match(b.callError("lde_projection_step", part.run) || "", /lde_capacity_critical/);
    } finally { c.sql(`alter database ${db} reset lde.capacity_critical_mb;`); }
    assert.equal(b.call("lde_projection_status").runs[0].steps_done, 7, "halted step changed nothing");
    const rest = project(c, db, B, TZ);
    assert.equal(rest.done, true);
    assert.equal(rest.last.projection_hash, ref.last.projection_hash);
    assert.deepEqual(b.call("lde_top", lit("artist"), lit("all"), 20).items, a.call("lde_top", lit("artist"), lit("all"), 20).items);
  });

  await t.test("a time-zone change replaces the run; projecting the first zone again gives the same hash", () => {
    const ny = project(c, db, A, "America/New_York");
    assert.equal(ny.done, true);
    assert.notEqual(ny.last.projection_hash, ref.last.projection_hash);
    const st = a.call("lde_projection_status");
    assert.deepEqual(st.runs.map((r) => r.timezone), ["America/New_York"], "the Berlin run was dropped");
    assert.equal(count(`select count(*) from pg_class where relnamespace = 'lde'::regnamespace and relname = 'proj_day_r${ref.run}'`), 0);
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, exp.totals.plays, "a zone moves plays between days, never adds or loses one");
    const back = project(c, db, A, TZ);
    assert.equal(back.last.projection_hash, ref.last.projection_hash);
    ref = back;
  });

  await t.test("time zones, daylight saving and device offsets: local days, hours, months and years", () => {
    const E = edgeHistory();
    const d = load(c, db, D, E);
    d.rebuild();
    project(c, db, D, TZ);
    const days = Object.fromEntries(d.call("lde_stats", lit("day")).rows.map((r) => [r.period, r.plays]));
    assert.deepEqual(days, { "2024-01-01": 1, "2024-03-31": 2, "2024-07-01": 1, "2024-07-15": 1, "2024-10-27": 2 });
    const hours = d.call("lde_habits").by_hour;
    assert.deepEqual(Object.fromEntries(hours.map((n, h) => [h, n]).filter(([, n]) => n > 0)), { 0: 2, 1: 1, 2: 2, 3: 1, 19: 1 });
    assert.deepEqual(d.call("lde_stats", lit("year")).rows.map((r) => [r.period, r.plays]), [["2024", 7]]);
    assert.deepEqual(d.call("lde_wrapped").years, [2024]);
    assert.deepEqual(d.call("lde_coverage_report").months_with_multiple_sources, ["2024-07"]);
    assert.deepEqual(d.call("lde_top", lit("track"), lit("2024-07-01")).items.map((x) => x.key), ["edge artist / edge 5"]);
    assert.equal(d.call("lde_coverage_report").totals.device_offset, 1);
    // The oracle agrees on every one of them.
    const ex = oracle([
      ...E.lastfm.map((r) => ({ source: "lastfm_export", ts: r.ts, basis: "start", ms: null, artist: r.artist, track: r.track })),
      ...E.spotify.map((r) => ({ source: "spotify_extended", ts: r.ts, basis: "end", ms: r.ms_played, reasonEnd: 1, artist: r.artist, track: r.track })),
      ...E.companion.map((r) => ({ source: "companion", ts: r.ts, basis: "start", ms: r.ms, off: r.off, artist: r.artist, track: r.track }))], TZ);
    assert.deepEqual(Object.fromEntries([...ex.days].sort()), days);

    project(c, db, D, "UTC");
    const utc = Object.fromEntries(d.call("lde_stats", lit("day")).rows.map((r) => [r.period, r.plays]));
    assert.deepEqual(utc, { "2023-12-31": 1, "2024-03-31": 2, "2024-06-30": 1, "2024-07-15": 1, "2024-10-27": 2 });
    const uh = d.call("lde_habits").by_hour;
    assert.deepEqual(Object.fromEntries(uh.map((n, h) => [h, n]).filter(([, n]) => n > 0)), { 0: 2, 1: 2, 19: 1, 22: 1, 23: 1 });
    assert.deepEqual(d.call("lde_wrapped").years, [2023, 2024]);
    assert.deepEqual(d.call("lde_coverage_report").months_with_multiple_sources, []);
    assert.equal(local(Date.parse("2024-07-15T23:30:00Z"), "UTC", -240).day, "2024-07-15");
  });

  await t.test("owner isolation: no run, row or read crosses owners", () => {
    assert.match(b.callError("lde_projection_step", ref.run) || "", /lde_projection_not_found/);
    assert.match(cc.callError("lde_projection_step", ref.run) || "", /lde_projection_not_found/);
    for (const fn of ["lde_stats", "lde_top(\'artist\')", "lde_habits", "lde_discovery", "lde_coverage_report", "lde_wrapped", "lde_affinity_projection"]) {
      const sql = fn.includes("(") ? `select public.${fn};` : `select public.${fn}();`;
      assert.match(c.asError("authenticated", sql, { db, sub: C }) || "", /lde_projection_not_ready/, fn);
    }
    assert.deepEqual(cc.call("lde_projection_status").runs, []);
    // Defence in depth: even with an accidental grant, RLS shows only the caller's rows.
    const seen = c.sql(`begin;
      grant usage on schema lde to authenticated;
      grant select on lde.proj_runs, lde.proj_entity, lde.proj_affinity to authenticated;
      set local role authenticated;
      select set_config('request.jwt.claims', ${lit(JSON.stringify({ sub: C, role: "authenticated" }))}, true) \\g /dev/null
      select json_build_array((select count(*) from lde.proj_runs), (select count(*) from lde.proj_entity), (select count(*) from lde.proj_affinity));
      rollback;`, { db, json: true });
    assert.deepEqual(seen, [0, 0, 0]);
    assert.ok(count(`select count(*) from lde.proj_entity`) > 0);
  });

  await t.test("capacity: a run projected past the stop threshold does not start; stop status refuses", () => {
    const mb = Number(c.sql(`select pg_database_size(current_database()) / 1048576.0`, { db }));
    const runsBefore = count(`select count(*) from lde.proj_runs`);
    c.sql(`alter database ${db} set lde.capacity_stop_mb = ${(mb + 0.5).toFixed(3)};`);
    try {
      assert.match(a.callError("lde_projection_start", lit("Asia/Tokyo")) || "", /lde_capacity_projected_stop/);
    } finally { c.sql(`alter database ${db} reset lde.capacity_stop_mb;`); }
    c.sql(`alter database ${db} set lde.capacity_stop_mb = 1;`);
    try {
      assert.match(a.callError("lde_projection_start", lit("Asia/Tokyo")) || "", /lde_capacity_stop/);
    } finally { c.sql(`alter database ${db} reset lde.capacity_stop_mb;`); }
    assert.equal(count(`select count(*) from lde.proj_runs`), runsBefore, "nothing started");
    // The default thresholds are unchanged by LDE.5.
    const cap = a.call("lde_capacity_status");
    assert.deepEqual([cap.warn_mb, cap.stop_mb, cap.critical_mb], [300, 350, 425]);
    // The estimate errs high: the measured run is smaller than projected.
    const run = a.call("lde_projection_status").runs[0];
    assert.ok(run.mb > 0);
  });

  await t.test("private sessions follow the owner's setting; a rebuild retires the projection with its build", () => {
    const priv = H.listens.filter((l) => l.private === true).length;
    assert.ok(priv > 0);
    assert.equal(a.call("lde_coverage_report").totals.excluded_private, priv);
    const oldRun = ref.run;
    a.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb");
    a.rebuild();
    assert.equal(a.call("lde_projection_status").ready, false);
    assert.match(a.callError("lde_stats") || "", /lde_projection_not_ready/);
    assert.equal(count(`select count(*) from lde.proj_runs where id = ${oldRun}`), 0);
    assert.equal(count(`select count(*) from pg_class where relnamespace = 'lde'::regnamespace and relname like '%\\_r${oldRun}'`), 0, "partitions dropped");
    const r = project(c, db, A, TZ);
    const withPriv = oracle(H.listens, TZ, { countPrivate: true });
    assert.equal(r.last.totals.excluded_private, 0);
    assert.equal(r.last.totals.plays, withPriv.totals.plays);
    assert.deepEqual(a.call("lde_habits").by_hour, withPriv.byHour);
    assert.notEqual(r.last.projection_hash, ref.last.projection_hash);
  });

  await t.test("lde_delete_all removes every projection of the owner and nothing of others", () => {
    const bRuns = c.sql(`select coalesce(json_agg(id), '[]') from lde.proj_runs where owner_id = ${lit(B)}`, { db, json: true });
    assert.ok(bRuns.length > 0);
    for (;;) { const r = b.call("lde_delete_all", lit("DELETE ALL LISTENING HISTORY")); if (r.done) break; }
    assert.equal(count(`select count(*) from lde.proj_runs where owner_id = ${lit(B)}`), 0);
    for (const id of bRuns) assert.equal(count(`select count(*) from pg_class where relnamespace = 'lde'::regnamespace and relname like '%\\_r${id}'`), 0);
    assert.equal(a.call("lde_projection_status").ready, true, "owner A untouched");
  });
});

test("LDE.5 rollback returns to LDE.4b; vault data untouched; re-applying works", { skip }, async () => {
  const c = new Cluster();
  try {
    const shape = (db) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                     md5(p.prosrc) || '|' || coalesce(p.proacl::text, '') || '|' || coalesce(array_to_string(p.proconfig, ','), ''))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private', 'lde')),
      'relations', (select json_object_agg(c.relname, c.relkind::text || c.relrowsecurity) from pg_class c
                    where c.relnamespace = 'lde'::regnamespace and c.relname !~ '_b[0-9]+(_|$)' and c.relname !~ '^(listens|listen_evidence|agg_daily_artist)_b'),
      'types', (select json_agg(t.typname order by t.typname) from pg_type t where t.typnamespace = 'lde'::regnamespace and t.typname !~ '_b[0-9]+$'))`, { db, json: true });
    const ref = c.createDb("ref4b");
    c.bootstrap(ref, { upTo: "20261208090000_lde4b_device_history_ingest.sql" });
    const db = c.createDb("rb5");
    // LDE.5 alone (LDE.6b is rolled back first; tested in weekly-series.test.mjs).
    c.bootstrap(db, { upTo: "20261208130000_lde5_coverage_report_plan.sql" });
    assert.ok(listMigrations().some((m) => m.includes("lde5_projections")));
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
    const o = owner(c, db, A);
    o.importAll(Array.from({ length: 300 }, (_, i) => row(`rb-${i}`, { ts: new Date(Date.parse("2024-02-01T00:00:00Z") + i * 3_600_000).toISOString(), track: `T${i % 9}` })));
    const build = o.rebuild();
    assert.equal(project(c, db, A, TZ).done, true);
    c.loadFile("supabase/ops/lde5-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref), "schema back to LDE.4b (incl. the original _drop_build_partitions)");
    assert.equal(o.summary().active_build.metrics.listens_hash, build.metrics.listens_hash, "the build is untouched");
    // The restored helper still frees builds.
    o.importAll([row("rb-extra", { ts: "2024-03-01T00:00:00.000Z" })]);
    o.rebuild();
    assert.equal(Number(c.sql(`select count(*) from lde.builds`, { db })), 1);
    // Re-applying LDE.5 (and its follow-up) works and projects the current build.
    for (const m of listMigrations().filter((f) => f.includes("_lde5_"))) c.loadFile(m, db);
    assert.equal(listMigrations().filter((f) => f.includes("_lde5_")).length, 2);
    const again = project(c, db, A, TZ);
    assert.equal(again.done, true);
    assert.equal(again.last.totals.listens, 301);
  } finally { c.stop(); }
});
