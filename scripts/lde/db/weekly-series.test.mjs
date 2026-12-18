// LDE.6b weekly artist series on a real database: Sunday 12:00 UTC week
// boundaries (the legacy snapshot's Last.fm chart weeks), an independent
// SQL oracle, bounded pagination, owner isolation, the weekly invariant,
// projections made before LDE.6b, and the tested rollback. Synthetic
// histories only, throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit, listMigrations } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";
import { project } from "./projection-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000006c1";
const B = "00000000-0000-4000-8000-0000000006c2";
const TZ = "Europe/Amsterdam";
const LASTFM = { ts_basis: "start", ms_played: null, reason_start: null, reason_end: null, skipped: null, shuffle: null, offline: null, private_session: null, platform: null };

/** The legacy snapshot's week key: the Sunday of the Last.fm chart week [Sunday 12:00 UTC, next Sunday 12:00 UTC). */
export function legacyWeek(iso) {
  const d = new Date(Date.parse(iso) - 12 * 3_600_000);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

/** Expand one artist's compact weeks with the page's week_years into { "YYYY-MM-DD": plays }. */
function expand(page, artist) {
  const out = {};
  for (const [wy, wk, plays] of artist.weeks) {
    const base = Date.parse(`${page.week_years[String(wy)]}T00:00:00Z`);
    wk.forEach((i, j) => { out[new Date(base + i * 7 * 86_400_000).toISOString().slice(0, 10)] = plays[j]; });
  }
  return out;
}

/** Every page until next_cursor is null. */
function readAll(o, limit = 200) {
  const pages = [];
  let cursor = 0;
  for (let i = 0; i < 1000; i++) {
    const p = o.call("lde_weekly_artist_series", cursor, limit);
    pages.push(p);
    if (!p.available || p.next_cursor === null) break;
    cursor = p.next_cursor;
  }
  return pages;
}

/** Independent oracle: counted plays per (artist key, legacy week) straight from the build, no projection function. */
function sqlOracle(c, db, sub) {
  return c.sql(`select coalesce(json_object_agg(k, w), '{}') from (
    select a.norm_key as k, json_object_agg(wk, n order by wk) as w from (
      select r.artist_id, to_char(((x.t_sort at time zone 'UTC') - interval '12 hours')::date
               - extract(dow from (x.t_sort at time zone 'UTC') - interval '12 hours')::integer, 'YYYY-MM-DD') as wk, count(*) as n
      from lde.listens l join lde.owner_state s on s.active_build_id = l.build_id and s.owner_id = ${lit(sub)}
      join lde.observations x on x.id = l.id join lde.recordings r on r.id = l.recording_id
      where l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0
      group by 1, 2) z join lde.artists a on a.id = z.artist_id group by a.norm_key) y`, { db, json: true });
}

test("LDE.6b: weekly artist series (synthetic histories)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("weekly6b");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = owner(c, db, A);

  await t.test("not projected yet: the read refuses with projection_not_ready, never an empty series", () => {
    assert.match(a.callError("lde_weekly_artist_series", 0, 10) || "", /lde_projection_not_ready/);
  });

  // Boundary plays: just before and at Sunday 12:00 UTC, across a year end.
  const edges = [
    ["2023-12-31T11:59:59Z", "2023-12-24"], ["2023-12-31T12:00:00Z", "2023-12-31"], ["2024-01-01T00:00:00Z", "2023-12-31"],
    ["2024-01-07T11:59:59Z", "2023-12-31"], ["2024-01-07T12:00:00Z", "2024-01-07"], ["2024-03-03T12:00:00Z", "2024-03-03"],
    ["2020-12-27T12:00:00Z", "2020-12-27"], ["2021-01-03T11:00:00Z", "2020-12-27"], ["2021-01-03T13:00:00Z", "2021-01-03"],
  ];
  const lf = edges.map(([ts], i) => row(`edge-${i}`, { ...LASTFM, ts, artist: "Edge Artist", track: `E${i}` }));
  // A wider synthetic history: 6 artists over 3 years.
  for (let i = 0; i < 900; i++) {
    const ts = new Date(Date.parse("2021-01-01T00:00:00Z") + ((i * 7919) % (1000 * 86_400)) * 1000 + (i % 24) * 3_600_000).toISOString();
    lf.push(row(`h-${i}`, { ...LASTFM, ts, artist: `Week Artist ${"ABCDEF"[(i * i) % 6]}`, track: `T${i % 5}` }));
  }
  // Last.fm also has Week Artist A in a week Spotify covers (unreconciled overlap).
  lf.push(row("overlap", { ...LASTFM, ts: "2022-06-02T10:00:00Z", artist: "Week Artist A", track: "T0" }));
  a.importAll(lf, { source: "lastfm_export" });
  // Spotify: counted, skipped (not qualified), private (excluded by default) and indeterminate plays.
  const sp = [];
  for (let i = 0; i < 300; i++) {
    sp.push(row(`sp-${i}`, { ts: new Date(Date.parse("2022-06-01T00:00:00Z") + i * 5 * 3_600_000).toISOString(),
      artist: `Week Artist ${"ABC"[i % 3]}`, track: `S${i % 4}`, ms_played: i % 7 === 0 ? 4_000 : 200_000,
      reason_end: i % 7 === 0 ? 2 : 1, skipped: i % 7 === 0, private_session: i % 11 === 0 }));
  }
  a.importAll(sp, { source: "spotify_extended", options: { include_private: true } });
  a.rebuild();
  assert.equal(project(c, db, A, TZ).done, true);

  let pages, all;
  await t.test("week boundaries are Sunday 12:00 UTC, keyed by the Sunday, across year ends", () => {
    pages = readAll(a, 500);
    assert.equal(pages.length, 1);
    const p = pages[0];
    assert.equal(p.available, true);
    assert.equal(p.week_basis.start, "Sunday 12:00 UTC");
    const edge = p.artists.find((x) => x.name === "Edge Artist");
    const got = expand(p, edge);
    const want = {};
    for (const [, k] of edges) want[k] = (want[k] || 0) + 1;
    assert.deepEqual(got, want);
    for (const [ts, k] of edges) assert.equal(legacyWeek(ts), k, `JS legacy week of ${ts}`);
    // Every week-year anchor is a Sunday (12:00 UTC is implied by the basis).
    for (const [y, d] of Object.entries(p.week_years)) {
      assert.equal(new Date(`${d}T00:00:00Z`).getUTCDay(), 0, y);
      assert.ok(d >= `${y}-01-01` && d <= `${y}-01-07`, `${y}: ${d}`);
    }
  });

  await t.test("every artist's series equals an independent SQL oracle (counted plays only)", () => {
    all = Object.fromEntries(pages.flatMap((p) => p.artists.map((x) => [x.key, expand(p, x)])));
    assert.deepEqual(all, sqlOracle(c, db, A));
    // Weekly sums equal the all-time ranking; skipped and private plays never count.
    const top = a.call("lde_top", lit("artist"), lit("all"), 500);
    for (const it of top.items) {
      const sum = Object.values(all[it.key]).reduce((s, n) => s + n, 0);
      assert.equal(sum, it.plays, it.key);
    }
    const p = pages[0];
    assert.equal(p.entities, top.entities);
    assert.equal(p.artists.length, top.entities);
    assert.deepEqual(p.artists.map((x) => x.key), top.items.map((x) => x.key), "the same order as lde_top");
    assert.equal(p.first_week, Object.values(all).flatMap(Object.keys).sort()[0]);
    assert.equal(p.last_week, Object.values(all).flatMap(Object.keys).sort().at(-1));
  });

  await t.test("source masks travel with each week (unreconciled sources are visible)", () => {
    const p = pages[0];
    assert.deepEqual(p.source_bits.slice(0, 3).length, 3);
    const lfBit = 1 << p.source_bits.indexOf("lastfm_export"), spBit = 1 << p.source_bits.indexOf("spotify_extended");
    const aRow = p.artists.find((x) => x.name === "Week Artist A");
    const masks = aRow.weeks.flatMap(([, , , m]) => m);
    assert.ok(masks.some((m) => m === (lfBit | spBit)), "weeks with both sources are flagged");
    assert.ok(masks.every((m) => (m & ~(lfBit | spBit)) === 0));
    assert.equal(p.meta.cross_source_reconciled, false);
  });

  await t.test("provenance: the same build, run and hash as every other read; version p2", () => {
    const p = pages[0];
    const st = a.call("lde_stats", lit("all"));
    for (const k of ["build_id", "projection_run_id", "projection_hash"]) assert.equal(p.meta[k], st.meta[k], k);
    assert.equal(p.meta.versions.projection, "p2");
    assert.match(p.meta.weekly_note, /not absent/);
  });

  await t.test("pagination: contiguous ranks, each artist once and whole, bounded by artists and by weeks", () => {
    const small = readAll(a, 2);
    assert.equal(small.length, Math.ceil(pages[0].entities / 2));
    const ranks = small.flatMap((p) => p.artists.map((x) => x.rank));
    assert.deepEqual(ranks, Array.from({ length: ranks.length }, (_, i) => i + 1));
    assert.ok(small.every((p) => p.returned <= 2 && p.limit === 2));
    assert.equal(small.at(-1).next_cursor, null);
    assert.deepEqual(Object.fromEntries(small.flatMap((p) => p.artists.map((x) => [x.key, expand(p, x)]))), all);
    // Week cap: lowered for this test only (as postgres), then restored.
    const original = c.sql(`select pg_get_functiondef('lde._week_page_pairs()'::regprocedure)`, { db });
    c.sql(`create or replace function lde._week_page_pairs() returns integer language sql immutable set search_path = pg_catalog, pg_temp as $$ select 20 $$;`, { db });
    try {
      const capped = readAll(a, 500);
      for (const p of capped) {
        assert.ok(p.returned >= 1, "a page always holds at least one artist");
        assert.ok(p.pairs <= 20 || p.returned === 1, `pairs ${p.pairs} with ${p.returned} artists`);
      }
      assert.ok(capped.length > 1);
      assert.deepEqual(Object.fromEntries(capped.flatMap((p) => p.artists.map((x) => [x.key, expand(p, x)]))), all);
      const over = capped.find((p) => p.pairs > 20);
      assert.ok(over && over.returned === 1, "an artist with more weeks than the cap comes alone, whole");
    } finally {
      c.sql(original + ";", { db });
    }
    assert.equal(Number(c.sql(`select lde._week_page_pairs()`, { db })), 20000);
    // Limits are clamped; bad cursors are refused.
    // 2,000 artists since 20261218090000_lde_vault_read_paths (500 before); the pair cap is unchanged.
    assert.equal(a.call("lde_weekly_artist_series", 0, 100000).limit, 2000);
    assert.equal(a.call("lde_weekly_artist_series", 0, 0).limit, 1);
    assert.match(a.callError("lde_weekly_artist_series", -1, 10) || "", /lde_bad_cursor/);
    assert.match(a.callError("lde_weekly_artist_series", 10_000, 10) || "", /lde_bad_cursor/);
    const end = a.call("lde_weekly_artist_series", pages[0].entities, 10);
    assert.deepEqual([end.returned, end.next_cursor, end.artists], [0, null, []]);
  });

  await t.test("weeks are UTC: another time zone gives the same weekly series", () => {
    assert.equal(project(c, db, A, "Asia/Tokyo").done, true);
    const tokyo = Object.fromEntries(readAll(a, 500).flatMap((p) => p.artists.map((x) => [x.key, expand(p, x)])));
    assert.deepEqual(tokyo, all);
    assert.equal(project(c, db, A, TZ).done, true);
  });

  await t.test("owner isolation: another owner reads only its own vault; anon cannot call it", () => {
    const b = owner(c, db, B);
    assert.match(b.callError("lde_weekly_artist_series", 0, 10) || "", /lde_projection_not_ready/);
    b.importAll([row("b-1", { ...LASTFM, ts: "2024-05-05T13:00:00Z", artist: "Owner B Artist", track: "B" })], { source: "lastfm_export" });
    b.rebuild();
    assert.equal(project(c, db, B, TZ).done, true);
    const p = b.call("lde_weekly_artist_series", 0, 500);
    assert.deepEqual(p.artists.map((x) => x.name), ["Owner B Artist"]);
    assert.deepEqual(expand(p, p.artists[0]), { "2024-05-05": 1 });
    assert.ok(!readAll(a, 500)[0].artists.some((x) => x.name === "Owner B Artist"));
    assert.match(c.asError("anon", `select public.lde_weekly_artist_series(0, 10);`, { db }) || "", /permission denied/);
    assert.match(c.asError("authenticated", `select count(*) from lde.proj_week;`, { db, sub: A }) || "", /permission denied/);
  });

  await t.test("a projection made before LDE.6b answers available = false, never zero weeks", () => {
    const rid = a.call("lde_projection_status").runs.find((r) => r.status === "complete").run_id;
    c.sql(`update lde.proj_runs set plan = array_remove(array_remove(plan, 'v'), 'f') || array['f'] where id = ${rid};`, { db });
    const p = a.call("lde_weekly_artist_series", 0, 10);
    assert.deepEqual([p.available, p.reason], [false, "weekly_not_projected"]);
    assert.equal(p.artists, undefined);
    assert.equal(p.meta.projection_run_id, rid);
    c.sql(`update lde.proj_runs set plan = array_remove(plan, 'f') || array['v', 'f'] where id = ${rid};`, { db });
    assert.equal(a.call("lde_weekly_artist_series", 0, 10).available, true);
  });

  await t.test("the weekly invariant fails a run whose weeks lose a play", () => {
    a.importAll([row("late-1", { ...LASTFM, ts: "2024-06-02T15:00:00Z", artist: "Week Artist A", track: "late" })], { source: "lastfm_export" });
    a.rebuild();
    const s = a.call("lde_projection_start", lit(TZ));
    const plan = c.sql(`select array_to_json(plan) from lde.proj_runs where id = ${s.run_id}`, { db, json: true });
    for (let i = 0; i < plan.indexOf("v"); i++) a.call("lde_projection_step", s.run_id);
    c.sql(`delete from lde.proj_week where run_id = ${s.run_id} and ctid = (select ctid from lde.proj_week where run_id = ${s.run_id} limit 1);`, { db });
    const r = a.call("lde_projection_step", s.run_id);
    assert.equal(r.failed, true);
    assert.equal(r.failure, "invariant_weekly");
    assert.equal(c.sql(`select status from lde.proj_runs where id = ${s.run_id}`, { db }), "failed");
    // The failed run is discarded by the next start, which then completes.
    assert.equal(project(c, db, A, TZ).done, true);
    const p = a.call("lde_weekly_artist_series", 0, 500);
    assert.equal(p.artists.reduce((n, x) => n + x.plays, 0), a.call("lde_stats", lit("all")).rows[0].plays);
  });

  await t.test("the RPC is definer, pinned, for authenticated only; internal functions are not executable", () => {
    const f = c.sql(`select json_build_object('definer', prosecdef, 'config', proconfig,
      'auth', has_function_privilege('authenticated', oid, 'EXECUTE'), 'anon', has_function_privilege('anon', oid, 'EXECUTE'),
      'service', has_function_privilege('service_role', oid, 'EXECUTE'))
      from pg_proc where oid = 'public.lde_weekly_artist_series(integer,integer)'::regprocedure`, { db, json: true });
    assert.deepEqual(f, { definer: true, config: ["search_path=pg_catalog, pg_temp"], auth: true, anon: false, service: false });
    for (const fn of ["lde._week_anchor(integer)", "lde._week_page_pairs()", "lde._proj_step_week(lde.proj_runs,integer)", "lde._proj_step_week_verify(lde.proj_runs)"]) {
      for (const r of ["anon", "authenticated", "service_role"]) {
        assert.equal(c.sql(`select has_function_privilege('${r}', '${fn}'::regprocedure, 'EXECUTE')`, { db }), "f", `${r} ${fn}`);
      }
    }
  });
});

test("LDE.6b rollback returns to LDE.5 exactly; complete runs keep serving LDE.5 reads; re-applying works", { skip }, async () => {
  const c = new Cluster();
  try {
    const shape = (db) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                     md5(p.prosrc) || '|' || coalesce(p.proacl::text, '') || '|' || coalesce(array_to_string(p.proconfig, ','), ''))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private', 'lde')),
      'relations', (select json_object_agg(c.relname, c.relkind::text || c.relrowsecurity) from pg_class c
                    where c.relnamespace = 'lde'::regnamespace and c.relname !~ '_(b|r)[0-9]+(_|$)'),
      'policies', (select json_agg(polname order by polname) from pg_policy pol join pg_class c on c.oid = pol.polrelid
                    where c.relnamespace = 'lde'::regnamespace and c.relname !~ '_(b|r)[0-9]+(_|$)'),
      'types', (select json_agg(t.typname order by t.typname) from pg_type t where t.typnamespace = 'lde'::regnamespace and t.typname !~ '_(b|r)[0-9]+$'))`, { db, json: true });
    const ref = c.createDb("ref5");
    c.bootstrap(ref, { upTo: "20261208130000_lde5_coverage_report_plan.sql" });
    const db = c.createDb("rb6b");
    // LDE.6b as deployed (LDE.6c, if present, is rolled back first in production).
    c.bootstrap(db, { upTo: "20261209090000_lde6b_weekly_artist_series.sql" });
    const m6b = listMigrations().filter((m) => m.includes("_lde6b_"));
    assert.equal(m6b.length, 1);
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
    const o = owner(c, db, A);
    o.importAll(Array.from({ length: 200 }, (_, i) => row(`rb-${i}`, { ...LASTFM, ts: new Date(Date.parse("2024-02-01T00:00:00Z") + i * 3_600_000).toISOString(), track: `T${i % 9}` })), { source: "lastfm_export" });
    o.rebuild();
    assert.equal(project(c, db, A, TZ).done, true);
    const complete = o.call("lde_projection_status").runs[0];
    // An unfinished p2 run in another zone, which LDE.5 could not continue.
    const part = project(c, db, A, "UTC", { stopAfter: 3 });
    assert.equal(part.done, false);
    const topBefore = o.call("lde_top", lit("artist"), lit("all"), 10);

    c.loadFile("supabase/ops/lde6b-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref), "schema back to LDE.5 (function bodies byte-identical, grants, policies)");
    const runs = o.call("lde_projection_status").runs;
    assert.deepEqual(runs.map((r) => [r.run_id, r.status]), [[complete.run_id, "complete"]], "the unfinished p2 run is dropped");
    assert.equal(Number(c.sql(`select count(*) from pg_class where relname like 'proj_week%'`, { db })), 0);
    assert.deepEqual(o.call("lde_top", lit("artist"), lit("all"), 10).items, topBefore.items, "the complete run keeps serving LDE.5 reads");
    // LDE.5 projects again (a p1 run) after the rollback.
    const p1 = project(c, db, A, TZ);
    assert.equal(p1.done, true);
    assert.equal(o.call("lde_stats", lit("all")).meta.versions.projection, "p1");

    // Re-applying LDE.6b works: the weekly read says "not projected" for the p1 run, then a p2 projection serves it.
    for (const m of m6b) c.loadFile(m, db);
    assert.equal(o.call("lde_weekly_artist_series", 0, 10).available, false);
    assert.equal(project(c, db, A, TZ).done, true);
    const p = o.call("lde_weekly_artist_series", 0, 10);
    assert.equal(p.available, true);
    assert.equal(p.artists[0].plays, 200);
    // And the rollback is repeatable after real use.
    c.loadFile("supabase/ops/lde6b-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref));
  } finally { c.stop(); }
});
