// LDE.5 at scale: a realistic SYNTHETIC history of more than 300,000
// observations (Spotify 2015-2024 with skips, partial plays, private
// sessions, podcasts and near-duplicates; Last.fm 2019-2026 overlapping it;
// Companion 2024-2026 with device offsets), built and projected through the
// real RPCs, every call under PostgREST's 8 s statement timeout, then
// checked against a whole-table SQL oracle that does not use any
// projection function, for invariants, durations, sources, storage and
// determinism.
//
// The history is generated with set-based SQL (deterministic md5-based
// pseudo-random numbers) instead of the import RPCs, to keep CI time
// reasonable; the import path itself is covered by vault.test.mjs and the
// storage benchmark.

import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { project, timedCall, stats, planCost } from "./projection-helpers.mjs";
import { O, TZ, N, generate, oracleSql } from "./scale-history.mjs";
import { bindVaultSnapshot, newReviewLedger, replayVaultReview } from "../reconciliation/vault-review.mjs";
import { performance } from "node:perf_hooks";

const skip = skipUnlessPostgres();

test("LDE.5 projections at scale (300,000+ observations)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("scale");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(O)});`, { db });
  const call = (fn, ...args) => timedCall(c, db, O, fn, ...args);
  let t0 = Date.now();
  generate(c, db);
  const obs = Number(c.sql(`select count(*) from lde.observations where owner_id = ${lit(O)}`, { db }));
  t.diagnostic(`generated ${obs} observations in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  await t.test("the synthetic history exceeds 300,000 observations from three sources", () => {
    assert.ok(obs > 300_000, String(obs));
    assert.equal(obs, N.spotify + N.duplicates + N.lastfm + N.companion);
  });

  let build, run;
  const timing = {};
  await t.test("build through the RPCs, every call under the 8 s statement timeout", () => {
    t0 = Date.now();
    const times = [];
    const [s, ms0] = call("lde_build_start"); times.push(ms0);
    for (;;) { const [r, ms] = call("lde_build_step", s.build_id); times.push(ms); if (r.done) break; }
    const [act, ms1] = call("lde_build_activate", s.build_id); times.push(ms1);
    build = act;
    timing.build = { wallSeconds: (Date.now() - t0) / 1000, calls: stats(times) };
    t.diagnostic(`build: ${JSON.stringify(timing.build)}`);
    assert.ok(build.activated);
  });

  await t.test("LDE.3c B2d: review ledger rehearsal at the existing 305,600-observation scale", () => {
    const dbBytes=()=>Number(c.sql("select pg_database_size(current_database())",{db}));
    const buildState=()=>c.sql(`select jsonb_build_array(b.id,b.input_fingerprint,b.metrics->>'listens_hash',s.needs_rebuild)
      from lde.owner_state s join lde.builds b on b.id=s.active_build_id where s.owner_id=${lit(O)}`,{db,json:true});
    const before=buildState(), beforeBytes=dbBytes();
    c.loadFile("scripts/lde/reconciliation/review-ledger-prototype.sql",db);
    try {
      const storage=dbBytes()-beforeBytes;
      const snapshotExpr=`lde._matcher_review_snapshot(${lit(O)}::uuid)`;
      // These are privileged local operations, not the 8-second browser RPCs.
      // Bound the test calls, and record actual elapsed time instead of
      // claiming production latency from a CI runner.
      const query=(sql,json=false)=>c.sql("set statement_timeout='60s'; "+sql,{db,json});
      let start=performance.now();
      const snap=query(`select ${snapshotExpr};`,true);
      const snapshotMs=Math.round(performance.now()-start);
      const expected=Number(c.sql(`select count(*) from lde.observations where owner_id=${lit(O)} and content='music'`,{db}));
      assert.equal(snap.rows.length,expected);
      assert.ok(expected>290000);
      start=performance.now();
      const bound=bindVaultSnapshot(snap,O);
      const clientHashMs=Math.round(performance.now()-start);
      start=performance.now();
      const serverHash=query(`select lde._matcher_review_hash(${snapshotExpr});`);
      const serverHashMs=Math.round(performance.now()-start);
      assert.equal(serverHash,bound.fingerprint);
      start=performance.now();
      const preview=replayVaultReview(snap,O,newReviewLedger(snap,O));
      const previewMs=Math.round(performance.now()-start);
      assert.equal(preview.observationCount,expected);
      assert.equal(preview.groupCount,expected);
      assert.equal(preview.reviewedPairCount,0);
      assert.equal(c.sql("select count(*) from lde.matcher_review_events",{db}),"0");
      assert.deepEqual(buildState(),before);
      t.diagnostic(JSON.stringify({musicObservations:expected,candidates:preview.candidates.length,
        proposed:preview.candidates.filter(x=>x.category==="proposed_pair").length,
        snapshotMs,clientHashMs,serverHashMs,previewMs,emptyLedgerStorageBytes:storage}));
    } finally {
      c.loadFile("scripts/lde/reconciliation/review-ledger-prototype-rollback.sql",db);
    }
    assert.equal(c.sql("select to_regclass('lde.matcher_review_events') is null",{db}),"t");
    assert.deepEqual(buildState(),before);
  });

  await t.test("projection through the RPCs, every step under the 8 s statement timeout", () => {
    t0 = Date.now();
    run = project(c, db, O, TZ);
    timing.projection = { wallSeconds: (Date.now() - t0) / 1000, steps: run.steps, calls: stats(run.times) };
    t.diagnostic(`projection: ${JSON.stringify(timing.projection)}`);
    assert.equal(run.done, true, JSON.stringify(run.last));
    assert.ok(timing.projection.calls.max < 8000);
  });

  await t.test("invariants: every listen of the build exactly once, by qualification class and exclusion", () => {
    const tot = run.last.totals;
    assert.equal(tot.listens, build.metrics.listens, "projected listens = build listens (canonical build, not observations)");
    assert.ok(tot.listens < obs, "podcasts are observations, not listens");
    assert.equal(tot.listens, tot.plays + tot.indeterminate + tot.not_qualified + tot.excluded_private + tot.excluded_duplicate);
    assert.equal(tot.plays, tot.qualified + tot.source_asserted);
    assert.equal(tot.excluded_duplicate, build.metrics.duplicate_confirmed);
    const flags = c.sql(`select json_build_array(count(*) filter (where l.flags & 34 = 32), count(*) filter (where l.flags & 2 = 2))
      from lde.listens l where l.build_id = ${build.build_id}`, { db, json: true });
    assert.deepEqual([tot.excluded_private, tot.excluded_duplicate], flags, "a confirmed duplicate of a private play counts once, as a duplicate");
    assert.equal(tot.source_asserted, build.metrics.source_asserted);
    assert.ok(tot.excluded_duplicate >= 90 && tot.duplicate_suspect >= 400, JSON.stringify(tot));
    assert.equal(tot.device_offset, N.companion);
    t.diagnostic(`totals: ${JSON.stringify(tot)}`);
  });

  await t.test("oracle: every local month (counts, classes, exclusions, measured time, source overlap)", () => {
    const [st, ms] = call("lde_stats", lit("month"));
    timing.statsMonth = Math.round(ms);
    const ref = oracleSql(c, db, "months");
    assert.equal(st.rows.length, Object.keys(ref).length);
    for (const r of st.rows)
      assert.deepEqual([r.plays, r.qualified, r.source_asserted, r.indeterminate, r.not_qualified, r.excluded.private_session,
        r.excluded.duplicate_confirmed, r.listening_ms_measured, r.listens_measured, r.possible_double_count], ref[r.period], r.period);
    const flagged = st.rows.filter((r) => r.possible_double_count).map((r) => r.period);
    assert.ok(flagged.includes("2019-06") && flagged.includes("2025-06") && !flagged.includes("2017-06"), "Spotify alone (2015-2018) is never flagged");
    assert.deepEqual(call("lde_coverage_report")[0].months_with_multiple_sources, Object.keys(ref).filter((m) => ref[m][9]).sort());
  });

  await t.test("oracle: rankings for all time, a year and a month", () => {
    for (const [kind, period] of [["artist", "all"], ["track", "all"], ["artist", "2021"], ["track", "2023"], ["artist", "2025-07"], ["track", "2016-02"]]) {
      const [top, ms] = call("lde_top", lit(kind), lit(period), 25);
      timing[`top_${kind}_${period}`] = Math.round(ms);
      assert.deepEqual(top.items.map((x) => [x.key, x.plays, x.listening_ms_measured]), oracleSql(c, db, [kind, period]), `${kind} ${period}`);
    }
  });

  await t.test("oracle: coverage report per source (days, months, gaps, classes, exclusions, durations, raw observations)", () => {
    const [cov, ms] = call("lde_coverage_report");
    timing.coverageFirst = Math.round(ms);
    const ref = oracleSql(c, db, "sources");
    assert.deepEqual(Object.keys(cov.sources).sort(), Object.keys(ref).sort());
    for (const [src, r] of Object.entries(ref)) {
      const got = cov.sources[src];
      for (const k of Object.keys(r)) assert.deepEqual(got[k], r[k], `${src}.${k}`);
      assert.equal(got.listens_measured + got.listens_unmeasured, got.plays + got.indeterminate + got.not_qualified, `${src} measured + unmeasured = counted classes`);
    }
    assert.ok(ref.spotify_extended.observations.podcast > 0, "podcasts are observations, not listens");
    assert.deepEqual(cov.totals, run.last.totals);
    // A run completed before the LDE.5 follow-up has no recorded observation
    // counts: the report counts them itself and says the same.
    const saved = c.sql(`select metrics -> 'observations' from lde.proj_runs where id = ${run.run}`, { db });
    assert.ok(saved && saved !== "null", "the finalize step recorded the raw observation counts");
    c.sql(`update lde.proj_runs set metrics = metrics - 'observations' where id = ${run.run}`, { db });
    try {
      const [old] = call("lde_coverage_report");
      assert.deepEqual(old, cov);
    } finally { c.sql(`update lde.proj_runs set metrics = metrics || jsonb_build_object('observations', ${lit(saved)}::jsonb) where id = ${run.run}`, { db }); }
  });

  await t.test("durations are measured only; Last.fm adds plays, never time", () => {
    const [cov, ms] = call("lde_coverage_report");
    timing.coverage = Math.round(ms);
    const lf = cov.sources.lastfm_export;
    assert.deepEqual([lf.listening_ms_measured, lf.listens_measured, lf.qualified], [0, 0, 0]);
    assert.equal(lf.source_asserted, lf.plays);
    assert.equal(cov.sources.spotify_extended.share_measured, 1);
    const sum = c.sql(`select coalesce(sum(l.ms_played), 0) from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id
      where s.owner_id = ${lit(O)} and l.flags & 34 = 0`, { db });
    assert.equal(String(cov.totals.listening_ms_measured), sum);
  });

  await t.test("every read answers within the statement timeout", () => {
    const reads = [["lde_stats", [lit("day")]], ["lde_stats", [lit("week")]], ["lde_top", [lit("track"), lit("all"), 100]],
      ["lde_top", [lit("album"), lit("all"), 100]], ["lde_top", [lit("track"), lit("2024-06-15"), 50]], ["lde_habits", []], ["lde_habits", [2020]],
      ["lde_discovery", []], ["lde_discovery", [2022]], ["lde_wrapped", [2023]], ["lde_affinity_projection", [200]], ["lde_projection_status", []]];
    for (const [fn, args] of reads) {
      const [r, ms] = call(fn, ...args);
      timing[`${fn}(${args.join(",")})`] = Math.round(ms);
      assert.ok(r && r.meta !== undefined || fn === "lde_projection_status", fn);
    }
    const [day] = call("lde_stats", lit("day"));
    assert.ok(day.rows.length > 4000);
    const [w] = call("lde_wrapped", 2023);
    assert.equal(w.wrapped.plays, call("lde_stats", lit("year"), lit("2023-01-01"), lit("2023-12-31"))[0].rows[0].plays);
    assert.equal(w.wrapped.top_artists.length, 10);
    const [disc] = call("lde_discovery");
    assert.deepEqual([disc.years[0].year, disc.years[0].first_year_of_data, disc.years[1].first_year_of_data], [2015, true, false]);
    t.diagnostic(`read timings (ms, incl. client start): ${JSON.stringify(timing)}`);
  });

  await t.test("LDE.6b weekly artist series at scale: bounded pages under the timeout, equal to a whole-table oracle", () => {
    const pages = [];
    const times = [];
    let cursor = 0;
    for (let i = 0; i < 100; i++) {
      const [p, ms] = call("lde_weekly_artist_series", cursor, 200);
      times.push(ms);
      pages.push(p);
      if (p.next_cursor === null) break;
      cursor = p.next_cursor;
    }
    const total = pages[0].entities;
    timing.weekly = { pages: pages.length, calls: stats(times), maxPairs: Math.max(...pages.map((p) => p.pairs)),
      maxBytes: Math.max(...pages.map((p) => JSON.stringify(p).length)) };
    t.diagnostic(`weekly series: ${JSON.stringify(timing.weekly)}`);
    assert.ok(pages.every((p) => p.available && p.returned >= 1 && p.returned <= 200 && (p.pairs <= p.max_pairs || p.returned === 1)));
    assert.ok(timing.weekly.calls.max < 8000);
    assert.equal(pages.reduce((n, p) => n + p.returned, 0), total);
    assert.deepEqual(pages.flatMap((p) => p.artists.map((x) => x.rank)), Array.from({ length: total }, (_, i) => i + 1));
    // Whole-table oracle (no projection function): counted plays per artist and legacy week.
    const got = {};
    for (const p of pages) {
      for (const a of p.artists) {
        for (const [wy, wk, plays] of a.weeks) {
          const base = Date.parse(`${p.week_years[String(wy)]}T00:00:00Z`);
          wk.forEach((i, j) => { got[`${a.key}|${new Date(base + i * 604_800_000).toISOString().slice(0, 10)}`] = plays[j]; });
        }
      }
    }
    const want = c.sql(`select json_object_agg(k, n) from (
      select a.norm_key || '|' || to_char(((x.t_sort at time zone 'UTC') - interval '12 hours')::date
               - extract(dow from (x.t_sort at time zone 'UTC') - interval '12 hours')::integer, 'YYYY-MM-DD') as k, count(*) as n
      from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id and s.owner_id = ${lit(O)}
      join lde.observations x on x.id = l.id join lde.recordings r on r.id = l.recording_id join lde.artists a on a.id = r.artist_id
      where l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0 group by 1) z`, { db, json: true });
    assert.equal(Object.keys(got).length, Object.keys(want).length);
    assert.deepEqual(got, want);
    assert.equal(Object.values(got).reduce((n, v) => n + v, 0), run.last.totals.plays, "every counted play in exactly one week");
    const bytes = Number(c.sql(`select pg_total_relation_size('lde.proj_week_r${run.run}')`, { db }));
    timing.weeklyStorage = { mb: +(bytes / 1048576).toFixed(2), bytesPerListen: +(bytes / run.last.totals.listens).toFixed(1), pairs: Object.keys(got).length };
    t.diagnostic(`weekly storage: ${JSON.stringify(timing.weeklyStorage)}`);
    assert.ok(timing.weeklyStorage.bytesPerListen <= 20, "compact rows: at most 20 bytes per listen");
  });

  await t.test("storage: per-run partitions, peak bytes per listen within the start estimate, capacity untouched", () => {
    const [st] = call("lde_projection_status");
    const r = st.runs[0];
    const bytes = r.mb * 1048576;
    const perListen = bytes / run.last.totals.listens;
    const estimate = Number(c.sql(`select lde._proj_bytes_per_listen()`, { db }));
    t.diagnostic(`projection run: ${r.mb} MB, ${perListen.toFixed(1)} bytes/listen (estimate ${estimate}); build ${(Number(c.sql(`select lde._build_bytes(${build.build_id})`, { db })) / 1048576).toFixed(1)} MB; database ${st.capacity.database_mb} MB`);
    assert.ok(perListen <= estimate, `${perListen} > ${estimate}`);
    const peak = Number(c.sql(`select (metrics ->> 'peak_bytes')::bigint from lde.proj_runs where id = ${run.run}`, { db }));
    t.diagnostic(`peak while running (working rows included): ${(peak / run.last.totals.listens).toFixed(1)} bytes/listen, ${(peak / 1048576).toFixed(1)} MB`);
    assert.ok(peak > bytes, "the peak includes the working rows");
    assert.ok(peak / run.last.totals.listens <= estimate, "the capacity estimate covers the peak, not only the result");
    assert.equal(st.capacity.status, "ok");
    assert.deepEqual([st.capacity.warn_mb, st.capacity.stop_mb], [300, 350]);
  });

  await t.test("planner cost: every projection step and read stays below jit_above_cost", () => {
    // A cost estimate above jit_above_cost makes a JIT-enabled server compile
    // the statement, which costs seconds on a cold runner (the post-merge
    // PostgreSQL 16 failure of lde_coverage_report). Bound the estimate, not
    // the timing: deterministic for a given history and statistics.
    const limit = Number(c.sql("select setting from pg_settings where name = 'jit_above_cost'", { db }));
    const [s] = call("lde_projection_start", lit("Asia/Tokyo"));
    const plan = c.sql(`select array_to_json(plan) from lde.proj_runs where id = ${s.run_id}`, { db, json: true });
    let worst = { cost: 0 };
    for (let i = 0; i < plan.length; i++) {
      const r = planCost(c, db, O, "lde_projection_step", s.run_id);
      if (r.cost > worst.cost) worst = { ...r, step: plan[i] };
    }
    assert.equal(c.sql(`select status from lde.proj_runs where id = ${s.run_id}`, { db }), "complete");
    t.diagnostic(`highest step cost ${Math.round(worst.cost)} (${worst.step}); jit_above_cost ${limit}`);
    assert.ok(worst.cost < limit / 2, JSON.stringify(worst));
    const reads = [["lde_stats", lit("day")], ["lde_stats", lit("week")], ["lde_stats", lit("month")], ["lde_stats", lit("all")],
      ["lde_top", lit("track"), lit("all"), 500], ["lde_top", lit("album"), lit("all"), 500, lit("ms")], ["lde_top", lit("artist"), lit("2021"), 500],
      ["lde_top", lit("track"), lit("2025-07"), 500], ["lde_top", lit("album"), lit("2024-06-15"), 500], ["lde_habits"], ["lde_habits", 2020],
      ["lde_discovery"], ["lde_discovery", 2022], ["lde_coverage_report"], ["lde_wrapped"], ["lde_wrapped", 2023],
      ["lde_affinity_projection", 500], ["lde_projection_status"], ["lde_weekly_artist_series", 0, 200], ["lde_weekly_artist_series", 1300, 500]];
    const costs = {};
    for (const [fn, ...args] of reads) {
      const r = planCost(c, db, O, fn, ...args);
      costs[`${fn}(${args.join(",")})`] = Math.round(r.cost);
      assert.ok(r.cost < limit / 2, `${fn}: ${JSON.stringify(r)}`);
    }
    t.diagnostic(`read costs: ${JSON.stringify(costs)}`);
  });

  await t.test("deterministic and resumable at scale: interrupted run in another zone, then the first zone again", () => {
    const part = project(c, db, O, "UTC", { stopAfter: 40 });
    assert.equal(part.done, false);
    const rest = project(c, db, O, "UTC");
    assert.equal(rest.start.resumed, true);
    assert.equal(rest.done, true);
    assert.equal(rest.last.totals.plays, run.last.totals.plays, "a zone moves plays between days, never adds or loses one");
    const again = project(c, db, O, TZ);
    assert.equal(again.last.projection_hash, run.last.projection_hash);
  });
});
