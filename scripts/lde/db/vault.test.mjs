// LDE.1b — Listening Vault: security, isolation, idempotency, resume,
// rollback, deterministic rebuilds, qualification, repeats and duplicates.
// Synthetic data only, throwaway cluster.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row, keyOf, chunkHash, sha256hex } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const FP = JSON.parse(readFileSync(path.join(REPO_ROOT, "supabase/baseline/live-fingerprint.json"), "utf8"));
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const D = "00000000-0000-4000-8000-00000000000d";

const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse("2024-03-01T10:00:00Z");

/** A realistic-ish synthetic history: n plays over several months, a few artists. */
function history(n, salt = "h") {
  return Array.from({ length: n }, (_, i) => row(`${salt}-${i}`, {
    ts: iso(T0 + i * 7 * 60_000 + (i % 3) * 86_400_000 * 11),
    artist: `Synthetic Artist ${i % 7}`, track: `Track ${i % 23}`, ms_played: 20_000 + (i * 37_000) % 300_000,
    reason_end: i % 4 === 0 ? 1 : 2,
  }));
}

test("LDE.1b listening vault", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("vault");
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)}), (${lit(C)}), (${lit(D)});`, { db });
  const a = owner(c, db, A), b = owner(c, db, B), cc = owner(c, db, C), d = owner(c, db, D);

  await t.test("schema lde is unreachable for API roles; RLS on every table", () => {
    const posture = c.sql(`select json_build_object(
      'rlsOff', (select coalesce(json_agg(relname), '[]') from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde' and c.relkind in ('r','p') and not c.relrowsecurity),
      'tables', (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde' and c.relkind in ('r','p')),
      'policies', (select count(*) from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde'),
      'schemaUsage', (select coalesce(json_agg(r), '[]') from unnest(array['anon','authenticated','service_role']) r where has_schema_privilege(r, 'lde', 'USAGE')),
      'tableGrants', (select count(*) from information_schema.role_table_grants where table_schema = 'lde' and grantee in ('anon','authenticated','service_role','PUBLIC')),
      'helperExec', (select coalesce(json_agg(p.proname), '[]') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'lde'
                     and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE')))
    )`, { db, json: true });
    assert.deepEqual(posture.rlsOff, []);
    assert.ok(posture.tables >= 15);
    assert.equal(posture.policies, posture.tables);
    assert.deepEqual(posture.schemaUsage, []);
    assert.equal(posture.tableGrants, 0);
    assert.deepEqual(posture.helperExec, []);
    for (const role of ["anon", "authenticated"])
      assert.match(c.asError(role, "select count(*) from lde.observations;", { db, sub: A }) || "", /permission denied/);
  });

  await t.test("every lde_* RPC: SECURITY DEFINER, search_path=pg_catalog, pg_temp (temp last), authenticated only", () => {
    const fns = c.sql(`select json_agg(json_build_object('f', p.proname, 'definer', p.prosecdef, 'cfg', p.proconfig,
        'anon', has_function_privilege('anon', p.oid, 'EXECUTE'), 'auth', has_function_privilege('authenticated', p.oid, 'EXECUTE'),
        'svc', has_function_privilege('service_role', p.oid, 'EXECUTE'),
        'pub', coalesce(p.proacl::text like '%=X/%' and p.proacl::text ~ '(^|[{,])=X', false)) order by p.proname)
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'lde\\_%'`, { db, json: true });
    assert.ok(fns.length >= 18, `found ${fns.length}`);
    // LDE.4b: the only anon RPCs are the two device endpoints, which
    // authenticate by pairing code / device token (device-ingest.test.mjs).
    const DEVICE_RPCS = new Set(["lde_device_pair", "lde_device_upload"]);
    for (const f of fns) {
      assert.equal(f.definer, true, f.f);
      assert.deepEqual(f.cfg, ["search_path=pg_catalog, pg_temp"], f.f);
      const expected = DEVICE_RPCS.has(f.f) ? [true, false, false, false] : [false, true, false, false];
      assert.deepEqual([f.anon, f.auth, f.svc, f.pub], expected, f.f);
    }
    assert.match(c.asError("anon", "select public.lde_summary();", { db }) || "", /permission denied/);
    assert.match(c.asError("authenticated", "select public.lde_summary();", { db }) || "", /lde_not_authenticated/);
  });

  await t.test("the relay and ambient remote are untouched by the vault migration", () => {
    const bodies = c.sql(`select json_object_agg(n.nspname || '.' || p.proname, md5(p.prosrc)) from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private') and p.proname not like 'lde\\_%'`, { db, json: true });
    assert.deepEqual(bodies, FP.functions);
    for (const [fn, roles] of Object.entries(FP.executeRoles)) {
      const got = c.sql(`select coalesce(json_agg(r order by r), '[]') from unnest(array['anon','authenticated','service_role']) r
        where has_function_privilege(r, ${lit(fn)}::regproc, 'EXECUTE')`, { db, json: true });
      assert.deepEqual(got, roles, fn);
    }
    c.sql(`insert into private.transport_devices(label, secret_hash, capability, owner_id) values
      ('w', extensions.crypt('synthetic-write-secret-xxxxxxxx', extensions.gen_salt('bf', 4)), 'write', ${lit(A)}),
      ('r', extensions.crypt('synthetic-read-secret-xxxxxxxxx', extensions.gen_salt('bf', 4)), 'read', ${lit(A)});`, { db });
    const pub = c.as("anon", `select public.publish_playback('synthetic-write-secret-xxxxxxxx', 1, 'dev', 1, '{"track":"x"}'::jsonb, now());`, { db, json: true });
    assert.equal(pub.reason, "first_write");
    assert.equal(c.as("anon", `select public.read_playback('synthetic-read-secret-xxxxxxxxx');`, { db, json: true }).present, true);
  });

  const H = history(2500, "a");
  let batchA;

  await t.test("import is idempotent: begin, chunk replay, re-import", () => {
    const manifestHash = sha256hex("manifest-a");
    const chunks = [H.slice(0, 1000), H.slice(1000, 2000), H.slice(2000)];
    const b1 = a.begin({ manifestHash, rows: H.length, chunks: 3 });
    const b2 = a.begin({ manifestHash, rows: H.length, chunks: 3 });
    assert.equal(b2.batch_id, b1.batch_id);
    assert.equal(b2.resumed, true);
    batchA = b1.batch_id;
    assert.equal(a.put(batchA, 0, chunks[0]).inserted, 1000);
    const replay = a.put(batchA, 0, chunks[0]);
    assert.deepEqual([replay.duplicate, replay.inserted], [true, 0]);
    assert.match(a.putError(batchA, 0, chunks[1]) || "", /lde_chunk_conflict/);
    // interrupted: chunk 2 arrives before chunk 1
    a.put(batchA, 2, chunks[2]);
    assert.deepEqual(a.status(batchA).missing_chunks, [1]);
    assert.match(a.callError("lde_import_commit", batchA) || "", /lde_batch_incomplete/);
    a.put(batchA, 1, chunks[1]);
    assert.equal(a.commit(batchA).rows_inserted, 2500);
    assert.equal(a.commit(batchA).already, true);
    // the same files again -> the same (committed) batch, nothing new
    const again = a.begin({ manifestHash, rows: H.length, chunks: 3 });
    assert.deepEqual([again.batch_id, again.status], [batchA, "committed"]);
  });

  await t.test("validation rejects malformed chunks without echoing values", () => {
    const m = sha256hex("manifest-bad");
    const bb = a.begin({ manifestHash: m, rows: 10, chunks: 1 }).batch_id;
    const leak = "SECRET-ARTIST-NAME";
    const cases = [
      [[row("x1", { key: "nothex" })], /lde_invalid_rows/],
      [[row("x2", { ts: "2024-13-45T99:99:99Z", artist: leak })], /lde_invalid_rows/],
      [[row("x3", { ms_played: "lots", artist: leak })], /lde_invalid_rows/],
      [[row("x4", { content: "concert" })], /lde_invalid_rows/],
      [[row("x5", { ts: "2099-01-01T00:00:00Z", artist: leak })], /lde_timestamp_out_of_range/],
      [[row("x6"), row("x6")], /lde_duplicate_key_in_chunk/],
    ];
    for (const [rows, re] of cases) {
      const err = a.putError(bb, 0, rows) || "";
      assert.match(err, re);
      assert.ok(!err.includes(leak) && !err.includes("2024-13-45"), "error must not echo data");
    }
    assert.match(a.putError(bb, 0, [row("x7")], "0".repeat(64)) || "", /lde_chunk_hash_mismatch/);
    assert.match(a.putError(bb, 5, [row("x8")]) || "", /lde_bad_chunk_no/);
    assert.match(a.callError("lde_import_begin", lit("lastfm_api"), lit("v"), "'{}'::jsonb", lit("a".repeat(64)), 1, 1) || "", /lde_unsupported_source/);
    // one batch per source in flight
    assert.match(a.callError("lde_import_begin", lit("spotify_extended"), lit("test-1"), "'{}'::jsonb", lit(sha256hex("other")), 1, 1) || "", /lde_batch_in_progress/);
    a.rollbackAll(bb);
  });

  let H0;
  await t.test("build m0/q1 activates with invariants and a content hash", () => {
    const r = a.rebuild();
    assert.equal(r.activated, true);
    assert.equal(r.metrics.listens, 2500);
    assert.equal(r.metrics.duplicate_suspect, 0);
    H0 = r.metrics.listens_hash;
    assert.match(H0, /^[0-9a-f]{64}$/);
    const s = a.summary();
    assert.equal(s.needs_rebuild, false);
    assert.equal(s.observations["spotify_extended:music"], 2500);
    assert.equal(a.call("lde_build_start").noop, true, "unchanged input -> no new build");
  });

  await t.test("per-build partitions inherit the posture (RLS, policy, no grants)", () => {
    const parts = c.sql(`select json_agg(json_build_object('t', c.relname, 'rls', c.relrowsecurity,
        'pol', (select count(*) from pg_policy p where p.polrelid = c.oid),
        'grants', (select count(*) from information_schema.role_table_grants g where g.table_schema = 'lde' and g.table_name = c.relname
                   and g.grantee in ('anon','authenticated','service_role','PUBLIC'))))
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'lde' and c.relispartition and c.relkind = 'r'`, { db, json: true });
    assert.equal(parts.length, 3, `one active build -> three partitions: ${parts.map((p) => p.t)}`);
    for (const p of parts) assert.deepEqual([p.rls, p.pol, p.grants], [true, 1, 0], p.t);
  });

  await t.test("cross-user isolation through every RPC", () => {
    assert.match(b.callError("lde_import_status", batchA) || "", /lde_batch_not_found/);
    assert.match(b.putError(batchA, 0, [row("intruder")]) || "", /lde_batch_not_found/);
    assert.match(b.callError("lde_import_rollback", batchA, 10) || "", /lde_batch_not_found/);
    assert.match(b.callError("lde_import_commit", batchA) || "", /lde_batch_not_found/);
    const obsId = c.sql(`select min(id) from lde.observations where owner_id = ${lit(A)}`, { db });
    assert.match(b.callError("lde_decide", lit("exclude_observation"), obsId) || "", /lde_observation_not_found/);
    const activeA = c.sql(`select active_build_id from lde.owner_state where owner_id = ${lit(A)}`, { db });
    assert.match(b.callError("lde_build_step", activeA) || "", /lde_build_not_found/);
    assert.match(b.callError("lde_build_activate", activeA) || "", /lde_build_not_found/);
    for (const kind of ["observations", "listens", "batches", "decisions"])
      assert.deepEqual(b.call("lde_export_page", lit(kind), 0, 5000).rows, [], kind);
    assert.deepEqual(b.call("lde_import_list"), []);
    assert.equal(b.call("lde_review_list", 0, 100).length, 0);
    assert.deepEqual(b.summary().observations, {});
    // B's identical file is B's own import, independent of A's
    const bb = b.importAll(H.slice(0, 100));
    assert.equal(b.status(bb).rows_inserted, 100);
  });

  await t.test("defence in depth: an accidental grant still exposes only the caller's rows", () => {
    c.sql("grant usage on schema lde to authenticated; grant select on lde.observations, lde.listens, lde.builds to authenticated;", { db });
    try {
      const count = (sub) => c.as("authenticated", "select count(*) from lde.observations;", { db, sub });
      assert.equal(count(A), "2500");
      assert.equal(count(B), "100");
      assert.equal(count(C), "0");
      assert.equal(c.as("authenticated", "select count(*) from lde.listens;", { db, sub: B }), "0", "B has no build yet");
    } finally {
      c.sql("revoke select on lde.observations, lde.listens, lde.builds from authenticated; revoke usage on schema lde from authenticated;", { db });
    }
  });

  await t.test("deterministic: same rows in another order, other chunking -> same listens hash", () => {
    const shuffled = [...H].sort((x, y) => (x.key < y.key ? -1 : 1));
    cc.importAll(shuffled, { size: 333 });
    assert.equal(cc.rebuild().metrics.listens_hash, H0);
  });

  let batchA2;
  await t.test("rollback restores the exact previous state (LIFO, bounded)", () => {
    const identity = () => c.sql(`select json_build_object('a', (select count(*) from lde.artists where owner_id = ${lit(A)}),
      'r', (select count(*) from lde.recordings where owner_id = ${lit(A)}), 's', (select count(*) from lde.source_tracks where owner_id = ${lit(A)}),
      'o', (select count(*) from lde.observations where owner_id = ${lit(A)}))`, { db, json: true });
    const before = identity();
    // a newer export overlapping the first one + new plays by new artists
    const H2 = [...H.slice(1500), ...history(800, "a2").map((r) => ({ ...r, artist: `New Synthetic ${r.key.slice(0, 3)}` }))];
    batchA2 = a.importAll(H2);
    const st = a.status(batchA2);
    assert.deepEqual([st.rows_inserted, st.rows_existing], [800, 1000]);
    const r1 = a.rebuild();
    assert.equal(r1.metrics.listens, 3300);
    assert.notEqual(r1.metrics.listens_hash, H0);
    assert.match(a.callError("lde_import_rollback", batchA, 10) || "", /lde_rollback_not_newest/);
    const first = a.rollback(batchA2, 300);
    assert.equal(first.done, false, "bounded step");
    const done = a.rollbackAll(batchA2, 300);
    assert.equal(done.needs_rebuild, true);
    assert.equal(a.summary().needs_rebuild, true);
    const r2 = a.rebuild();
    assert.equal(r2.metrics.listens_hash, H0, "byte-identical listens after rollback + rebuild");
    assert.deepEqual(identity(), before, "identity tables back to the pre-import state");
    assert.equal(c.sql(`select count(*) from lde.builds where owner_id = ${lit(A)}`, { db }), "1", "old builds garbage-collected");
    // the same files can be imported again after a rollback
    const again = a.begin({ manifestHash: sha256hex(H2.map((r) => r.key).join(",")), rows: H2.length, chunks: 2 });
    assert.equal(again.resumed, false);
    a.rollbackAll(again.batch_id);
  });

  await t.test("replace mode keeps one build at a time and yields the identical result", () => {
    const hashBefore = a.summary().active_build.metrics.listens_hash;
    a.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb"); // forces a rebuild, no listens change
    const s = a.call("lde_build_start", lit("replace"));
    assert.equal(s.mode, "replace");
    assert.equal(a.summary().active_build, null, "projections unavailable while rebuilding in replace mode");
    const first = a.call("lde_build_step", s.build_id);
    assert.equal(first.gc, true, "the retired build is freed before the new one grows");
    let maxBuildsWithRows = 0;
    for (;;) {
      const r = a.call("lde_build_step", s.build_id);
      maxBuildsWithRows = Math.max(maxBuildsWithRows, Number(c.sql(`select count(distinct build_id) from lde.listens l join lde.builds b on b.id = l.build_id where b.owner_id = ${lit(A)}`, { db })));
      if (r.done) break;
    }
    assert.equal(maxBuildsWithRows, 1);
    const act = a.call("lde_build_activate", s.build_id);
    assert.equal(act.metrics.listens_hash, hashBefore);
    assert.match(a.callError("lde_build_start", lit("sideways")) || "", /lde_bad_mode/);
  });

  await t.test("a build whose inputs change before activation is refused", () => {
    const bld = d.call("lde_build_start"); // D has nothing: an empty build is fine
    for (;;) { if (d.call("lde_build_step", bld.build_id).done) break; }
    d.importAll([row("d-1")]);
    assert.match(d.callError("lde_build_activate", bld.build_id) || "", /lde_build_input_changed/);
    assert.equal(d.rebuild().metrics.listens, 1);
  });

  await t.test("qualification q1 truth table; nothing invented", () => {
    const base = Date.parse("2025-06-01T00:00:00Z");
    const q = [
      ["q-long", { ms_played: 250_000, reason_end: 2 }, "qualified"],
      ["q-short", { ms_played: 29_000, reason_end: 1 }, "not_qualified"],
      ["q-done", { ms_played: 100_000, reason_end: 1 }, "qualified"],
      ["q-mid", { ms_played: 100_000, reason_end: 2 }, "indeterminate"],
      ["q-null", { ms_played: null }, "indeterminate"],
    ].map(([seed, over, want], i) => ({ r: row(seed, { ts: iso(base + i * 3_600_000), track: seed, ...over }), want }));
    d.importAll(q.map((x) => x.r));
    d.importAll([row("q-lfm", { ts: iso(base + 10 * 3_600_000), ts_basis: "start", ms_played: null, track: "q-lfm" })], { source: "lastfm_export" });
    d.rebuild();
    const page = d.call("lde_export_page", lit("listens"), 0, 5000).rows;
    const byTitle = Object.fromEntries(page.map((l) => [l.title, l]));
    for (const { r, want } of q) assert.equal(byTitle[r.track].qualification, want, r.track);
    assert.equal(byTitle["q-lfm"].qualification, "source_asserted");
    // Spotify ts is the END: start is an estimate, flagged (16). Its error is
    // UNKNOWN (pauses and seeks are not in ms_played), so no bound is stated.
    const long = byTitle["q-long"];
    assert.equal(Date.parse(long.ts_end) - Date.parse(long.ts_start), 250_000);
    assert.equal(long.flags & 16, 16);
    assert.equal(long.start_uncert_s, undefined, "no uncertainty bound is claimed for an estimated start");
    for (const l of page) assert.equal(l.start_uncert_s, undefined, "no source has a calibrated start bound yet");
    assert.equal(byTitle["q-null"].ts_start, undefined, "no start invented without ms_played");
    assert.equal(byTitle["q-lfm"].ts_end, undefined, "no end invented for a start-basis source");
    const obs = d.call("lde_export_page", lit("observations"), 0, 5000).rows;
    for (const o of obs) for (const k of ["ip_addr", "user_agent", "username", "ip"]) assert.ok(!(k in o));
  });

  await t.test("repeated plays are kept; near-duplicates are flagged, counted, and reversible", () => {
    const base = Date.parse("2025-07-01T00:00:00Z");
    // 5 consecutive plays of the same track: legitimate repeats
    const repeats = Array.from({ length: 5 }, (_, i) => row(`rep-${i}`, { ts: iso(base + (i + 1) * 200_000), ms_played: 200_000, track: "On Repeat" }));
    // a same-source double record 3 s apart (scrobbler-style bug)
    const dupes = [row("dup-1", { ts: iso(base + 3_600_000), ms_played: 180_000, track: "Doubled" }),
      row("dup-2", { ts: iso(base + 3_603_000), ms_played: 180_000, track: "Doubled" })];
    // the same track again years later (regression: the gap once overflowed an int)
    const yearsLater = row("rep-years", { ts: "2026-01-01T00:00:00Z", ms_played: 200_000, track: "On Repeat" });
    const yearsEarlier = row("rep-early", { ts: "2009-01-01T00:00:00Z", ms_played: 200_000, track: "On Repeat" });
    d.importAll([...repeats, ...dupes, yearsLater, yearsEarlier]);
    const r = d.rebuild();
    const listens = d.call("lde_export_page", lit("listens"), 0, 5000).rows;
    assert.equal(listens.filter((l) => l.title === "On Repeat").length, 7);
    assert.ok(listens.filter((l) => l.title === "On Repeat").every((l) => (l.flags & 1) === 0), "repeats are not duplicates");
    const doubled = listens.filter((l) => l.title === "Doubled");
    assert.equal(doubled.length, 2, "never suppressed automatically");
    assert.equal(doubled.filter((l) => l.flags & 1).length, 1);
    assert.equal(r.metrics.duplicate_suspect, 1);
    const reviews = d.call("lde_review_list", 0, 100);
    assert.equal(reviews.length, 1);
    const counted = () => Number(c.sql(`select sum(plays_counted) from lde.agg_daily_artist where build_id =
      (select active_build_id from lde.owner_state where owner_id = ${lit(D)})`, { db }));
    const n0 = counted();
    const hash0 = r.metrics.listens_hash;
    const dec = d.call("lde_decide", lit("duplicate_confirm"), reviews[0].observation_ids[1]);
    d.rebuild();
    assert.equal(counted(), n0 - 1, "owner-confirmed duplicate no longer counted");
    assert.equal(d.call("lde_review_list", 0, 100).length, 0);
    d.call("lde_decision_revoke", dec.decision_id);
    assert.equal(d.rebuild().metrics.listens_hash, hash0, "revoking the decision restores the build exactly");
  });

  await t.test("private sessions are stored but not counted unless the owner opts in", () => {
    d.importAll([row("priv-1", { ts: "2025-08-01T10:00:00Z", private_session: true, ms_played: 250_000, track: "Private" })],
      { options: { include_private: true } });
    const r1 = d.rebuild();
    assert.equal(r1.metrics.private_excluded, 1);
    d.call("lde_set_setting", lit("count_private_sessions"), "'true'::jsonb");
    const r2 = d.rebuild();
    assert.equal(r2.metrics.private_excluded, 0);
    assert.equal(r2.metrics.plays_counted, r1.metrics.plays_counted + 1);
    assert.match(d.callError("lde_set_setting", lit("anything"), "'1'::jsonb") || "", /lde_bad_setting/);
  });

  await t.test("export pages cover everything; delete_source and delete_all are complete and scoped", () => {
    let after = 0, total = 0;
    for (;;) {
      const p = a.call("lde_export_page", lit("observations"), after, 1000);
      total += p.rows.length;
      if (p.next == null) break;
      after = p.next;
    }
    assert.equal(total, 2500);
    assert.match(a.callError("lde_delete_source", lit("spotify_extended"), lit("yes")) || "", /lde_confirmation_required/);
    for (;;) if (a.call("lde_delete_source", lit("spotify_extended"), lit("delete spotify_extended"), 700).done) break;
    assert.deepEqual(a.summary().observations, {});
    assert.match(cc.callError("lde_delete_all", lit("please")) || "", /lde_confirmation_required/);
    for (;;) if (cc.call("lde_delete_all", lit("DELETE ALL LISTENING HISTORY"), 700).done) break;
    const left = c.sql(`select json_build_object(
      'c', (select sum(n) from (select count(*) n from lde.observations where owner_id = ${lit(C)} union all
             select count(*) from lde.builds where owner_id = ${lit(C)} union all select count(*) from lde.artists where owner_id = ${lit(C)} union all
             select count(*) from lde.import_batches where owner_id = ${lit(C)} union all select count(*) from lde.owner_state where owner_id = ${lit(C)}) x),
      'audit', (select json_agg(action) from lde.audit where owner_id = ${lit(C)}),
      'b', (select count(*) from lde.observations where owner_id = ${lit(B)}))`, { db, json: true });
    assert.deepEqual(left, { c: 0, audit: ["delete_all"], b: 100 });
  });

  await t.test("deleting the auth user removes every LDE row (cascade)", () => {
    c.sql(`delete from auth.users where id = ${lit(D)};`, { db });
    const n = c.sql(`select (select count(*) from lde.observations where owner_id = ${lit(D)}) + (select count(*) from lde.builds where owner_id = ${lit(D)})
      + (select count(*) from lde.audit where owner_id = ${lit(D)}) + (select count(*) from lde.import_batches where owner_id = ${lit(D)})`, { db });
    assert.equal(n, "0");
  });

  await t.test("capacity guard stops imports and builds at the stop threshold", () => {
    assert.equal(b.call("lde_capacity_status").status, "ok");
    c.sql(`alter database vault set lde.capacity_stop_mb = '1';`);
    try {
      assert.equal(b.call("lde_capacity_status").status, "stop");
      assert.match(b.callError("lde_import_begin", lit("spotify_extended"), lit("v"), "'{}'::jsonb", lit(sha256hex("cap")), 1, 1) || "", /lde_capacity_stop/);
      assert.match(b.callError("lde_build_start") || "", /lde_capacity_stop/);
      // deletion and export keep working when the database is full
      assert.ok(Array.isArray(b.call("lde_export_page", lit("batches"), 0, 10).rows));
    } finally {
      c.sql(`alter database vault reset lde.capacity_stop_mb;`);
    }
  });

  await t.test("rollback script removes the vault and leaves everything else as after LDE.1a", () => {
    const shape = (db2) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname, md5(p.prosrc)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private')),
      'rls', (select json_object_agg(n.nspname || '.' || c.relname, c.relrowsecurity) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind = 'r'),
      'acl', (select json_object_agg(p.proname, coalesce(p.proacl::text, '')) from pg_proc p where p.pronamespace = 'public'::regnamespace),
      'lde', (select count(*) from pg_namespace where nspname = 'lde'))`, { db: db2, json: true });
    const ref = c.createDb("ref_1a");
    c.bootstrap(ref, { upTo: "20261206090100_lde1a_legacy_trigger_search_path.sql" });
    const rb = c.createDb("rb");
    c.bootstrap(rb);
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db: rb });
    owner(c, rb, A).importAll([row("rb-1")]);
    c.loadFile("supabase/ops/lde1b-rollback.sql", rb);
    assert.deepEqual(shape(rb), shape(ref));
  });

  await t.test("audit rows carry counts, never listening text", () => {
    const audit = c.sql(`select coalesce(string_agg(coalesce(counts::text, ''), ' '), '') from lde.audit`, { db });
    assert.ok(!/Synthetic|Track|Repeat|Doubled|Private/.test(audit));
    assert.ok(keyOf("x") && chunkHash([row("x")]));
  });
});
