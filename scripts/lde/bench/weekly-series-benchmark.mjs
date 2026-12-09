#!/usr/bin/env node
// LDE.6b architecture benchmark: weekly per-artist series, STORED per
// projection run versus computed LIVE, on the SYNTHETIC 305,600-observation
// history of the LDE.5 scale test. Nothing here reads real data.
//
// Weeks are the legacy snapshot's (Last.fm chart weeks): from Sunday 12:00
// UTC to the next Sunday 12:00 UTC, keyed by the Sunday's date.
//
// Candidates:
//   L0  live from lde.agg_daily_artist (UTC days): cheapest, but a day cannot
//       be split at noon, so its weeks are NOT the legacy weeks (reported
//       for completeness, rejected on correctness);
//   L1  live from the build's listens, whole history in one call;
//   L2  live from the build's listens, one week-year per call (the paging
//       a client would need to stay under the statement timeout);
//   S   stored: one bounded projection step per week-year writes
//       (run, artist, week) rows; reads are pages of artists by all-time rank;
//   S2  stored, compact: one row per (run, artist, week-year) with the weeks
//       as sparse arrays (week index, plays, source mask); same steps, same
//       pages.
//
// Usage (PostgreSQL server binaries, non-root):
//   LDE_PG_TMP=/tmp/x node scripts/lde/bench/weekly-series-benchmark.mjs [--repeat 3]

import { Cluster, lit } from "../db/pg-harness.mjs";
import { project, timedCall, stats } from "../db/projection-helpers.mjs";
import { O, TZ, generate } from "../db/scale-history.mjs";

const repeat = Number(process.argv[process.argv.indexOf("--repeat") + 1]) || 3;
const c = new Cluster();
const db = c.createDb("weeklybench");
try {
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(O)});`, { db });
  generate(c, db);
  const call = (fn, ...a) => timedCall(c, db, O, fn, ...a);
  const [s] = call("lde_build_start");
  for (;;) { const [r] = call("lde_build_step", s.build_id); if (r.done) break; }
  call("lde_build_activate", s.build_id);
  const run = project(c, db, O, TZ);
  if (!run.done) throw new Error("projection failed");
  const bid = s.build_id;
  const obs = Number(c.sql(`select count(*) from lde.observations where owner_id = ${lit(O)}`, { db }));
  const listens = Number(c.sql(`select count(*) from lde.listens where build_id = ${bid}`, { db }));
  const time = (sql) => {
    const ms = [];
    let out;
    for (let i = 0; i < repeat; i++) { const t0 = process.hrtime.bigint(); out = c.sql(sql, { db }); ms.push(Number(process.hrtime.bigint() - t0) / 1e6); }
    return { ...stats(ms), out };
  };
  const WEEK = (t) => `((${t} at time zone 'UTC') - interval '12 hours')::date - extract(dow from (${t} at time zone 'UTC') - interval '12 hours')::integer`;
  const counted = `l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0`;

  // L0: daily UTC aggregate (wrong week boundary).
  const l0 = time(`select count(*) from (select a.artist_id, a.day_utc - extract(dow from a.day_utc)::integer as wk, sum(a.plays_counted)
    from lde.agg_daily_artist a where a.build_id = ${bid} and a.plays_counted > 0 group by 1, 2) z`);

  // L1: whole history live.
  const l1sql = `select count(*) from (select r.artist_id, ${WEEK("x.t_sort")} as wk, count(*)
    from lde.listens l join lde.observations x on x.id = l.id join lde.recordings r on r.id = l.recording_id
    where l.build_id = ${bid} and ${counted} group by 1, 2) z`;
  const l1 = time(l1sql);
  const pairs = Number(l1.out);

  // L2: one week-year live (the busiest year), through the time index.
  const years = c.sql(`select string_agg(y::text, ',' order by y) from (select distinct extract(year from ${WEEK("x.t_sort")})::int y
    from lde.observations x where x.owner_id = ${lit(O)}) z`, { db }).split(",").map(Number);
  const yr = (y) => `select count(*) from (select r.artist_id, ${WEEK("x.t_sort")} as wk, count(*)
    from lde.observations x join lde.listens l on l.build_id = ${bid} and l.id = x.id join lde.recordings r on r.id = l.recording_id
    where x.owner_id = ${lit(O)}
      and x.t_sort >= (date_trunc('day', make_date(${y}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours') at time zone 'UTC'
      and x.t_sort <  (date_trunc('day', make_date(${y + 1}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y + 1}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours') at time zone 'UTC'
      and ${counted} group by 1, 2) z`;
  const l2 = years.map((y) => ({ year: y, ...time(yr(y)) }));

  // S: stored table, filled one week-year per step, then paged reads.
  c.sql(`create table lde.bench_week (run_id bigint not null, artist_id bigint not null, week_start date not null, plays integer not null,
    source_mask smallint not null, primary key (run_id, artist_id, week_start)) partition by list (run_id);
    create table lde.bench_week_r1 partition of lde.bench_week for values in (1);`, { db });
  const fill = years.map((y) => {
    const t0 = process.hrtime.bigint();
    c.sql(`insert into lde.bench_week select 1, r.artist_id, ${WEEK("x.t_sort")}, count(*), bit_or(l.source_mask)
      from lde.observations x join lde.listens l on l.build_id = ${bid} and l.id = x.id join lde.recordings r on r.id = l.recording_id
      where x.owner_id = ${lit(O)}
        and x.t_sort >= (date_trunc('day', make_date(${y}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours') at time zone 'UTC'
        and x.t_sort <  (date_trunc('day', make_date(${y + 1}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y + 1}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours') at time zone 'UTC'
        and ${counted} group by 2, 3`, { db });
    return Number(process.hrtime.bigint() - t0) / 1e6;
  });
  c.sql(`analyze lde.bench_week_r1`, { db });
  const stored = { rows: Number(c.sql(`select count(*) from lde.bench_week`, { db })),
    bytes: Number(c.sql(`select pg_total_relation_size('lde.bench_week_r1')`, { db })) };
  const pageSql = (offset, size) => `select length(coalesce(jsonb_agg(z)::text, '')) from (
      select e.entity_id, (select jsonb_object_agg(to_char(w.week_start, 'YYYY-MM-DD'), w.plays order by w.week_start)
                           from lde.bench_week w where w.run_id = 1 and w.artist_id = e.entity_id) as weeks
      from lde.proj_entity e where e.run_id = ${run.run} and e.year = 0 and e.kind = 1 and e.qualified + e.source_asserted > 0
      order by e.qualified + e.source_asserted desc, e.entity_id offset ${offset} limit ${size}) z`;
  const artists = Number(c.sql(`select count(*) from lde.proj_entity e where e.run_id = ${run.run} and e.year = 0 and e.kind = 1 and e.qualified + e.source_asserted > 0`, { db }));
  const page0 = time(pageSql(0, 200));
  const pageLast = time(pageSql(Math.max(0, artists - 200), 200));
  // S2: compact rows per artist and week-year.
  c.sql(`create table lde.bench_week2 (run_id bigint not null, artist_id bigint not null, wyear smallint not null,
    wk smallint[] not null, plays integer[] not null, srcs smallint[] not null, total integer not null,
    primary key (run_id, artist_id, wyear)) partition by list (run_id);
    create table lde.bench_week2_r1 partition of lde.bench_week2 for values in (1);`, { db });
  const fill2 = years.map((y) => {
    const lo = `(date_trunc('day', make_date(${y}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours')`;
    const hi = `(date_trunc('day', make_date(${y + 1}, 1, 1)::timestamp) + ((7 - extract(dow from make_date(${y + 1}, 1, 1))::int) % 7) * interval '1 day' + interval '12 hours')`;
    const t0 = process.hrtime.bigint();
    c.sql(`insert into lde.bench_week2 select 1, z.artist_id, ${y}, array_agg(z.wi order by z.wi), array_agg(z.n order by z.wi), array_agg(z.m order by z.wi), sum(z.n)
      from (select r.artist_id, (floor(extract(epoch from (x.t_sort - (${lo} at time zone 'UTC'))) / 604800))::smallint as wi, count(*)::int as n, bit_or(l.source_mask)::smallint as m
        from lde.observations x join lde.listens l on l.build_id = ${bid} and l.id = x.id join lde.recordings r on r.id = l.recording_id
        where x.owner_id = ${lit(O)} and x.t_sort >= ${lo} at time zone 'UTC' and x.t_sort < ${hi} at time zone 'UTC' and ${counted}
        group by 1, 2) z group by z.artist_id`, { db });
    return Number(process.hrtime.bigint() - t0) / 1e6;
  });
  c.sql(`analyze lde.bench_week2_r1`, { db });
  const stored2 = { rows: Number(c.sql(`select count(*) from lde.bench_week2`, { db })), pairs: Number(c.sql(`select sum(cardinality(wk)) from lde.bench_week2`, { db })),
    bytes: Number(c.sql(`select pg_total_relation_size('lde.bench_week2_r1')`, { db })) };
  const page2Sql = (offset, size) => `select length(coalesce(jsonb_agg(z)::text, '')) from (
      select e.entity_id, (select jsonb_agg(jsonb_build_array(w.wyear, w.wk, w.plays, w.srcs) order by w.wyear)
                           from lde.bench_week2 w where w.run_id = 1 and w.artist_id = e.entity_id) as weeks
      from lde.proj_entity e where e.run_id = ${run.run} and e.year = 0 and e.kind = 1 and e.qualified + e.source_asserted > 0
      order by e.qualified + e.source_asserted desc, e.entity_id offset ${offset} limit ${size}) z`;
  const p2first = time(page2Sql(0, 200));
  const p2last = time(page2Sql(Math.max(0, artists - 200), 200));
  const projBytes = Number(c.sql(`select (metrics ->> 'bytes')::bigint from lde.proj_runs where id = ${run.run}`, { db }));

  console.log(JSON.stringify({
    observations: obs, listens, artists, artist_weeks: pairs, years: years.length,
    L0_daily_wrong_boundary_ms: { p50: l0.p50, max: l0.max, pairs: Number(l0.out) },
    L1_live_whole_history_ms: { p50: l1.p50, max: l1.max },
    L2_live_per_week_year_ms: { p50: stats(l2.map((x) => x.p50)).p50, max: Math.max(...l2.map((x) => x.max)), calls_per_load: years.length },
    S_stored: { fill_step_ms: stats(fill), rows: stored.rows, mb: +(stored.bytes / 1048576).toFixed(2), bytes_per_listen: +(stored.bytes / listens).toFixed(1),
      lde5_run_mb: +(projBytes / 1048576).toFixed(2),
      page_200_first_ms: { p50: page0.p50, max: page0.max, json_bytes: Number(page0.out) },
      page_200_last_ms: { p50: pageLast.p50, max: pageLast.max }, pages_per_load: Math.ceil(artists / 200) },
    S2_stored_compact: { fill_step_ms: stats(fill2), rows: stored2.rows, pairs: stored2.pairs, mb: +(stored2.bytes / 1048576).toFixed(2),
      bytes_per_listen: +(stored2.bytes / listens).toFixed(1),
      page_200_first_ms: { p50: p2first.p50, max: p2first.max, json_bytes: Number(p2first.out) },
      page_200_last_ms: { p50: p2last.p50, max: p2last.max } },
  }, null, 1));
} finally {
  c.stop();
}
