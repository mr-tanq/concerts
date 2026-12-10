#!/usr/bin/env node
// LDE.6d benchmark: automatic processing at a realistic historical volume.
// It runs on the SYNTHETIC 305,600-observation history of the LDE.5 scale
// test and never reads real data. It is LOCAL ONLY: not run in CI, and its
// output (timings and sizes only) goes to stdout.
//
// What it measures:
//   1. FULL: the staged pipeline from nothing, one unit per call, with the
//      time of every unit (the owner lock is held for one unit, so the
//      longest unit bounds how long a Companion upload can wait).
//   2. UPDATE: a typical Companion upload (60 plays in the newest month)
//      processed by lde.auto_tick(20000), exactly as pg_cron would run it:
//      ticks, wall time per tick, peak database size, units by kind.
//   2b. The same, with every unit timed inside one long session (the
//      longest owner-lock hold under a real tick).
//   3. INCREMENTAL (estimate, not implemented): what an incremental build
//      and projection would cost for the same upload:
//        - build: recompute the affected window + COPY every unaffected
//          window's rows into the new build (blue/green needs a full new
//          build: the serving one cannot be modified in place), measured
//          with INSERT ... SELECT of the active build's partitions;
//        - projection: only the steps whose inputs changed (the affected
//          month and its neighbours, that year, the all-time / cleanup /
//          verify / finalize steps), summed from the UPDATE run's timings.
//
// Usage (PostgreSQL server binaries, non-root):
//   LDE_PG_TMP=/tmp/x node scripts/lde/bench/auto-rebuild-benchmark.mjs

import { Cluster, lit } from "../db/pg-harness.mjs";
import { stats } from "../db/projection-helpers.mjs";
import { O, TZ, generate } from "../db/scale-history.mjs";

const c = new Cluster();
const db = c.createDb("autobench");
const o = lit(O);
const sql = (s) => c.sql(s, { db });
const json = (s) => c.sql(s, { db, json: true });
const mb = (b) => Math.round(Number(b) / 1048576);
const sum = (xs) => Math.round(xs.reduce((a, b) => a + b, 0));

try {
  c.bootstrap(db);
  sql(`insert into auth.users(id) values (${o});`);
  generate(c, db);
  const observations = Number(sql(`select count(*) from lde.observations where owner_id = ${o}`));
  // Bench-only helper in this throwaway database: one unit, timed inside the server.
  sql(`create function public.bench_unit(o uuid) returns jsonb language plpgsql as $$
    declare t0 timestamptz := clock_timestamp(); s lde.auto_state; lbl text; r jsonb;
    begin
      select * into s from lde.auto_state where owner_id = o;
      lbl := coalesce(s.phase, 'idle') || ':' || coalesce(
        (select pr.plan[pr.steps_done + 1] from lde.proj_runs pr where pr.id = s.run_id and s.phase = 'projecting'),
        (select 'w' || b.windows_done from lde.builds b where b.id = s.build_id and s.phase = 'building'), '');
      r := lde._auto_work(o);
      return r || jsonb_build_object('label', lbl, 'ms', extract(epoch from clock_timestamp() - t0) * 1000);
    end $$;`);
  sql(`select lde._auto_configure(${o}, true, ${lit(TZ)}, 0, 0, 0, 'ENABLE AUTOMATIC PROCESSING');`);

  // ---- 1. FULL, one unit per call ------------------------------------
  const baseBytes = Number(sql(`select pg_database_size(current_database())`));
  const units = [];
  for (let i = 0; i < 2000; i++) {
    const u = json(`select public.bench_unit(${o})`);
    if (!u.did) break;
    units.push(u);
    if (u.action === "failure") throw new Error(`failure ${u.code}`);
  }
  const kind = (u) => u.label.startsWith("building:w") ? "build window"
    : u.label.startsWith("projecting:") && u.label.length > 11 ? `projection ${u.label.slice(11, 12)}`
    : u.label.split(":")[0];
  const byKind = {};
  for (const u of units) (byKind[kind(u)] ||= []).push(u.ms);
  const full = {
    observations, units: units.length, total_ms: sum(units.map((u) => u.ms)),
    max_unit_ms: Math.round(Math.max(...units.map((u) => u.ms))),
    kinds: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, { ...stats(v), total: sum(v) }])),
    db_mb: { before: mb(baseBytes), after: mb(sql(`select pg_database_size(current_database())`)) },
    listens: Number(sql(`select count(*) from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id where s.owner_id = ${o}`)),
  };

  // ---- 2. UPDATE: a Companion upload, ticks as pg_cron runs them -------
  const newestMonth = sql(`select to_char(date_trunc('month', max(start_est)), 'YYYY-MM-DD') from lde.observations where owner_id = ${o}`);
  sql(`
insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
                                rows_received, rows_inserted, status, committed_at)
values (${o}, 'companion', 'bench', sha256('bench-upload'::bytea), '{}', '{}', 60, 1, 60, 60, 'committed', now());
insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played)
select ${o}, (select max(id) from lde.import_batches where owner_id = ${o}), 'companion', decode(md5('bench-up:' || g), 'hex'),
       (select id from lde.source_tracks where owner_id = ${o} and source_kind = 'companion' and recording_id is not null order by id offset (g % 50) limit 1),
       'music', ts, 'start', ts, 190000
from generate_series(1, 60) g, lateral (select timestamptz ${lit(newestMonth)} + interval '9 days' + g * interval '4 minutes' as ts) t;`);
  const ticks = [];
  let peak = Number(sql(`select pg_database_size(current_database())`));
  const logStart = Number(sql(`select coalesce(max(id), 0) from lde.auto_log`));
  for (let i = 0; i < 100; i++) {
    const t0 = process.hrtime.bigint();
    sql(`call lde.auto_tick(20000);`);
    ticks.push(Number(process.hrtime.bigint() - t0) / 1e6);
    peak = Math.max(peak, Number(sql(`select pg_database_size(current_database())`)));
    const s = json(`select row_to_json(s) from lde.auto_state s where owner_id = ${o}`);
    if (s.phase === "idle" && !sql(`select lde._auto_due(${o})`)) break;
  }
  const actions = json(`select json_agg(action order by id) from lde.auto_log where id > ${logStart}`);
  const update = {
    ticks: ticks.length, tick_ms: ticks.map(Math.round), wall_ms: sum(ticks),
    latency_at_5_min_schedule: `${ticks.length - 1} x 5 min after the first tick`,
    peak_db_mb: mb(peak), after_db_mb: mb(sql(`select pg_database_size(current_database())`)), actions,
  };

  // ---- 2b. UPDATE again, every unit timed inside ONE long session (as a
  // cron tick runs them: cached plans, one connection). The longest unit is
  // how long the owner lock can be held while a Companion upload waits.
  sql(`create table public.bench_units (n int, label text, ms float8);
  create procedure public.bench_session(o uuid) language plpgsql as $$
  declare t0 timestamptz; s lde.auto_state; lbl text; r jsonb; n int := 0;
  begin
    loop
      select * into s from lde.auto_state where owner_id = o;
      lbl := coalesce(s.phase, 'idle');
      t0 := clock_timestamp();
      r := lde._auto_work(o);
      insert into public.bench_units values (n, lbl, extract(epoch from clock_timestamp() - t0) * 1000);
      commit;
      n := n + 1;
      exit when not coalesce((r ->> 'did')::boolean, false) or n >= 5000;
    end loop;
  end $$;`);
  sql(`insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
                                rows_received, rows_inserted, status, committed_at)
       values (${o}, 'companion', 'bench', sha256('bench-upload-2'::bytea), '{}', '{}', 0, 1, 0, 0, 'committed', now());`);
  sql(`call public.bench_session(${o});`);
  const session = json(`select json_object_agg(label, json_build_object('n', n, 'max_ms', round(mx), 'total_ms', round(tot))) from
    (select label, count(*) as n, max(ms) as mx, sum(ms) as tot from public.bench_units group by label) x`);

  // ---- 3. INCREMENTAL estimate -----------------------------------------
  const ab = Number(sql(`select active_build_id from lde.owner_state where owner_id = ${o}`));
  const copy = (table) => {
    const t0 = process.hrtime.bigint();
    sql(`create table public.bench_copy as select * from lde.${table} where build_id = ${ab}; drop table public.bench_copy;`);
    return Math.round(Number(process.hrtime.bigint() - t0) / 1e6);
  };
  const copyMs = { listens: copy("listens"), listen_evidence: copy("listen_evidence"), agg_daily_artist: copy("agg_daily_artist") };
  const affectedYear = newestMonth.slice(0, 4);
  const m = new Date(`${newestMonth}T00:00:00Z`);
  const months = [-1, 0, 1].map((d) => new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + d, 1)).toISOString().slice(0, 10));
  const affected = (label) => {
    const step = label.slice("projecting:".length);
    return months.includes(step.slice(2)) || step === `y:${affectedYear}` || step === `w:${affectedYear}` || step === `k:${affectedYear}`
      || /^(a:\d|c|v|f)$/.test(step);
  };
  const buildWindowMs = byKind["build window"];
  const projUnits = units.filter((u) => u.label.startsWith("projecting:") && u.label.length > 11);
  const incremental = {
    build_ms: { affected_window: Math.round(Math.max(...buildWindowMs)), copy_unaffected_rows: sum(Object.values(copyMs)), copy_detail: copyMs },
    full_build_ms: sum(buildWindowMs),
    projection_ms: { affected_steps_only: sum(projUnits.filter((u) => affected(u.label)).map((u) => u.ms)),
                     affected_steps: projUnits.filter((u) => affected(u.label)).length, full: sum(projUnits.map((u) => u.ms)), full_steps: projUnits.length },
  };

  console.log(JSON.stringify({ full, update, session, incremental }, null, 2));
} finally {
  c.stop();
}
