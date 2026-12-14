// LM 2.0 lde_artist_tracks_around on a real database: owner-only and
// fail-closed access, grants, the week basis and equal windows, counted
// plays only (no skipped or short plays), work-key grouping, exact artist
// matching, validation, truncation, read-only behaviour and the tested
// rollback. Synthetic histories only, throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000007a1";
const B = "00000000-0000-4000-8000-0000000007a2";
const SIG = "text[],date,integer";
const ROLLBACK = new URL("../../../supabase/ops/lm2-tracks-around-rollback.sql", import.meta.url);

const arr = (xs) => `${lit(`{${xs.map((x) => `"${x.replace(/(["\\])/g, "\\$1")}"`).join(",")}}`)}::text[]`;
const args = (artists, night, limit = 300) => [artists === null ? "null" : arr(artists), night === null ? "null" : `${lit(night)}::date`, limit === null ? "null" : String(limit)];
const play = (seed, artist, track, ts, over = {}) => row(seed, { artist, track, ts, ts_basis: "start", ...over });

test("LM 2.0: lde_artist_tracks_around (synthetic histories)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("tracksaround");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const a = owner(c, db, A), b = owner(c, db, B);
  const around = (o, artists, night, limit) => o.call("lde_artist_tracks_around", ...args(artists, night, limit));
  const aroundErr = (o, artists, night, limit) => o.callError("lde_artist_tracks_around", ...args(artists, night, limit)) || "";

  await t.test("grants: authenticated only, definer, pinned search_path, STABLE", () => {
    const f = c.sql(`select json_build_object(
      'anon', has_function_privilege('anon', 'public.lde_artist_tracks_around(${SIG})', 'EXECUTE'),
      'auth', has_function_privilege('authenticated', 'public.lde_artist_tracks_around(${SIG})', 'EXECUTE'),
      'svc', has_function_privilege('service_role', 'public.lde_artist_tracks_around(${SIG})', 'EXECUTE'),
      'definer', p.prosecdef, 'volatile', p.provolatile, 'config', p.proconfig,
      'public', exists (select 1 from aclexplode(p.proacl) x where x.grantee = 0))
      from pg_proc p where p.oid = 'public.lde_artist_tracks_around(${SIG})'::regprocedure`, { db, json: true });
    assert.deepEqual(f, { anon: false, auth: true, svc: false, definer: true, volatile: "s",
      config: ["search_path=pg_catalog, pg_temp"], public: false });
    assert.match(c.asError("anon", `select public.lde_artist_tracks_around('{x}', '2024-03-06');`, { db }) || "", /permission denied/);
    assert.match(c.asError("authenticated", `select public.lde_artist_tracks_around('{x}', '2024-03-06');`, { db }) || "", /lde_not_authenticated/);
  });

  await t.test("no active build: unavailable, never zero plays", () => {
    assert.deepEqual(around(a, ["Sólstafir"], "2024-03-06"), { available: false, reason: "no_active_build" });
  });

  // Night: Wednesday 2024-03-06. Its week starts Sunday 2024-03-03 12:00 UTC
  // and ends Sunday 2024-03-10 12:00 UTC. Eight weeks either side.
  a.importAll([
    play("f1", "Sólstafir", "Fjara", "2023-01-01T18:00:00.000Z"),
    play("f2", "Sólstafir", "Fjara", "2023-06-01T18:00:00.000Z"),
    play("f3", "Sólstafir", "Fjara", "2024-02-20T18:00:00.000Z"),            // window before
    play("f-edge-before", "Sólstafir", "Fjara", "2024-01-07T11:00:00.000Z"), // 1 h before the window: before only
    play("f4", "Sólstafir", "Fjara (Live)", "2024-03-05T18:00:00.000Z"),     // night week, same song
    play("f5", "Sólstafir", "Fjara", "2024-03-20T18:00:00.000Z"),            // after
    play("f6", "Sólstafir", "Fjara", "2024-04-02T18:00:00.000Z"),
    play("f7", "Sólstafir", "Fjara", "2024-05-05T11:00:00.000Z"),            // last hour of the 8th week after
    play("f8", "Sólstafir", "Fjara", "2024-05-05T13:00:00.000Z"),            // 9th week: total only
    play("o1", "Sólstafir", "Ótta", "2024-06-01T18:00:00.000Z"),
    play("skip", "Sólstafir", "Lágnætti", "2024-03-21T18:00:00.000Z", { ms_played: 4000, skipped: true, reason_end: 3 }),
    play("x1", "Other Band", "Fjara", "2024-03-20T18:00:00.000Z"),
  ]);
  a.rebuild();

  await t.test("counts: equal windows, the night's week apart, work-key grouping, counted plays only", () => {
    const r = around(a, ["SÓLSTAFIR "], "2024-03-06");
    assert.equal(r.available, true);
    assert.equal(r.artists_matched, 1);
    assert.equal(r.night_week, "2024-03-03");
    assert.equal(r.weeks_after, 8);
    const by = Object.fromEntries(r.tracks.map((x) => [x.work_key, x]));
    assert.deepEqual(Object.keys(by).sort(), ["fjara", "ótta"].map((k) => k.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")).sort());
    assert.equal(by.fjara.title, "Fjara");
    assert.deepEqual([by.fjara.plays_before, by.fjara.plays_window_before, by.fjara.plays_night_week, by.fjara.plays_after], [4, 1, 1, 3]);
    const otta = r.tracks.find((x) => x.title === "Ótta");
    assert.deepEqual([otta.plays_before, otta.plays_window_before, otta.plays_night_week, otta.plays_after], [0, 0, 0, 0]);
    assert.equal(r.songs, 2);
    assert.equal(r.truncated, false);
    assert.ok(!JSON.stringify(r).includes("Other Band"));
    assert.ok(!r.tracks.some((x) => x.title === "Lágnætti"), "a skipped play is not a counted play");
  });

  await t.test("a Sunday-evening night falls in the week starting that Sunday", () => {
    assert.equal(around(a, ["Sólstafir"], "2024-03-10").night_week, "2024-03-10");
    assert.equal(around(a, ["Sólstafir"], "2024-03-09").night_week, "2024-03-03");
  });

  await t.test("a recent night: windows shrink to the weeks elapsed, both sides equal", () => {
    const today = c.sql(`select current_date`, { db }).trim();
    const r = around(a, ["Sólstafir"], today);
    assert.equal(r.weeks_after, 0);
    assert.ok(r.tracks.every((x) => x.plays_window_before === 0 && x.plays_after === 0));
  });

  await t.test("exact artist match only; unknown artists match nothing", () => {
    const r = around(a, ["Solstafir band"], "2024-03-06");
    assert.equal(r.available, true);
    assert.equal(r.artists_matched, 0);
    assert.deepEqual(r.tracks, []);
  });

  await t.test("limit truncates by total plays and says so", () => {
    const r = around(a, ["Sólstafir"], "2024-03-06", 1);
    assert.equal(r.tracks.length, 1);
    assert.equal(r.tracks[0].title, "Fjara");
    assert.equal(r.truncated, true);
  });

  await t.test("owners are isolated", () => {
    assert.deepEqual(around(b, ["Sólstafir"], "2024-03-06"), { available: false, reason: "no_active_build" });
  });

  await t.test("validation refuses odd arguments", () => {
    assert.match(aroundErr(a, null, "2024-03-06"), /lde_bad_artists/);
    assert.match(aroundErr(a, [], "2024-03-06"), /lde_bad_artists/);
    assert.match(aroundErr(a, Array.from({ length: 9 }, (_, i) => `a${i}`), "2024-03-06"), /lde_bad_artists/);
    assert.match(aroundErr(a, ["x".repeat(301)], "2024-03-06"), /lde_bad_artists/);
    assert.match(aroundErr(a, ["x"], null), /lde_bad_night/);
    assert.match(aroundErr(a, ["x"], "1999-12-31"), /lde_bad_night/);
    assert.match(aroundErr(a, ["x"], "2024-03-06", 0), /lde_bad_limit/);
    assert.match(aroundErr(a, ["x"], "2024-03-06", 501), /lde_bad_limit/);
  });

  await t.test("read-only, and the rollback removes only the function", () => {
    const counts = () => c.sql(`select json_build_object('obs', (select count(*) from lde.observations), 'listens', (select count(*) from lde.listens),
      'recordings', (select count(*) from lde.recordings), 'artists', (select count(*) from lde.artists))`, { db, json: true });
    const before = counts();
    around(a, ["Sólstafir"], "2024-03-06");
    assert.deepEqual(counts(), before);
    c.sql(readFileSync(ROLLBACK, "utf8"), { db });
    assert.equal(c.sql(`select count(*) from pg_proc where proname = 'lde_artist_tracks_around'`, { db }).trim(), "0");
    assert.deepEqual(counts(), before);
  });
});
