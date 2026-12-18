#!/usr/bin/env node
// Vault read paths: before/after benchmark of the owner reads the app makes
// when the Listening Vault opens (lde_projection_status, lde_stats, lde_top,
// lde_coverage_report and every page of lde_weekly_artist_series), on a
// SYNTHETIC history shaped like a long real one: about 341,000 listens over
// 2008-2026, about 14,000 artists, 54,000 recordings and 30,000 albums.
// Nothing here reads real data, and nothing connects to a remote database.
//
// Phases, in one throwaway cluster:
//   1. every committed migration; the history is built and projected by the
//      automatic engine (packed when --rows is not given);
//   2. "before": every read the app makes, timed N times; all responses kept;
//   3. an incremental update (60 Companion plays) is processed: unit times;
//   4. the read-path migration is applied (and nothing else);
//   5. "after": the same reads, timed; every response compared with phase 2
//      (byte-identical jsonb), plus the weekly series read with larger pages
//      and rebuilt artist by artist;
//   6. the same incremental update again: unit times, sizes and hashes.
//
// Usage (PostgreSQL server binaries, non-root):
//   LDE_PG_TMP=/tmp/x node scripts/lde/bench/vault-read-benchmark.mjs [--repeat 5] [--rows] [--json out.json]

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Cluster, lit } from "../db/pg-harness.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const repeat = Number(arg("--repeat", 5));
const rows = process.argv.includes("--rows");
const jsonOut = arg("--json", null);
const MIGRATION = "supabase/migrations/20261218090000_lde_vault_read_paths.sql";
const O = "00000000-0000-4000-8000-0000000005b1";
const o = lit(O);
const c = new Cluster();
const db = c.createDb("vaultbench");
const sql = (s) => c.sql(s, { db });
const report = { packed: !rows, repeat, server: null, volume: null, before: null, after: null, processing: {}, storage: {} };

function generate() {
  sql(`
insert into auth.users(id) values (${o});
insert into lde.owner_state(owner_id) values (${o});
insert into lde.reviewed_matcher_config(owner_id, enabled, deep_enabled) values (${o}, true, ${!rows});
select lde._auto_configure(${o}, true, 'Europe/Amsterdam', 0, 0, 0, 'ENABLE AUTOMATIC PROCESSING');
create function pg_temp.rnd(s text) returns float8 language sql immutable as
  $$ select ('x' || substr(md5(s), 1, 8))::bit(32)::bigint / 4294967296.0 $$;
insert into lde.artists(owner_id, display_name, norm_key)
  select ${o}, 'Bench Artist ' || i, 'bench artist ' || i from generate_series(1, 14000) i;
-- Popular artists have more recordings (Zipf-like); 54,000 recordings in all.
insert into lde.recordings(owner_id, artist_id, title, norm_key, work_key)
  select ${o}, a.id, 'Bench Recording ' || i, 'bench recording ' || i, 'bench recording ' || i
  from generate_series(1, 54000) i
  join lde.artists a on a.owner_id = ${o} and a.norm_key = 'bench artist ' || (1 + floor(14000 * power(pg_temp.rnd('ra' || i), 1.8))::int);
insert into lde.import_batches(owner_id, source_kind, parser_version, manifest_sha256, manifest, options,
  rows_expected, chunks_expected, rows_received, rows_inserted, status, committed_at, covered_from, covered_to)
values (${o}, 'lastfm_export', 'synthetic-bench', sha256('bench-lf'::bytea), '{}', '{}', 290000, 1, 290000, 290000, 'committed', now(),
        '2008-10-01T00:00:00Z', '2026-12-10T00:00:00Z'),
       (${o}, 'spotify_extended', 'synthetic-bench', sha256('bench-sp'::bytea), '{}', '{"declared_complete": true}', 21000, 1, 21000, 21000,
        'committed', now(), '2015-01-01T00:00:00Z', '2020-12-31T00:00:00Z'),
       (${o}, 'companion', 'synthetic-bench', sha256('bench-co'::bytea), '{}', '{}', 30000, 1, 30000, 30000, 'committed', now(), null, null);
insert into lde.coverage(owner_id, source_kind, batch_id, period, completeness, basis)
  select owner_id, source_kind, id, tstzrange(covered_from, covered_to, '[]'),
         case when source_kind = 'spotify_extended' then 'complete' else 'unknown' end,
         case when source_kind = 'spotify_extended' then 'declared_by_owner' else 'observed_range' end
  from lde.import_batches where owner_id = ${o} and covered_from is not null;
-- Albums: up to four per artist (about 30,000 in all); Last.fm leaves some out.
insert into lde.source_tracks(owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, provider_uri, recording_id)
  select ${o}, s.k, decode(md5(s.k::text || ':' || r.id), 'hex'), a.display_name, r.title,
         case when s.k = 'lastfm_export' and r.id % 11 = 0 then null else 'Bench Album ' || a.id || '-' || (r.id % 4) end,
         case when s.k = 'spotify_extended' then 'spotify:track:' || left(md5(r.id::text), 22) end, r.id
  from lde.recordings r join lde.artists a on a.id = r.artist_id,
       (values ('lastfm_export'::lde.source_kind), ('spotify_extended'), ('companion')) s(k)
  where r.owner_id = ${o};
create temp table pick as select st.source_kind k, st.recording_id rid, st.id st_id from lde.source_tracks st where st.owner_id = ${o};
create index on pick(k, rid);
-- Last.fm: 290,000 scrobbles, 2008-10 .. 2026-12 (start times, no duration).
insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played)
  select ${o}, b.id, 'lastfm_export', decode(md5('lf:' || g.i), 'hex'), p.st_id, 'music', g.t, 'start', g.t, null
  from (select i, 1 + floor(54000 * power(pg_temp.rnd('l' || i), 2.2))::int rid,
               timestamptz '2008-10-01 00:00:00+00' + floor(i * 6644.0 / 290000) * interval '1 day'
                 + (7 + floor(pg_temp.rnd('lh' || i) * 17)) * interval '1 hour' + floor(pg_temp.rnd('ls' || i) * 3600) * interval '1 second' t
        from generate_series(1, 290000) i) g
  join pick p on p.k = 'lastfm_export' and p.rid = g.rid
  cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'lastfm_export') b;
-- Spotify: 21,000 plays 2015-2020 with measured time, at minutes Last.fm never uses.
insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played,
                             reason_start, reason_end, skipped, shuffle, offline, private_session, platform_class)
  select ${o}, b.id, 'spotify_extended', decode(md5('sp:' || g.i), 'hex'), p.st_id, 'music', g.t + g.ms * interval '1 millisecond', 'end', g.t, g.ms,
         1, case when g.ms < 30000 then 2 else 1 end, g.ms < 30000, false, false, false, 1
  from (select i, 1 + floor(54000 * power(pg_temp.rnd('s' || i), 2.0))::int rid,
               timestamptz '2015-01-01 03:00:00+00' + floor(i * 2190.0 / 21000) * interval '1 day' + (i % 3) * interval '1 hour' + interval '17 seconds' t,
               (3000 + floor(pg_temp.rnd('sm' || i) * 330000))::int ms
        from generate_series(1, 21000) i) g
  join pick p on p.k = 'spotify_extended' and p.rid = g.rid
  cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'spotify_extended') b;
-- Companion: 30,000 plays 2024-06 .. 2026-12 with measured time and the device's UTC offset.
insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
  select ${o}, b.id, 'companion', decode(md5('co:' || g.i), 'hex'), p.st_id, 'music', g.t, 'start', g.t, g.ms, null
  from (select i, 1 + floor(54000 * power(pg_temp.rnd('c' || i), 2.4))::int rid,
               timestamptz '2024-06-01 05:00:00+00' + floor(i * 920.0 / 30000) * interval '1 day' + floor(pg_temp.rnd('cs' || i) * 50000) * interval '1 second' t,
               (20000 + floor(pg_temp.rnd('cm' || i) * 300000))::int ms
        from generate_series(1, 30000) i) g
  join pick p on p.k = 'companion' and p.rid = g.rid
  cross join (select id from lde.import_batches where owner_id = ${o} and source_kind = 'companion') b;
insert into lde.companion_observations(observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
  select x.id, ${o}, null, x.id, 1, x.start_est + x.ms_played * interval '1 millisecond', 60, 0, 0
  from lde.observations x where x.owner_id = ${o} and x.source_kind = 'companion';
update lde.owner_state set needs_rebuild = true where owner_id = ${o};
vacuum analyze;`);
}

// Process every due unit, one committed transaction each; per-unit times.
sql(`create table public.units(i serial, action text, tag text, ms numeric, bytes bigint);`);
function processAll(label) {
  sql(`create or replace procedure public.bench_run() language plpgsql as $$
    declare u jsonb; started timestamptz; tag text;
    begin
      for i in 1..5000 loop
        select coalesce(left(plan[steps_done + 1], 1), '?') into tag from lde.proj_runs where status = 'building';
        started := clock_timestamp();
        u := lde._auto_work(${o});
        exit when not (u ->> 'did')::boolean;
        insert into public.units(action, tag, ms, bytes)
          values (u ->> 'action', coalesce(tag, u ->> 'action'), extract(epoch from clock_timestamp() - started) * 1000, pg_database_size(current_database()));
        commit;
        exit when u ->> 'action' = 'failure';
      end loop;
    end $$;
    truncate public.units; call public.bench_run();`);
  const state = sql("select phase || '|' || coalesce(last_error, '') from lde.auto_state");
  assert.equal(state, "idle|", `${label}: automatic processing ended in ${state}`);
  const units = c.sql(`select coalesce(json_agg(z), '[]') from (select tag, count(*)::int n, round(sum(ms))::int total_ms, round(max(ms))::int max_ms
    from public.units group by tag order by tag) z`, { db, json: true });
  const total = units.reduce((s, u) => s + u.total_ms, 0);
  const peak = Number(sql("select coalesce(max(bytes), 0) from public.units"));
  const hash = sql("select metrics ->> 'projection_hash' from lde.proj_runs r join lde.owner_state s on s.active_build_id = r.build_id where r.status = 'complete' order by r.id desc limit 1");
  report.processing[label] = { total_ms: total, units, peak_bytes: peak, hash };
  console.log("processing", label, { total_ms: total, peak_mib: (peak / 1048576).toFixed(2), hash });
  return hash;
}

// One read as the owner, exactly as PostgREST runs it; [json, ms].
function call(fn, ...args) {
  const t0 = process.hrtime.bigint();
  const out = c.as("authenticated", `set local statement_timeout = '8s';\nselect public.${fn}(${args.join(", ")});`, { db, sub: O, json: true });
  return [out, Number(process.hrtime.bigint() - t0) / 1e6];
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)] * 10) / 10; };

// What the app reads when the Vault opens (js/listening-data/lde-provider.js).
function appReads(monthKey) {
  return [
    ["status", "lde_projection_status", []],
    ["stats all", "lde_stats", ["'all'"]],
    ["stats year", "lde_stats", ["'year'"]],
    ["top artist all 500", "lde_top", ["'artist'", "'all'", "500"]],
    ["top artist month 500", "lde_top", ["'artist'", lit(monthKey), "500"]],
    ["top track all 500", "lde_top", ["'track'", "'all'", "500"]],
    ["top album all 8", "lde_top", ["'album'", "'all'", "8"]],
    ["coverage", "lde_coverage_report", []],
    ["ms artist all 12", "lde_top", ["'artist'", "'all'", "12", "'ms'"]],
    ["ms artist month 8", "lde_top", ["'artist'", lit(monthKey), "8", "'ms'"]],
    ["ms track all 12", "lde_top", ["'track'", "'all'", "12", "'ms'"]],
    ["ms album all 8", "lde_top", ["'album'", "'all'", "8", "'ms'"]],
    // Other periods the app opens (Story, Year in Record): same ranking path.
    ["top artist 2019 500", "lde_top", ["'artist'", "'2019'", "500"]],
    ["top track 2019 200", "lde_top", ["'track'", "'2019'", "200"]],
    ["ms track 2019 50", "lde_top", ["'track'", "'2019'", "50", "'ms'"]],
  ];
}
// The groups the app runs in parallel; the critical path is the sum of each group's slowest read.
const GROUPS = [["status"], ["stats all", "stats year", "top artist all 500", "top artist month 500", "top track all 500", "top album all 8", "coverage"],
  ["ms artist all 12", "ms artist month 8", "ms track all 12", "ms album all 8"]];

function weeklyPages(limit) {
  const pages = []; let cursor = 0;
  for (let i = 0; i < 200; i++) {
    const [p, ms] = call("lde_weekly_artist_series", String(cursor), String(limit));
    pages.push({ p, ms });
    if (p.next_cursor === null || p.next_cursor === undefined) break;
    cursor = p.next_cursor;
  }
  return pages;
}

function measureReads(label) {
  const monthKey = "2026-11";
  const reads = appReads(monthKey);
  const responses = {}; const times = {};
  for (const [name, fn, args] of reads) {
    const ms = [];
    for (let i = 0; i < repeat; i++) { const [out, t] = call(fn, ...args); ms.push(t); responses[name] = out; }
    times[name] = median(ms);
  }
  // The status reports live sizes on disk (not a read path): compare the rest.
  delete responses.status.capacity.database_bytes; delete responses.status.capacity.database_mb;
  for (const run of responses.status.runs || []) delete run.mb;
  const weekly = {}; const weeklyResponses = {};
  for (const limit of label === "before" ? [500] : [500, 2000]) {
    const runs = [];
    let pages;
    for (let i = 0; i < repeat; i++) { pages = weeklyPages(limit); runs.push(pages.reduce((s, x) => s + x.ms, 0)); }
    weekly[limit] = { pages: pages.length, total_ms: median(runs), page_ms_max: Math.round(Math.max(...pages.map((x) => x.ms))),
      bytes: pages.reduce((s, x) => s + JSON.stringify(x.p).length, 0) };
    weeklyResponses[limit] = pages.map((x) => x.p);
  }
  const critical = GROUPS.reduce((s, g) => s + Math.max(...g.map((n) => times[n])), 0);
  const result = { times, critical_path_ms: Math.round(critical), weekly };
  report[label] = result;
  console.log(label, JSON.stringify(result, null, 1));
  return { responses, weeklyResponses };
}

try {
  c.bootstrap(db, { upTo: "20261215090001_lde_deep_listening.sql" });
  report.server = sql("select current_setting('server_version')");
  generate();
  const firstHash = processAll("initial");
  report.volume = c.sql(`select json_build_object(
      'listens', (select count(*) from lde._canonical l join lde.owner_state s on s.active_build_id = l.build_id),
      'artists', (select count(*) from lde.artists), 'recordings', (select count(*) from lde.recordings),
      'alltime_entities', (select json_object_agg(kind, n) from (select e.kind, count(*) n from lde._entities e join lde.proj_runs r on r.id = e.run_id
         join lde.owner_state s on s.active_build_id = r.build_id where r.status = 'complete' and e.year = 0 group by e.kind) z),
      'week_rows', (select count(*) from lde.proj_week), 'week_pairs', (select sum(cardinality(wk)) from lde.proj_week),
      'packed_blocks', (select count(*) from lde.proj_blocks), 'listen_blocks', (select count(*) from lde.listen_blocks))`, { db, json: true });
  console.log("volume", report.volume);
  if (!rows) assert.ok(report.volume.packed_blocks > 0 && report.volume.listen_blocks > 0, "packed build expected");
  else assert.equal(report.volume.packed_blocks, 0);

  // Incremental update before the migration (60 Companion plays).
  const addPlays = (seed) => sql(`
    insert into lde.import_batches(owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected,
      rows_received, rows_inserted, status, committed_at)
    values (${o}, 'companion', 'synthetic-bench', sha256(${lit(seed)}::bytea), '{}', '{}', 60, 1, 60, 60, 'committed', now());
    insert into lde.observations(owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis, start_est, ms_played, private_session)
      select ${o}, (select max(id) from lde.import_batches), 'companion', decode(md5(${lit(seed)} || i), 'hex'), p.id, 'music',
             timestamptz '2026-12-11 08:00:00+00' + i * interval '5 minutes', 'start', timestamptz '2026-12-11 08:00:00+00' + i * interval '5 minutes', 200000, null
      from generate_series(1, 60) i join lde.source_tracks p on p.owner_id = ${o} and p.source_kind = 'companion' and p.recording_id = i * 7;
    insert into lde.companion_observations(observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
      select x.id, ${o}, null, x.id, 1, x.start_est + x.ms_played * interval '1 millisecond', 60, 0, 0
      from lde.observations x where x.batch_id = (select max(id) from lde.import_batches);
    update lde.owner_state set needs_rebuild = true where owner_id = ${o};`);
  addPlays("update-1");
  const hashUpdateBefore = processAll("update before");

  // Undo that update so both sides read the same projection (same input set).
  sql(`delete from lde.companion_observations where observation_id in (select id from lde.observations where batch_id = (select max(id) from lde.import_batches));
       delete from lde.observations where batch_id = (select max(id) from lde.import_batches);
       delete from lde.import_batches where id = (select max(id) from lde.import_batches);
       update lde.owner_state set needs_rebuild = true where owner_id = ${o};`);
  const backHash = processAll("restore");
  assert.equal(backHash, firstHash, "the restored input set projects to the original hash");

  const before = measureReads("before");
  sql("vacuum analyze");
  report.storage.before = Number(sql("select pg_database_size(current_database())"));
  const relsBefore = sql("select string_agg(c.relname, ',' order by c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde'");

  // The read-path migration, alone.
  c.loadFile(MIGRATION, db);
  sql("vacuum analyze");
  report.storage.after_migration = Number(sql("select pg_database_size(current_database())"));
  const relsAfter = sql("select string_agg(c.relname, ',' order by c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde'");
  report.storage.new_relations = relsAfter === relsBefore ? [] : relsAfter.split(",").filter((r) => !relsBefore.split(",").includes(r));

  const after = measureReads("after");
  // Byte-identical responses (jsonb text), read for read.
  const same = {};
  for (const name of Object.keys(before.responses)) {
    same[name] = JSON.stringify(before.responses[name]) === JSON.stringify(after.responses[name]);
  }
  same["weekly pages (limit 500)"] = JSON.stringify(before.weeklyResponses[500]) === JSON.stringify(after.weeklyResponses[500]);
  // Larger pages: the same artists, ranks and weeks, in the same order.
  const flat = (pages) => pages.flatMap((p) => p.artists);
  same["weekly series (limit 2000, rebuilt)"] = JSON.stringify(flat(before.weeklyResponses[500])) === JSON.stringify(flat(after.weeklyResponses[2000]));
  const strip = (p) => { const { cursor, limit, returned, pairs, next_cursor, artists, ...rest } = p; return rest; };
  same["weekly page headers (limit 2000)"] = after.weeklyResponses[2000].every((p) => JSON.stringify(strip(p)) === JSON.stringify(strip(before.weeklyResponses[500][0])));
  report.identical = same;
  console.log("identical", same);
  assert.ok(Object.values(same).every(Boolean), "every response is identical");

  addPlays("update-1");
  const hashUpdateAfter = processAll("update after");
  assert.equal(hashUpdateAfter, hashUpdateBefore, "the same update projects to the same hash after the migration");
  report.storage.after_update = Number(sql("select pg_database_size(current_database())"));
  console.log("storage", report.storage);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
} finally {
  c.stop();
}
