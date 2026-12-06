#!/usr/bin/env node
// LDE storage + timing benchmark on a throwaway PostgreSQL cluster.
// SYNTHETIC data only: realistic volumes and string lengths, no real names.
//
//   node scripts/lde/bench/storage-benchmark.mjs [--scale 1.0] [--json out.json]
//
// Volumes at scale 1 (docs/lde/ARCHITECTURE.md §8): 180,000 Spotify-shaped
// observations (ts = end, ms_played known) and 144,235 Last.fm-shaped
// observations (ts = start, no ms_played), about 9,000 artists and about
// 60,000 recordings. Every row goes through the real RPCs as an
// authenticated owner, in 1,000-row chunks. Then a full build is run,
// activated, rebuilt (to measure the two-build peak) and garbage-collected.
//
// Requires PostgreSQL server binaries and a non-root user (see pg-harness.mjs).

import { writeFileSync } from "node:fs";
import { Cluster, lit } from "../db/pg-harness.mjs";
import { chunkHash, sha256hex } from "../db/vault-helpers.mjs";

const args = process.argv.slice(2);
const scale = Number(args[args.indexOf("--scale") + 1] || 1) || 1;
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const OWNER = "00000000-0000-4000-8000-0000000be4c1";

// Deterministic PRNG so runs are comparable.
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (n) => Math.floor(rnd() * n);
const word = (len) => Array.from({ length: len }, () => "abcdefghijklmnopqrstuvwxyz "[pick(27)]).join("").trim() || "x";

const N_ARTISTS = Math.round(9000 * scale);
const N_RECORDINGS = Math.round(60000 * scale);
const artists = Array.from({ length: N_ARTISTS }, (_, i) => `${word(10)} ${i}`);           // ~12 chars
const recs = Array.from({ length: N_RECORDINGS }, (_, i) => ({ a: pick(N_ARTISTS), t: `${word(17)} ${i}`, al: `${word(15)}` }));

// Session-shaped history: listening comes in sessions of consecutive plays,
// mostly of one artist/album, on about 60% of days. Uniformly random plays
// would overstate the (day, artist) projection several-fold.
function rows(n, source) {
  const start = Date.parse("2008-11-23T00:00:00Z"), span = Date.parse("2026-11-30T00:00:00Z") - start;
  const byArtist = new Map();
  recs.forEach((r, i) => { if (!byArtist.has(r.a)) byArtist.set(r.a, []); byArtist.get(r.a).push(i); });
  const out = [];
  let i = 0, session = 0;
  while (i < n) {
    const t0 = start + Math.floor(((i / n) * span)) + pick(6 * 3_600_000);
    const len = 4 + pick(18);
    let t = t0;
    for (let j = 0; j < len && i < n; j++, i++) {
      // popular artists more often (Zipf-ish), and mostly the same artist within a session
      const a = j === 0 || rnd() < 0.25 ? Math.floor(N_ARTISTS * rnd() ** 2.5) : out[out.length - 1]?._a ?? 0;
      const tracks = byArtist.get(a) || [pick(N_RECORDINGS)];
      const r = recs[tracks[pick(tracks.length)]];
      const ms = rnd() < 0.15 ? pick(30_000) : 120_000 + pick(240_000);
      t += ms + pick(5_000);
      const ts = new Date(source === "spotify_extended" ? t : t - ms).toISOString();
      const key = sha256hex(`${source}:${i}`).slice(0, 32);
      const base = { _a: a, key, ts, content: "music", artist: artists[r.a], track: r.t, album: r.al };
      out.push(source === "spotify_extended"
        ? { ...base, ts_basis: "end", content: rnd() < 0.03 ? "podcast" : "music", ms_played: ms,
            uri: `spotify:track:${sha256hex(r.t).slice(0, 22)}`, reason_start: pick(12), reason_end: ms > 100_000 ? 1 : 2,
            skipped: ms < 30_000, shuffle: rnd() < 0.4, offline: rnd() < 0.05, offline_ts_raw: null,
            private_session: false, platform: pick(5), country: null }
        : { ...base, ts_basis: "start", ms_played: null });
    }
    session++;
  }
  return out.map(({ _a, ...r }) => r);
}

const c = new Cluster();
const db = c.createDb("bench");
const result = { scale, generatedAt: new Date().toISOString(), postgres: null, phases: {}, timingsMs: {}, sizesMB: {} };
try {
  c.bootstrap(db);
  result.postgres = c.sql("show server_version");
  c.sql(`insert into auth.users(id) values (${lit(OWNER)});`, { db });
  const base = Number(c.sql("select pg_database_size(current_database())", { db }));

  const rpcBatch = (calls) => {
    const claims = lit(JSON.stringify({ sub: OWNER, role: "authenticated" }));
    const script = ["\\timing on"].concat(calls.map((sql) =>
      `begin;\nset local role authenticated;\nselect set_config('request.jwt.claims', ${claims}, true) \\g /dev/null\n${sql}\ncommit;`)).join("\n");
    const out = c.sql(script, { db });
    // psql prints "Time: x ms" for every statement; keep the RPC lines (every 5th: begin,set,select-config,rpc,commit)
    const times = [...out.matchAll(/Time: ([\d.]+) ms/g)].map((m) => Number(m[1]));
    const results = out.split("\n").filter((l) => l.startsWith("{"));
    return { times: times.filter((_, i) => i % 5 === 3), results: results.map((l) => JSON.parse(l)) };
  };

  const importSource = (source, n) => {
    const data = rows(n, source);
    const chunks = [];
    for (let i = 0; i < data.length; i += 1000) chunks.push(data.slice(i, i + 1000));
    const begin = rpcBatch([`select public.lde_import_begin(${lit(source)}, 'bench-1', '{"files":[]}'::jsonb, ${lit(sha256hex(source + n))}, ${data.length}, ${chunks.length});`]);
    const batch = begin.results[0].batch_id;
    const times = [];
    for (let i = 0; i < chunks.length; i += 25) {
      const calls = chunks.slice(i, i + 25).map((ch, j) =>
        `select public.lde_import_put_chunk(${batch}, ${i + j}, ${lit(chunkHash(ch))}, ${lit(JSON.stringify(ch))}::jsonb);`);
      times.push(...rpcBatch(calls).times);
    }
    const commit = rpcBatch([`select public.lde_import_commit(${batch});`]);
    return { batch, rows: data.length, chunks: chunks.length, putChunk: stats(times), commitMs: commit.times[0] };
  };

  const stats = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return { n: s.length, p50: round(s[Math.floor(s.length / 2)]), p95: round(s[Math.floor(s.length * 0.95)]), max: round(s[s.length - 1]) };
  };
  const round = (x) => Math.round(x * 10) / 10;

  const sizes = () => c.sql(`select json_build_object('database', round(pg_database_size(current_database()) / 1048576.0, 1),
      'lde', round(sum(pg_total_relation_size(c.oid)) / 1048576.0, 1),
      'tables', json_object_agg(c.relname, round(pg_total_relation_size(c.oid) / 1048576.0, 1)),
      'rows', json_object_agg(c.relname, c.reltuples::bigint))
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde' and c.relkind = 'r'`, { db, json: true });

  const t0 = Date.now();
  result.phases.spotify = importSource("spotify_extended", Math.round(180000 * scale));
  result.phases.lastfm = importSource("lastfm_export", Math.round(144235 * scale));
  result.phases.importWallSeconds = round((Date.now() - t0) / 1000);
  c.sql("vacuum analyze", { db });
  result.sizesMB.afterImport = sizes();

  const build = (mode = "auto") => {
    const start = rpcBatch([`select public.lde_build_start(${lit(mode)});`]);
    const id = start.results[0].build_id;
    const steps = [];
    let gcSteps = 0;
    for (;;) {
      const r = rpcBatch(Array.from({ length: 25 }, () => `select public.lde_build_step(${id});`));
      steps.push(...r.times);
      gcSteps += r.results.filter((x) => x.gc).length;
      if (r.results.some((x) => x.done)) break;
    }
    const act = rpcBatch([`select public.lde_build_activate(${id});`]);
    return { id, mode: start.results[0].mode, windows: start.results[0].windows_total, gcSteps,
      buildStart: round(start.times[0]), step: stats(steps), activateMs: round(act.times[0]), metrics: act.results[0].metrics };
  };
  const gcAll = () => {
    const times = [];
    for (;;) {
      const g = rpcBatch(["select public.lde_build_gc(20000);"]);
      times.push(g.times[0]);
      if (g.results[0].done) return stats(times);
    }
  };
  const toggle = (v) => rpcBatch([`select public.lde_set_setting('count_private_sessions', '${v}'::jsonb);`]);

  // 1. First build (nothing active yet -> blue/green).
  const b1 = build();
  result.phases.build1 = { mode: b1.mode, windows: b1.windows, listens: b1.metrics.listens, byQualification: { qualified: b1.metrics.qualified, not_qualified: b1.metrics.not_qualified, indeterminate: b1.metrics.indeterminate, source_asserted: b1.metrics.source_asserted },
    duplicateSuspect: b1.metrics.duplicate_suspect };
  result.timingsMs.buildStart = b1.buildStart;
  result.timingsMs.buildStep = b1.step;
  result.timingsMs.activate = b1.activateMs;
  c.sql("vacuum analyze", { db });
  result.sizesMB.oneBuild = sizes();

  // 2. Forced blue/green rebuild: the two-builds peak.
  toggle(true);
  const b2 = build("blue_green");
  c.sql("vacuum analyze", { db });
  result.sizesMB.twoBuildsPeakBlueGreen = sizes();
  result.timingsMs.gcStep = gcAll();
  // Autovacuum makes the freed space reusable; simulate it explicitly.
  c.sql("vacuum analyze", { db });
  result.sizesMB.afterGc = sizes();

  // 3. Replace-mode rebuild: retired build is freed before the new one grows.
  toggle(false);
  const b3 = build("replace");
  result.timingsMs.buildStepReplaceMode = b3.step;
  result.phases.build3 = { mode: b3.mode, gcSteps: b3.gcSteps };
  c.sql("vacuum analyze", { db });
  result.sizesMB.afterReplaceRebuild = sizes();

  // 4. What 'auto' chooses at this size.
  toggle(true);
  const b4 = build("auto");
  result.phases.autoModeChoice = b4.mode;
  gcAll();
  c.sql("vacuum analyze", { db });
  result.sizesMB.final = sizes();
  result.phases.deterministic = [b2, b3, b4].every((b) => b.metrics.listens_hash === b1.metrics.listens_hash);
  result.sizesMB.emptyDatabaseBaseline = round(base / 1048576);
  result.timingsMs.putChunk = { spotify: result.phases.spotify.putChunk, lastfm: result.phases.lastfm.putChunk };
} finally {
  c.stop();
}
const text = JSON.stringify(result, null, 2);
if (jsonOut) writeFileSync(jsonOut, text + "\n");
process.stdout.write(text + "\n");
