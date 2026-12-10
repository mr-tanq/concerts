// LDE.6d automatic processing on a real database: the staged pipeline
// produces exactly what the manual build + projection produce; the previous
// dataset is served until the swap; one unit per commit (resumable); one
// tick at a time; batching (quiet period, minimum interval, maximum wait);
// uploads during staging supersede the staged build; capacity failures back
// off and recover; deterministic failures back off instead of looping;
// halting; owner isolation; grants; a code-only log; ops scripts against a
// pg_cron stand-in; and the tested rollback. Synthetic histories only.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit, listMigrations } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const skip = skipUnlessPostgres();
const A = "00000000-0000-4000-8000-0000000006f1";
const B = "00000000-0000-4000-8000-0000000006f2";
const TZ = "Europe/Amsterdam";
const PHRASE = "ENABLE AUTOMATIC PROCESSING";
const CONFIG_SIG = "boolean,text,integer,integer,integer,text";
const API_ROLES = ["anon", "authenticated", "service_role"];
const readOps = (f) => readFileSync(path.join(REPO_ROOT, "supabase/ops", f), "utf8");

/** n synthetic plays, two hours apart from `start`, across a few artists. */
const plays = (prefix, n, start = "2024-01-01T00:00:00Z") => Array.from({ length: n }, (_, i) =>
  row(`${prefix}-${i}`, { ts: new Date(Date.parse(start) + i * 7_200_000).toISOString(),
    artist: `Synthetic Artist ${i % 5}`, track: `Synthetic Track ${i % 17}` }));

/** lde_auto_configure with named arguments. */
function configure(o, { enabled = true, tz = TZ, quiet = 0, interval = 0, maxWait = null, confirm = PHRASE } = {}) {
  const a = [`p_enabled => ${enabled}`];
  if (tz !== null) a.push(`p_timezone => ${lit(tz)}`);
  if (quiet !== null) a.push(`p_quiet_minutes => ${quiet}`);
  if (interval !== null) a.push(`p_min_interval_minutes => ${interval}`);
  if (maxWait !== null) a.push(`p_max_wait_minutes => ${maxWait}`);
  if (confirm !== null) a.push(`p_confirm => ${lit(confirm)}`);
  return { ok: () => o.call("lde_auto_configure", ...a), err: () => o.callError("lde_auto_configure", ...a) || "" };
}

/** The manual path: build, activate, GC, project (LDE.1b/LDE.5 RPCs). */
function manual(o, tz = TZ) {
  const build = o.rebuild();
  const s = o.call("lde_projection_start", lit(tz));
  for (let i = 0; i < 10_000; i++) { if (o.call("lde_projection_step", s.run_id).done) break; }
  return { listensHash: build.metrics.listens_hash, projectionHash: o.call("lde_stats", lit("all")).meta.projection_hash };
}

function setup(c, name) {
  const db = c.createDb(name);
  c.bootstrap(db);
  // As in production: postgres (the pg_cron job owner) has this search_path.
  c.sql(`alter role postgres in database ${name} set search_path = "$user", public, extensions;`);
  c.sql(`insert into auth.users(id) values (${lit(A)}), (${lit(B)});`, { db });
  const tick = (budget = 0) => c.sql(`call lde.auto_tick(${budget});`, { db });
  const state = (o = A) => c.sql(`select row_to_json(s) from lde.auto_state s where owner_id = ${lit(o)}`, { db, json: true });
  /** Ticks until the owner is idle with nothing due (or `max` ticks). */
  const drain = (max = 50, budget = 60_000) => {
    for (let i = 0; i < max; i++) {
      tick(budget);
      const s = state();
      if (!s || (s.phase === "idle" && !c.sql(`select lde._auto_due(${lit(A)})`, { db }))) return i + 1;
    }
    throw new Error("did not settle");
  };
  return { db, a: owner(c, db, A), b: owner(c, db, B), tick, state, drain };
}

test("LDE.6d: automatic processing (synthetic histories)", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const { db, a, b, tick, state, drain } = setup(c, "auto6d");
  const count = (sql) => Number(c.sql(sql, { db }));
  const log = () => c.sql(`select coalesce(json_agg(json_build_object('action', action, 'code', code) order by id), '[]') from lde.auto_log where owner_id = ${lit(A)}`, { db, json: true });

  await t.test("grants: the tick and internals are for no API role; the two RPCs for authenticated only", () => {
    const g = c.sql(`select json_build_object(
      'tick', (select bool_or(has_function_privilege(r, 'lde.auto_tick(integer)', 'EXECUTE')) from unnest(array['anon','authenticated','service_role']) r),
      'tick_public', exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                             where p.oid = 'lde.auto_tick(integer)'::regprocedure and x.grantee = 0),
      'tick_shape', (select json_build_object('kind', prokind, 'definer', prosecdef, 'config', proconfig) from pg_proc where oid = 'lde.auto_tick(integer)'::regprocedure),
      'internals', (select bool_or(has_function_privilege(r, p.oid, 'EXECUTE')) from pg_proc p, unnest(array['anon','authenticated','service_role']) r
                    where p.pronamespace = 'lde'::regnamespace and p.proname like '\\_auto\\_%'),
      'internal_count', (select count(*) from pg_proc p where p.pronamespace = 'lde'::regnamespace and p.proname like '\\_auto\\_%'),
      'configure', json_build_object('anon', has_function_privilege('anon', 'public.lde_auto_configure(${CONFIG_SIG})', 'EXECUTE'),
                                     'auth', has_function_privilege('authenticated', 'public.lde_auto_configure(${CONFIG_SIG})', 'EXECUTE'),
                                     'svc', has_function_privilege('service_role', 'public.lde_auto_configure(${CONFIG_SIG})', 'EXECUTE')),
      'status', json_build_object('anon', has_function_privilege('anon', 'public.lde_auto_status()', 'EXECUTE'),
                                  'auth', has_function_privilege('authenticated', 'public.lde_auto_status()', 'EXECUTE'),
                                  'svc', has_function_privilege('service_role', 'public.lde_auto_status()', 'EXECUTE')),
      'rpc_shape', (select json_agg(json_build_object('definer', prosecdef, 'config', proconfig)) from pg_proc
                    where oid in ('public.lde_auto_configure(${CONFIG_SIG})'::regprocedure, 'public.lde_auto_status()'::regprocedure)),
      'tables', (select bool_or(has_table_privilege(r, 'lde.' || t, 'SELECT') or has_table_privilege(r, 'lde.' || t, 'INSERT'))
                 from unnest(array['anon','authenticated','service_role']) r, unnest(array['auto_config','auto_state','auto_log']) t),
      'rls', (select bool_and(relrowsecurity) from pg_class where oid in ('lde.auto_config'::regclass, 'lde.auto_state'::regclass, 'lde.auto_log'::regclass)))`,
    { db, json: true });
    assert.equal(g.tick, false);
    assert.equal(g.tick_public, false);
    assert.deepEqual(g.tick_shape, { kind: "p", definer: false, config: null }, "a procedure that runs as its caller (it commits)");
    assert.equal(g.internals, false);
    assert.ok(g.internal_count >= 10);
    assert.deepEqual(g.configure, { anon: false, auth: true, svc: false });
    assert.deepEqual(g.status, { anon: false, auth: true, svc: false });
    for (const r of g.rpc_shape) assert.deepEqual(r, { definer: true, config: ["search_path=pg_catalog, pg_temp"] });
    assert.equal(g.tables, false);
    assert.equal(g.rls, true);
    for (const role of API_ROLES) assert.match(c.asError(role, `call lde.auto_tick(0);`, { db, sub: A }) || "", /permission denied/, role);
    assert.match(c.asError("authenticated", `select public.lde_auto_status();`, { db }) || "", /lde_not_authenticated/);
  });

  await t.test("configure: confirmation phrase, settings and time zone validated; off by default", () => {
    const st = a.call("lde_auto_status");
    assert.equal(st.enabled, false);
    assert.equal(st.phase, "idle");
    assert.equal(st.due, null);
    assert.deepEqual([st.quiet_minutes, st.min_interval_minutes, st.max_wait_minutes], [15, 60, 240]);
    assert.match(configure(a, { confirm: null }).err(), /lde_confirmation_required/);
    assert.match(configure(a, { confirm: "enable automatic processing" }).err(), /lde_confirmation_required/);
    assert.match(configure(a, { tz: "Mars/Olympus" }).err(), /lde_bad_timezone/);
    assert.match(configure(a, { tz: "Europe/Amsterdam'; drop table x; --" }).err(), /lde_bad_timezone/);
    assert.match(configure(a, { quiet: -1 }).err(), /lde_bad_setting/);
    assert.match(configure(a, { interval: 1441 }).err(), /lde_bad_setting/);
    assert.match(configure(a, { maxWait: 2881 }).err(), /lde_bad_setting/);
    assert.match(a.callError("lde_auto_configure", "null") || "", /lde_bad_setting/);
    // No time zone given, stored or ever projected in: refused.
    assert.match(configure(a, { tz: null }).err(), /lde_timezone_required/);
    // Disabling needs no phrase and works before anything was set.
    assert.equal(configure(b, { enabled: false, tz: null, confirm: null, quiet: null, interval: null }).ok().enabled, false);
    assert.equal(count(`select count(*) from lde.auto_config where enabled`), 0);
    assert.equal(count(`select count(*) from lde.builds`), 0);
  });

  await t.test("disabled: ticks never touch an owner's data", () => {
    a.importAll(plays("a0", 300));
    for (let i = 0; i < 3; i++) tick(5000);
    assert.equal(count(`select count(*) from lde.builds`), 0);
    assert.equal(a.call("lde_auto_status").inputs_changed, true);
    assert.equal(a.call("lde_auto_status").unreconciled_plays, 300);
  });

  let first;
  await t.test("first run: build, staged projection, swap, cleanup; the result equals the manual path exactly", () => {
    const st = configure(a, { quiet: 0, interval: 0 }).ok();
    assert.equal(st.enabled, true);
    assert.equal(st.due, "rebuild");
    drain();
    const s = state();
    assert.equal(s.phase, "idle");
    assert.equal(s.consecutive_failures, 0);
    assert.ok(s.last_success_at);
    assert.deepEqual(log().map((l) => l.action), ["enabled", "build_started", "projection_started", "projection_complete", "swapped", "cleanup_done"]);
    first = { listensHash: a.summary().active_build.metrics.listens_hash, projectionHash: a.call("lde_stats", lit("all")).meta.projection_hash };

    // Reference: the same history on a fresh database, processed by hand.
    const ref = c.createDb("auto6d_ref");
    c.bootstrap(ref);
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db: ref });
    const r = owner(c, ref, A);
    r.importAll(plays("a0", 300));
    assert.deepEqual(first, manual(r), "canonical listens and every projection identical to the manual build + projection");

    const after = a.call("lde_auto_status");
    assert.equal(after.due, null);
    assert.equal(after.inputs_changed, false);
    assert.equal(after.unreconciled_plays, 0);
    assert.equal(after.serving.build_id, s.last_success_build_id);
    assert.equal(after.serving.projection_run_id, s.last_success_run_id);
    assert.equal(after.serving.projection_timezone, TZ);
    // Only the serving build and run remain (blue/green space is returned).
    assert.equal(count(`select count(*) from lde.builds where owner_id = ${lit(A)}`), 1);
    assert.equal(count(`select count(*) from lde.proj_runs where owner_id = ${lit(A)}`), 1);
  });

  await t.test("nothing new: ticks are no-ops (no rebuild, no log entries)", () => {
    const before = count(`select count(*) from lde.auto_log`);
    for (let i = 0; i < 3; i++) tick(5000);
    assert.equal(count(`select count(*) from lde.auto_log`), before);
    assert.equal(count(`select count(*) from lde.builds where owner_id = ${lit(A)}`), 1);
  });

  await t.test("new plays: the previous dataset is served at every unit until the swap, then the new one", () => {
    a.importAll(plays("a1", 120, "2024-02-15T00:00:00Z"));
    const servedBuild = a.call("lde_auto_status").serving.build_id;
    const seen = [];
    for (let i = 0; i < 500; i++) {
      tick(0);   // budget 0: exactly one unit per tick (a commit between units)
      const s = state();
      seen.push(s.phase);
      const stats = a.call("lde_stats", lit("all"));
      if (s.phase === "idle" && seen.includes("cleanup")) break;
      if (["building", "projecting", "swapping"].includes(s.phase)) {
        assert.equal(stats.meta.projection_hash, first.projectionHash, `unit ${i} (${s.phase}): still the previous projection`);
        assert.equal(a.summary().active_build.build_id, servedBuild);
      }
    }
    assert.ok(seen.filter((p) => p === "projecting").length > 10, "one projection step per tick");
    assert.equal(seen.at(-1), "idle");
    const all = a.call("lde_stats", lit("all"));
    assert.notEqual(all.meta.projection_hash, first.projectionHash);
    assert.equal(all.rows[0].plays, 420, "every play counted once");
    assert.notEqual(a.summary().active_build.build_id, servedBuild);
    assert.equal(count(`select count(*) from lde.builds where owner_id = ${lit(A)}`), 1, "the previous build was freed");
  });

  await t.test("resumable: a tick stopped between units loses nothing (state is committed per unit)", () => {
    a.importAll(plays("a2", 40, "2024-03-10T00:00:00Z"));
    tick(0); tick(0); tick(0);
    const mid = state();
    assert.notEqual(mid.phase, "idle");
    // Simulate a crashed worker: kill every other backend (nothing to kill
    // between ticks), then continue — work resumes from the committed state.
    c.sql(`select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid();`, { db });
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 460);
    assert.ok(!log().slice(-8).some((l) => l.action === "failure"));
  });

  await t.test("one tick at a time: a tick that finds another running returns at once", async () => {
    a.importAll(plays("a3", 10, "2024-03-20T00:00:00Z"));
    const holder = spawn(path.join(c.bin, "psql"), ["-X", "-q", "-h", c.dir, "-p", String(c.port), "-U", "postgres", "-d", db,
      "-c", "select pg_advisory_lock(hashtextextended('lde:auto_tick', 0)); select pg_sleep(4);"], { stdio: "ignore" });
    const done = new Promise((resolve) => holder.on("exit", resolve));
    for (let i = 0; i < 50 && count(`select count(*) from pg_locks where locktype = 'advisory' and granted`) === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const before = count(`select count(*) from lde.auto_log`);
    const t0 = Date.now();
    tick(60_000);
    assert.ok(Date.now() - t0 < 3000, "returned without waiting");
    assert.equal(count(`select count(*) from lde.auto_log`), before, "did nothing");
    assert.equal(state().phase, "idle");
    await done;
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 470);
  });

  await t.test("batching: quiet period, minimum interval, and the maximum wait while uploads keep arriving", () => {
    configure(a, { quiet: 15, interval: 60, maxWait: 240 }).ok();
    const builds = () => count(`select count(*) from lde.builds where owner_id = ${lit(A)}`);
    const age = (sql) => c.sql(sql, { db });
    a.importAll(plays("a4", 10, "2024-04-01T00:00:00Z"));
    tick(5000);
    assert.equal(a.call("lde_auto_status").due, null, "uploads have not settled");
    assert.equal(builds(), 1);
    // Settled, but the last automatic rebuild was minutes ago.
    age(`update lde.import_batches set committed_at = now() - interval '20 minutes' where owner_id = ${lit(A)} and committed_at > now() - interval '20 minutes'`);
    tick(5000);
    assert.equal(builds(), 1, "minimum interval");
    age(`update lde.auto_state set last_success_at = now() - interval '61 minutes' where owner_id = ${lit(A)}`);
    assert.equal(a.call("lde_auto_status").due, "rebuild");
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 480);

    // A phone uploading every few minutes: the quiet period never passes ...
    age(`update lde.auto_state set last_success_at = now() - interval '2 hours' where owner_id = ${lit(A)}`);
    a.importAll(plays("a5", 5, "2024-04-10T00:00:00Z"));
    age(`update lde.import_batches set committed_at = now() - interval '3 hours' where owner_id = ${lit(A)} and committed_at > now() - interval '1 minute'`);
    a.importAll(plays("a6", 5, "2024-04-11T00:00:00Z"));
    assert.equal(a.call("lde_auto_status").due, null, "newest upload just arrived; oldest pending is 3 h old (< 4 h)");
    // ... until the oldest unprocessed upload has waited max_wait_minutes.
    age(`update lde.import_batches set committed_at = now() - interval '5 hours' where owner_id = ${lit(A)} and committed_at < now() - interval '2 hours' and committed_at > now() - interval '4 hours'`);
    assert.equal(a.call("lde_auto_status").due, "rebuild");
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 490);
    configure(a, { quiet: 0, interval: 0 }).ok();
  });

  await t.test("an upload during staging supersedes the staged build; the old dataset stays served; then all plays", () => {
    a.importAll(plays("a7", 30, "2024-05-01T00:00:00Z"));
    const served = a.call("lde_stats", lit("all")).meta.projection_hash;
    while (state().phase !== "swapping" ) { tick(0); if (state().phase === "projecting" && state().units > 3) break; }
    // New plays arrive mid-projection (a Companion upload commits a batch).
    a.importAll(plays("a8", 7, "2024-05-20T00:00:00Z"));
    for (let i = 0; i < 400 && !log().some((l) => l.action === "superseded"); i++) {
      tick(0);
      assert.equal(a.call("lde_stats", lit("all")).meta.projection_hash, served, "the previous dataset until a swap succeeds");
    }
    assert.ok(log().some((l) => l.action === "superseded"));
    assert.equal(state().consecutive_failures, 0, "superseded is not a failure");
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 527);
    assert.equal(a.call("lde_auto_status").inputs_changed, false);
    assert.equal(count(`select count(*) from lde.builds where owner_id = ${lit(A)} and status <> 'active'`), 0, "the superseded build was freed");
  });

  await t.test("capacity: refused with backoff, nothing served changes, recovery after the backoff", () => {
    a.importAll(plays("a9", 5, "2024-06-01T00:00:00Z"));
    const served = a.call("lde_stats", lit("all")).meta.projection_hash;
    c.sql(`alter database auto6d set lde.capacity_stop_mb = '1'`);
    try {
      tick(5000);
      const s = state();
      assert.match(s.last_error, /^lde_capacity/);
      assert.equal(s.consecutive_failures, 1);
      const wait = (Date.parse(s.next_attempt_at) - Date.now()) / 3_600_000;
      assert.ok(wait > 5.9 && wait <= 6, `capacity backoff is 6 h (${wait})`);
      tick(5000);
      assert.equal(state().consecutive_failures, 1, "no retry before the backoff");
      assert.equal(a.call("lde_stats", lit("all")).meta.projection_hash, served);
      const st = a.call("lde_auto_status");
      assert.match(st.last_error, /^lde_capacity/);
      assert.ok(st.next_attempt_at);
    } finally {
      c.sql(`alter database auto6d reset lde.capacity_stop_mb`);
    }
    c.sql(`update lde.auto_state set next_attempt_at = now() - interval '1 second' where owner_id = ${lit(A)}`, { db });
    drain();
    assert.equal(state().consecutive_failures, 0);
    assert.equal(state().last_error, null);
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 532);
  });

  await t.test("a deterministic failure backs off (no rebuild loop), halts after 8, and re-enabling resumes", () => {
    const fdef = c.sql(`select pg_get_functiondef('lde._proj_step_finalize(lde.proj_runs)'::regprocedure)`, { db });
    c.sql(`create or replace function lde._proj_step_finalize(pr lde.proj_runs) returns jsonb
      language sql set search_path = pg_catalog, pg_temp as $$ select '{"failure": "synthetic", "detail": {}}'::jsonb $$;`, { db });
    try {
      a.importAll(plays("a10", 5, "2024-06-10T00:00:00Z"));
      const started = () => log().filter((l) => l.action === "projection_started").length;
      const s0 = started();
      tick(60_000);   // a whole budget: must not loop on the failure
      assert.equal(started() - s0, 1, "one attempt per backoff period");
      let s = state();
      assert.equal(s.last_error, "lde_projection_synthetic");
      assert.equal(s.consecutive_failures, 1);
      assert.equal(s.phase, "idle");
      const wait = (Date.parse(s.next_attempt_at) - Date.now()) / 60_000;
      assert.ok(wait > 4.5 && wait <= 5, `first backoff 5 min (${wait})`);
      for (let n = 2; n <= 8; n++) {
        c.sql(`update lde.auto_state set next_attempt_at = now() - interval '1 second' where owner_id = ${lit(A)}`, { db });
        tick(60_000);
        s = state();
        assert.equal(s.consecutive_failures, n);
      }
      assert.equal(s.halted, true);
      c.sql(`update lde.auto_state set next_attempt_at = null where owner_id = ${lit(A)}`, { db });
      const n0 = started();
      tick(60_000);
      assert.equal(started(), n0, "halted: nothing runs");
      const st = a.call("lde_auto_status");
      assert.equal(st.halted, true);
      assert.equal(st.due, null);
      assert.ok(a.call("lde_stats", lit("all")).rows[0].plays === 532, "the last good dataset is still served");
    } finally {
      c.sql(fdef, { db });
    }
    const st = configure(a, {}).ok();
    assert.equal(st.halted, false);
    assert.equal(st.consecutive_failures, 0);
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 537);
  });

  await t.test("owner isolation: a second owner is processed separately; one owner's halt does not block another", () => {
    b.importAll(plays("b0", 50, "2023-01-01T00:00:00Z"));
    configure(b, { quiet: 0, interval: 0 }).ok();
    c.sql(`update lde.auto_state set halted = true where owner_id = ${lit(A)}`, { db });
    a.importAll(plays("a11", 3, "2024-07-01T00:00:00Z"));
    for (let i = 0; i < 10; i++) tick(60_000);
    assert.equal(b.call("lde_stats", lit("all")).rows[0].plays, 50);
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 537, "A halted: unchanged");
    const sb = b.call("lde_auto_status");
    assert.equal(sb.halted, false);
    assert.ok(sb.recent.every((r) => Object.keys(r).sort().join() === "action,at,code,ms"));
    // RLS: an owner's status never mentions another owner's ids.
    assert.notEqual(sb.serving.build_id, a.call("lde_auto_status").serving.build_id);
    configure(a, {}).ok();
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 540);
  });

  await t.test("disable stops processing at once; work in progress resumes on enable", () => {
    a.importAll(plays("a12", 4, "2024-08-01T00:00:00Z"));
    tick(0); tick(0);
    configure(a, { enabled: false, tz: null, quiet: null, interval: null, confirm: null }).ok();
    const phase = state().phase;
    for (let i = 0; i < 3; i++) tick(60_000);
    assert.equal(state().phase, phase);
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 540);
    configure(a, { tz: null }).ok();   // keeps the stored time zone
    drain();
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 544);
  });

  await t.test("cleanup frees builds only: no identity sweep (unindexed FK) while holding the owner lock", () => {
    const st = c.sql(`insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw)
      values (${lit(A)}, 'spotify_extended', decode(md5('orphan'), 'hex'), 'Orphan', 'Orphan') returning id`, { db });
    a.importAll(plays("a13", 3, "2024-09-01T00:00:00Z"));
    drain();
    assert.ok(log().slice(-2).some((l) => l.action === "cleanup_done"));
    assert.equal(count(`select count(*) from lde.builds where owner_id = ${lit(A)}`), 1, "the previous build was freed");
    assert.equal(count(`select count(*) from lde.source_tracks where id = ${st}`), 1, "orphans are left to the manual paths");
    assert.equal(a.call("lde_stats", lit("all")).rows[0].plays, 547);
  });

  await t.test("privacy: the log and state hold ids, phases, durations and codes only", () => {
    const cols = c.sql(`select string_agg(table_name || '.' || column_name, ',' order by table_name, ordinal_position) from information_schema.columns
                        where table_schema = 'lde' and table_name in ('auto_log', 'auto_state', 'auto_config')`, { db });
    assert.doesNotMatch(cols, /artist|track|album|title|uri|name|ts_raw|payload|detail|message/i);
    const text = c.sql(`select coalesce(string_agg(t::text, ' '), '') from lde.auto_log t;
                        select coalesce(string_agg(t::text, ' '), '') from lde.auto_state t;
                        select coalesce(string_agg(t::text, ' '), '') from lde.auto_config t;`, { db });
    assert.doesNotMatch(text, /Synthetic|Artist|Track/);
    assert.ok(count(`select max(n) from (select count(*) as n from lde.auto_log group by owner_id) x`) <= 200, "the log is bounded per owner");
  });
});

test("LDE.6d ops scripts against a pg_cron stand-in", { skip }, async () => {
  const c = new Cluster();
  try {
    const db = c.createDb("ops6d");
    c.bootstrap(db);
    // Without pg_cron: scheduling refuses; unscheduling and status are harmless.
    const sched = () => c.loadFile("supabase/ops/lde-auto-schedule.sql", db);
    assert.throws(sched, /pg_cron is not enabled/);
    assert.match(c.loadFile("supabase/ops/lde-auto-unschedule.sql", db), /pg_cron not installed/);
    assert.match(c.sql(`begin read only;\n${readOps("lde-auto-status.sql")}\ncommit;`, { db }), /schedule\|pg_cron not installed/);

    // A minimal stand-in with pg_cron's API (cron.job, cron.job_run_details,
    // cron.schedule upserting by name, cron.unschedule).
    c.sql(`create schema cron;
      create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean default true);
      create table cron.job_run_details (runid bigserial, jobid bigint, status text, start_time timestamptz, end_time timestamptz);
      create function cron.schedule(n text, s text, cmd text) returns bigint language sql as $$
        insert into cron.job (jobname, schedule, command) values (n, s, cmd)
        on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
      create function cron.unschedule(id bigint) returns boolean language sql as $$ delete from cron.job where jobid = id returning true $$;`, { db });
    sched();
    sched();   // idempotent
    const jobs = c.sql(`select json_agg(json_build_object('n', jobname, 's', schedule, 'c', command) order by jobname) from cron.job`, { db, json: true });
    assert.deepEqual(jobs.map((j) => [j.n, j.s]), [["lde-auto-process", "*/5 * * * *"], ["lde-auto-trim", "17 3 * * *"]]);
    assert.equal(jobs[0].c, "call lde.auto_tick(20000)");
    // The scheduled command runs as written (here: nothing enabled, nothing to do).
    c.sql(jobs[0].c + ";", { db });
    c.sql(jobs[1].c + ";", { db });
    const verify = c.sql(`begin read only;\n${readOps("lde-deploy-verify.sql")}\ncommit;`, { db });
    assert.match(verify, /lde6d_auto_schedule\|t\|cron job: \*\/5 \* \* \* \*; owners enabled: 0; halted: 0/);
    assert.match(c.sql(`begin read only;\n${readOps("lde-auto-status.sql")}\ncommit;`, { db }), /schedule\|lde-auto-process \*\/5 \* \* \* \*; lde-auto-trim 17 3 \* \* \*/);

    // Owner switch (SQL editor): refuses the placeholder; enables with a real id.
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
    assert.throws(() => c.loadFile("supabase/ops/lde-auto-owner.sql", db), /replace OWNER-UUID-HERE/);
    const ownerSql = readOps("lde-auto-owner.sql").replace("'OWNER-UUID-HERE';", `${lit(A)};`).replace("v_timezone text := null;", "v_timezone text := 'UTC';");
    assert.match(c.sql(ownerSql, { db }), new RegExp(`${A}\\|t\\|UTC\\|15\\|60\\|240`));

    c.loadFile("supabase/ops/lde-auto-unschedule.sql", db);
    assert.equal(c.sql(`select count(*) from cron.job`, { db }), "0");
    sched();
    c.loadFile("supabase/ops/lde6d-rollback.sql", db);
    assert.equal(c.sql(`select count(*) from cron.job`, { db }), "0", "rollback unschedules");
  } finally { c.stop(); }
});

test("LDE.6d rollback returns to LDE.6c exactly, keeps serving, and re-applying works", { skip }, async () => {
  const c = new Cluster();
  try {
    const shape = (db) => c.sql(`select json_build_object(
      'functions', (select json_object_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                     md5(p.prosrc) || '|' || coalesce(p.proacl::text, '') || '|' || coalesce(array_to_string(p.proconfig, ','), ''))
                    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private', 'lde')),
      'relations', (select json_object_agg(c.relname, c.relkind::text || c.relrowsecurity) from pg_class c
                    where c.relnamespace = 'lde'::regnamespace and c.relname !~ '_(b|r)[0-9]+(_|$)'),
      'types', (select json_agg(t.typname order by t.typname) from pg_type t where t.typnamespace = 'lde'::regnamespace and t.typname !~ '_(b|r)[0-9]+$'))`, { db, json: true });
    const ref = c.createDb("ref6c");
    c.bootstrap(ref, { upTo: "20261210090000_lde6c_listening_history.sql" });
    const db = c.createDb("rb6d");
    c.bootstrap(db, { upTo: "20261211090000_lde6d_auto_processing.sql" });
    const m6d = listMigrations().filter((m) => m.includes("_lde6d_"));
    assert.equal(m6d.length, 1);
    c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
    const o = owner(c, db, A);
    o.importAll(plays("rb", 60));
    configure(o, {}).ok();
    for (let i = 0; i < 30; i++) c.sql(`call lde.auto_tick(60000);`, { db });
    const served = o.call("lde_stats", lit("all")).meta.projection_hash;
    // Stop mid-way through a staged run: rollback must drop it and keep serving.
    o.importAll(plays("rb2", 10, "2024-09-01T00:00:00Z"));
    for (let i = 0; i < 12; i++) c.sql(`call lde.auto_tick(0);`, { db });
    assert.equal(c.sql(`select phase from lde.auto_state`, { db }), "projecting");

    c.loadFile("supabase/ops/lde6d-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref), "schema back to LDE.6c (function bodies, grants, relations)");
    assert.equal(o.call("lde_stats", lit("all")).meta.projection_hash, served, "the serving dataset is untouched");
    assert.equal(Number(c.sql(`select count(*) from lde.proj_runs`, { db })), 1, "the staged run was dropped");
    assert.equal(Number(c.sql(`select count(*) from lde.observations`, { db })), 70, "nothing imported is touched");
    assert.match(o.callError("lde_auto_status") || "", /does not exist/);
    // The manual path still works and completes the half-built inputs.
    const m = manual(o, TZ);
    assert.match(m.projectionHash, /^[0-9a-f]{64}$/);
    assert.equal(o.call("lde_stats", lit("all")).rows[0].plays, 70);

    for (const f of m6d) c.loadFile(f, db);
    assert.equal(o.call("lde_auto_status").enabled, false, "re-applied: off until enabled again");
    c.loadFile("supabase/ops/lde6d-rollback.sql", db);
    assert.deepEqual(shape(db), shape(ref));
  } finally { c.stop(); }
});
