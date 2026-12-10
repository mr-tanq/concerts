// LDE.6c Listening History on a real database: owner-only and fail-closed
// access, grants, keyset pagination (no gaps, no repeats, stable while new
// plays arrive), cursor/limit/range/source/timezone validation, local-day
// grouping and daily totals over whole days, raw observations versus the
// active build's canonical listens, skipped and short plays, Companion
// uploads visible immediately without a rebuild, read-only behaviour, and
// the tested rollback. Synthetic histories only, throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Cluster, skipUnlessPostgres, lit, listMigrations } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000006d1";
const B = "00000000-0000-4000-8000-0000000006d2";
const SIG = "text,integer,date,date,text[],text";
const LASTFM = { ts_basis: "start", ms_played: null, reason_start: null, reason_end: null, skipped: null, shuffle: null, offline: null, private_session: null, platform: null };
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** lde_listening_history(cursor, limit, from, to, sources, timezone) as SQL arguments. */
function args({ cursor = null, limit = 50, from = null, to = null, sources = null, tz = "UTC" } = {}) {
  return [cursor === null ? "null" : lit(cursor), limit === null ? "null" : String(limit),
    from === null ? "null" : `${lit(from)}::date`, to === null ? "null" : `${lit(to)}::date`,
    sources === null ? "null" : `${lit(`{${sources.join(",")}}`)}::text[]`, tz === null ? "null" : lit(tz)];
}

/** Every page until next_cursor is null. */
function readAll(o, opts = {}) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 10_000; i++) {
    const p = o.call("lde_listening_history", ...args({ ...opts, cursor }));
    pages.push(p);
    if (p.next_cursor === null) break;
    cursor = p.next_cursor;
  }
  return pages;
}

function companionPlay(i, over = {}) {
  const start = Date.parse("2026-12-09T20:00:00Z") + i * 240_000;
  return {
    id: randomUUID(), seq: i + 1, source: "spotify_android",
    artist: `Companion Artist ${i % 2}`, track: `Companion Track ${i}`, album: "Companion Album", media_id: `spotify:track:c${i}`,
    duration_ms: 200_000, played_ms: 190_000, start_ms: start, end_ms: start + 195_000,
    utc_offset_min: 60, end_reason: "TRACK_CHANGE", flags: 0, ...over,
  };
}

test("LDE.6c: listening history (synthetic histories)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("history6c");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = owner(c, db, A), b = owner(c, db, B);
  const hist = (o, opts) => o.call("lde_listening_history", ...args(opts));
  const histErr = (o, opts) => o.callError("lde_listening_history", ...args(opts)) || "";
  const count = (sql) => Number(c.sql(sql, { db }));

  await t.test("grants: authenticated only, definer, pinned search_path, STABLE; the helper is internal", () => {
    const f = c.sql(`select json_build_object(
      'anon', has_function_privilege('anon', 'public.lde_listening_history(${SIG})', 'EXECUTE'),
      'auth', has_function_privilege('authenticated', 'public.lde_listening_history(${SIG})', 'EXECUTE'),
      'svc', has_function_privilege('service_role', 'public.lde_listening_history(${SIG})', 'EXECUTE'),
      'definer', p.prosecdef, 'volatile', p.provolatile, 'config', p.proconfig,
      'public', exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0),
      'helper', (select bool_or(has_function_privilege(r, 'lde._history_q1(lde.source_kind,integer,integer,smallint)', 'EXECUTE'))
                 from unnest(array['anon','authenticated','service_role']) r))
      from pg_proc p where p.oid = 'public.lde_listening_history(${SIG})'::regprocedure`, { db, json: true });
    assert.deepEqual(f, { anon: false, auth: true, svc: false, definer: true, volatile: "s",
      config: ["search_path=pg_catalog, pg_temp"], public: false, helper: false });
    assert.match(c.asError("anon", `select public.lde_listening_history();`, { db }) || "", /permission denied/);
  });

  await t.test("fail-closed: an authenticated role without a user id is refused", () => {
    assert.match(c.asError("authenticated", `select public.lde_listening_history();`, { db }) || "", /lde_not_authenticated/);
  });

  await t.test("empty vault: no items, no cursor, honest meta", () => {
    const p = hist(a);
    assert.deepEqual(p.items, []);
    assert.deepEqual(p.days, []);
    assert.equal(p.next_cursor, null);
    assert.equal(p.meta.active_build, null);
    assert.equal(p.meta.unreconciled_plays, 0);
    assert.equal(p.meta.latest_sync_at, null);
    assert.deepEqual(p.meta.sources, []);
  });

  // A's history: 130 Spotify plays over ~5 days (some skipped, some short,
  // one podcast) and 40 Last.fm scrobbles; B: 10 plays of their own.
  const base = Date.parse("2024-03-01T00:00:00Z");
  const spotify = Array.from({ length: 130 }, (_, i) => row(`h-sp-${i}`, {
    ts: new Date(base + i * 3_600_000 + 123).toISOString(), artist: `Artist ${i % 7}`, track: `Track ${i % 23}`,
    ms_played: i % 10 === 3 ? 12_000 : 200_000, skipped: i % 10 === 3, reason_end: i % 10 === 3 ? 2 : 1,
    content: i === 50 ? "podcast" : "music",
  }));
  // Two plays at exactly the same instant: the id breaks the tie.
  spotify.push(row("h-sp-tie", { ts: spotify[60].ts, artist: "Tie Artist", track: "Tie Track" }));
  const lastfm = Array.from({ length: 40 }, (_, i) => row(`h-lf-${i}`, {
    ...LASTFM, ts: new Date(base + i * 5_400_000 + 1_800_000).toISOString(), artist: `Artist ${i % 5}`, track: `Scrobble ${i}`,
  }));
  a.importAll(spotify);
  a.importAll(lastfm, { source: "lastfm_export" });
  b.importAll(Array.from({ length: 10 }, (_, i) => row(`h-b-${i}`, { ts: new Date(base + i * 60_000).toISOString(), artist: "Private B Artist" })));
  const total = spotify.length + lastfm.length;

  await t.test("owner isolation: each owner reads only their own rows", () => {
    const all = readAll(a, { limit: 100 }).flatMap((p) => p.items);
    assert.equal(all.length, total);
    assert.ok(all.every((x) => x.artist !== "Private B Artist"));
    const bAll = readAll(b, { limit: 100 }).flatMap((p) => p.items);
    assert.equal(bAll.length, 10);
    assert.ok(bAll.every((x) => x.artist === "Private B Artist"));
    // No argument can reach another owner: the owner comes from the session only.
    assert.equal(hist(b, { sources: ["lastfm_export"] }).items.length, 0);
  });

  await t.test("pagination: newest first, no gaps, no repeats, at every page size", () => {
    const ids = Number(c.sql(`select count(*) from lde.observations where owner_id = ${lit(A)}`, { db }));
    assert.equal(ids, total);
    const expected = c.sql(`select json_agg(id order by t_sort desc, id desc) from lde.observations where owner_id = ${lit(A)}`, { db, json: true });
    for (const limit of [1, 7, 50, 100]) {
      if (limit === 1) { // 171 pages of one: check the first few and the order only
        let cursor = null; const got = [];
        for (let i = 0; i < 12; i++) { const p = hist(a, { limit, cursor }); got.push(...p.items.map((x) => x.id)); cursor = p.next_cursor; }
        assert.deepEqual(got, expected.slice(0, 12));
        continue;
      }
      const pages = readAll(a, { limit });
      const got = pages.flatMap((p) => p.items.map((x) => x.id));
      assert.deepEqual(got, expected, `limit ${limit}`);
      assert.ok(pages.slice(0, -1).every((p) => p.items.length === limit && p.next_cursor));
      assert.equal(pages.at(-1).next_cursor, null);
    }
  });

  await t.test("pagination is stable while new plays arrive: a later page never repeats or skips older rows", () => {
    const p1 = hist(a, { limit: 25 });
    // New, newer plays committed between two page reads.
    a.importAll([row("h-late-1", { ts: "2024-03-20T10:00:00.000Z" }), row("h-late-2", { ts: "2024-03-20T11:00:00.000Z" })]);
    let cursor = p1.next_cursor; const rest = [];
    while (cursor) { const p = hist(a, { limit: 25, cursor }); rest.push(...p.items.map((x) => x.id)); cursor = p.next_cursor; }
    const seen = [...p1.items.map((x) => x.id), ...rest];
    assert.equal(new Set(seen).size, seen.length, "no repeats");
    assert.equal(seen.length, total, "every row that existed is read exactly once");
    // ... and the new plays are on top of a fresh first page.
    assert.deepEqual(hist(a, { limit: 2 }).items.map((x) => x.track), ["Synthetic Track", "Synthetic Track"]);
    // t is the event's start (an end-basis Spotify row starts ms_played earlier).
    assert.equal(new Date(hist(a, { limit: 2 }).items[0].t).toISOString(), "2024-03-20T10:56:40.000Z");
  });

  await t.test("validation: limit, cursor, range, sources and timezone are bounded and refused when odd", () => {
    for (const limit of [0, -1, 101, null]) assert.match(histErr(a, { limit }), /lde_bad_limit/, String(limit));
    for (const cursor of ["", "x", "1", "1:", ":1", "1:2:3", "1.5:2", "99999999999999999999:1", "1:-2", "1;select 1"]) {
      assert.match(histErr(a, { cursor }), /lde_bad_cursor/, cursor);
    }
    assert.match(histErr(a, { from: "2024-03-05", to: "2024-03-01" }), /lde_bad_range/);
    assert.match(histErr(a, { from: "1999-12-31" }), /lde_bad_range/);
    assert.match(histErr(a, { to: "2100-01-02" }), /lde_bad_range/);
    for (const sources of [["spotify"], ["companion", "x"], [], ["a", "b", "c", "d", "e"]]) {
      assert.match(histErr(a, { sources }), /lde_bad_source/, JSON.stringify(sources));
    }
    assert.match(a.callError("lde_listening_history", "null", "50", "null", "null", "array[null]::text[]", lit("UTC")) || "", /lde_bad_source/);
    for (const tz of ["Mars/Base", "../etc", "UTC; drop table x", null, "x".repeat(70)]) assert.match(histErr(a, { tz }), /lde_bad_timezone/, String(tz));
    // A well-formed cursor that matches nothing is simply the end.
    assert.deepEqual(hist(a, { cursor: "0:0" }).items, []);
  });

  await t.test("filters: source and local-date range (timezone-aware day boundaries)", () => {
    const lf = readAll(a, { sources: ["lastfm_export"], limit: 100 }).flatMap((p) => p.items);
    assert.equal(lf.length, 40);
    assert.ok(lf.every((x) => x.source === "lastfm_export"));
    const both = readAll(a, { sources: ["lastfm_export", "spotify_extended"], limit: 100 }).flatMap((p) => p.items);
    assert.equal(both.length, total + 2);
    // One UTC day versus the same date in UTC+9 (Tokyo): different instants.
    const utc = readAll(a, { from: "2024-03-02", to: "2024-03-02", limit: 100 }).flatMap((p) => p.items);
    const tokyo = readAll(a, { from: "2024-03-02", to: "2024-03-02", tz: "Asia/Tokyo", limit: 100 }).flatMap((p) => p.items);
    const oracle = (tz) => Number(c.sql(`select count(*) from lde.observations where owner_id = ${lit(A)}
      and (t_sort at time zone ${lit(tz)})::date = date '2024-03-02'`, { db }));
    assert.equal(utc.length, oracle("UTC"));
    assert.equal(tokyo.length, oracle("Asia/Tokyo"));
    assert.ok(utc.every((x) => x.day === "2024-03-02"));
    assert.ok(tokyo.every((x) => x.day === "2024-03-02"));
    assert.notDeepEqual(utc.map((x) => x.id), tokyo.map((x) => x.id));
  });

  let rawDayBefore = null;
  await t.test("daily totals cover the whole local day, are labelled raw and provisional, and never turn unmeasured time into zero", () => {
    const p = hist(a, { limit: 3, from: "2024-03-02", to: "2024-03-02" });
    assert.equal(p.items.length, 3);
    assert.equal(p.days.length, 1);
    const d = p.days[0];
    const o = c.sql(`select json_build_object('plays', count(*), 'ms', sum(ms_played), 'measured', count(ms_played),
        'music', count(*) filter (where content = 'music'),
        'short', count(*) filter (where skipped is true or ms_played < 30000))
      from lde.observations where owner_id = ${lit(A)} and (t_sort at time zone 'UTC')::date = date '2024-03-02'`, { db, json: true });
    assert.equal(d.day, "2024-03-02");
    assert.equal(d.basis, "raw_observations_provisional");
    assert.equal(d.raw_plays, o.plays);
    assert.equal(d.measured_ms, o.ms);
    assert.equal(d.measured_plays, o.measured);
    assert.equal(d.unmeasured_plays, o.plays - o.measured);
    assert.ok(d.unmeasured_plays > 0, "this day mixes measured Spotify plays and unmeasured scrobbles");
    assert.equal(d.music, o.music);
    assert.equal(d.provisional_skipped_or_short, o.short);
    assert.equal(d.provisional_qualified + d.provisional_skipped_or_short + d.provisional_source_asserted + d.provisional_indeterminate, d.raw_plays);
    // No reconciled-statistics vocabulary in a raw total.
    for (const k of ["plays", "ms_played", "qualified", "skipped_or_short", "listens"]) assert.equal(k in d, false, k);
    rawDayBefore = d;
    // A day with only unmeasured plays: time unknown (null), never 0.
    const lf = hist(a, { sources: ["lastfm_export"], from: "2024-03-02", to: "2024-03-02" }).days[0];
    assert.ok(lf.raw_plays > 0);
    assert.equal(lf.measured_ms, null);
    assert.equal(lf.measured_plays, 0);
    assert.equal(lf.unmeasured_plays, lf.raw_plays);
    assert.equal(lf.provisional_source_asserted, lf.raw_plays);
    assert.equal(lf.provisional_qualified, 0, "a scrobble is never counted as a measured qualified play");
    // Every day on a page has its total, newest first.
    const q = hist(a, { limit: 100 });
    assert.deepEqual(q.days.map((x) => x.day), [...new Set(q.items.map((x) => x.day))]);
  });

  await t.test("raw versus canonical: pending before a build, canonical listens after it", () => {
    const before = hist(a, { limit: 100 });
    assert.ok(before.items.every((x) => x.canonical.state === "pending"));
    assert.equal(before.meta.unreconciled_plays, total + 2);
    assert.equal(before.meta.active_build, null);
    const built = a.rebuild();
    const after = hist(a, { limit: 100 });
    // Day totals stay raw: a build does not turn them into reconciled statistics.
    assert.deepEqual(hist(a, { limit: 3, from: "2024-03-02", to: "2024-03-02" }).days[0], rawDayBefore);
    assert.equal(after.meta.active_build.id, built.build_id);
    assert.equal(after.meta.unreconciled_plays, 0);
    assert.equal(after.meta.needs_rebuild, false);
    const byTrack = (p, f) => p.items.filter(f);
    // Music: a canonical listen carrying the build's own qualification.
    const music = byTrack(after, (x) => x.content === "music");
    assert.ok(music.every((x) => x.canonical.state === "listen"));
    const oracle = c.sql(`select json_object_agg(l.id, l.qualification) from lde.listens l
      join lde.owner_state s on s.owner_id = ${lit(A)} and s.active_build_id = l.build_id`, { db, json: true });
    for (const x of music) assert.equal(x.canonical.qualification, oracle[x.id], `listen ${x.id}`);
    // The provisional rule agrees with the build's q1 on every reconciled music row.
    for (const x of music) assert.equal(x.provisional, x.canonical.qualification);
    // The podcast is reconciled but never a listen.
    const all = readAll(a, { limit: 100 }).flatMap((p) => p.items);
    const pod = all.find((x) => x.content === "podcast");
    assert.equal(pod.canonical.state, "not_counted");
  });

  await t.test("skipped and short plays stay distinguishable from qualified plays", () => {
    const all = readAll(a, { sources: ["spotify_extended"], limit: 100 }).flatMap((p) => p.items);
    const skipped = all.filter((x) => x.skipped === true);
    assert.equal(skipped.length, 13);
    assert.ok(skipped.every((x) => x.provisional === "not_qualified" && x.canonical.qualification === "not_qualified"));
    const ok = all.filter((x) => x.skipped === false && x.content === "music");
    assert.ok(ok.every((x) => x.provisional === "qualified"));
    // Last.fm scrobbles have no measured time: asserted by the source, never "measured".
    const lf = readAll(a, { sources: ["lastfm_export"], limit: 100 }).flatMap((p) => p.items);
    assert.ok(lf.every((x) => x.ms_played === null && x.provisional === "source_asserted"));
  });

  await t.test("an excluded observation is shown as excluded, not silently dropped", () => {
    const victim = hist(a, { limit: 1 }).items[0];
    a.call("lde_decide", lit("exclude_observation"), victim.id);
    const again = hist(a, { limit: 1 }).items[0];
    assert.equal(again.id, victim.id);
    assert.equal(again.canonical.state, "excluded");
  });

  await t.test("Companion uploads are visible immediately, before any rebuild, with sync time and Companion detail", () => {
    a.call("lde_device_ingest_set", "true", lit("ENABLE COMPANION HISTORY UPLOADS"));
    const pc = a.call("lde_device_pairing_code", lit("Synthetic phone"));
    const token = randomBytes(32);
    const dev = c.as("anon", `select public.lde_device_pair(${lit(pc.code)}, ${lit(sha(token))});`, { db, json: true });
    const plays = [companionPlay(0), companionPlay(1, { played_ms: 9_000, end_ms: Date.parse("2026-12-09T20:04:10Z"), end_reason: "SESSION_GONE", flags: 1 }),
      companionPlay(2, { source: "youtube_music_android", album: null })];
    const up = c.as("anon", `select public.lde_device_upload(${lit(dev.device_id)}::uuid, ${lit(token.toString("hex"))}, ${lit(JSON.stringify(plays))}::jsonb);`, { db, json: true });
    assert.equal(up.accepted, 3);
    const builds = count(`select count(*) from lde.builds`);
    const p = hist(a, { limit: 3 });
    assert.equal(count(`select count(*) from lde.builds`), builds, "reading never builds");
    assert.deepEqual(p.items.map((x) => x.source), ["companion", "companion", "companion"]);
    assert.ok(p.items.every((x) => x.canonical.state === "pending"), "uploaded, not yet reconciled");
    assert.equal(p.meta.unreconciled_plays, 3);
    assert.equal(p.meta.needs_rebuild, true);
    assert.ok(p.meta.latest_sync_at, "latest successful sync time");
    assert.ok(p.meta.sources.includes("companion"));
    const [yt, short, full] = p.items;
    assert.equal(yt.app, "youtube_music_android");
    assert.equal(yt.album, null);
    assert.equal(short.end_reason, "SESSION_GONE");
    assert.equal(short.companion_flags, 1);
    assert.equal(short.ms_played, 9_000);
    assert.equal(short.provisional, "not_qualified");
    assert.equal(full.provisional, "qualified");
    assert.equal(full.utc_offset_min, 60);
    assert.ok(full.t_end > full.t);
    // Companion-only filter, and nothing private leaks: no URIs, countries or platforms.
    const comp = hist(a, { sources: ["companion"] });
    assert.equal(comp.items.length, 3);
    for (const x of comp.items) for (const k of ["provider_uri", "uri", "media_id", "country", "platform_class", "record_key", "owner_id", "device_id"]) {
      assert.equal(k in x, false, k);
    }
    assert.ok(!JSON.stringify(comp).includes("spotify:track:"), "no provider ids");
    // B sees none of it.
    assert.ok(hist(b, { limit: 100 }).items.every((x) => x.source !== "companion"));
    assert.equal(hist(b).meta.latest_sync_at, null);
  });

  await t.test("staging batches are not history", () => {
    const rows = [row("h-staging", { ts: "2023-06-01T12:00:00.000Z", track: "Staged Track" })];
    const day = { from: "2023-06-01", to: "2023-06-01" };
    const bt = a.begin({ manifestHash: "ab".repeat(32), rows: 1, chunks: 1 });
    a.put(bt.batch_id, 0, rows);
    assert.equal(count(`select count(*) from lde.observations where batch_id = ${bt.batch_id}`), 1, "the row exists, staged");
    assert.deepEqual(hist(a, day).items, []);
    assert.deepEqual(hist(a, day).days, []);
    a.commit(bt.batch_id);
    assert.deepEqual(hist(a, day).items.map((x) => x.track), ["Staged Track"]);
  });

  await t.test("read-only: it runs in a READ ONLY transaction and writes nothing", () => {
    const before = c.sql(`select md5(string_agg(t::text, ',' order by t::text)) from (select * from lde.owner_state) t`, { db });
    const out = c.sql(`begin read only;
      set local role authenticated;
      select set_config('request.jwt.claims', ${lit(JSON.stringify({ sub: A, role: "authenticated" }))}, true);
      select jsonb_array_length(public.lde_listening_history(null, 10, null, null, null, 'Europe/Amsterdam') -> 'items');
      commit;`, { db });
    assert.match(out, /\b10\b/);
    assert.equal(c.sql(`select md5(string_agg(t::text, ',' order by t::text)) from (select * from lde.owner_state) t`, { db }), before);
  });
});

test("LDE.6c rollback returns to LDE.6b exactly; re-applying works", { skip }, async () => {
  const c = new Cluster();
  try {
    const shape = (db) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                     md5(p.prosrc) || '|' || coalesce(p.proacl::text, '') || '|' || coalesce(array_to_string(p.proconfig, ','), ''))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private', 'lde')),
      'relations', (select json_object_agg(c.relname, c.relkind::text || c.relrowsecurity) from pg_class c
                    where c.relnamespace = 'lde'::regnamespace and c.relname !~ '_(b|r)[0-9]+(_|$)'),
      'types', (select json_agg(t.typname order by t.typname) from pg_type t where t.typnamespace = 'lde'::regnamespace and t.typname !~ '_(b|r)[0-9]+$'))`, { db, json: true });
    const ref = c.createDb("ref6b");
    c.bootstrap(ref, { upTo: "20261209090000_lde6b_weekly_artist_series.sql" });
    const db = c.createDb("rb6c");
    c.bootstrap(db, { upTo: "20261210090000_lde6c_listening_history.sql" });
    const m6c = listMigrations().filter((m) => m.includes("_lde6c_"));
    assert.equal(m6c.length, 1);
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
    const o = owner(c, db, A);
    o.importAll(Array.from({ length: 20 }, (_, i) => row(`rb6c-${i}`, { ts: new Date(Date.parse("2024-02-01T00:00:00Z") + i * 3_600_000).toISOString() })));
    const build = o.rebuild();
    assert.equal(o.call("lde_listening_history", "null", "5", "null", "null", "null", lit("UTC")).items.length, 5);

    c.loadFile("supabase/ops/lde6c-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref), "schema back to LDE.6b (function bodies, grants, relations)");
    assert.equal(o.summary().active_build.metrics.listens_hash, build.metrics.listens_hash, "the vault is untouched");
    assert.equal(Number(c.sql(`select count(*) from lde.observations`, { db })), 20);
    assert.match(o.callError("lde_listening_history") || "", /does not exist/);

    for (const m of m6c) c.loadFile(m, db);
    assert.equal(o.call("lde_listening_history", "null", "50", "null", "null", "null", lit("UTC")).items.length, 20);
    c.loadFile("supabase/ops/lde6c-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref));
  } finally { c.stop(); }
});
