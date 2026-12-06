// LDE.1a — the live-schema baseline is faithful, and the hardening
// migrations change no behaviour of the relay or the ambient remote.
//
// Synthetic secrets and ids only. Runs against throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, normalize, lit } from "./pg-harness.mjs";

const skip = skipUnlessPostgres();
const FP = JSON.parse(readFileSync(path.join(REPO_ROOT, "supabase/baseline/live-fingerprint.json"), "utf8"));
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const WRITE = "synthetic-write-secret-0123456789abcdef";
const READ = "synthetic-read-secret-0123456789abcdef";

function seedRelay(c, db) {
  c.sql(`
    insert into auth.users(id, email) values (${lit(OWNER)}, 'owner@example.invalid');
    insert into private.transport_devices(label, secret_hash, capability, owner_id) values
      ('phone', extensions.crypt(${lit(WRITE)}, extensions.gen_salt('bf', 4)), 'write', ${lit(OWNER)}),
      ('web',   extensions.crypt(${lit(READ)},  extensions.gen_salt('bf', 4)), 'read',  ${lit(OWNER)}),
      ('old',   extensions.crypt('revoked-secret-000000000000', extensions.gen_salt('bf', 4)), 'write', ${lit(OWNER)});
    update private.transport_devices set revoked_at = now() where label = 'old';`, { db });
}

/** The complete observable behaviour of every relay + ambient RPC, as anon. */
function scenario(c, db) {
  const call = (expr) => normalize(c.as("anon", `select ${expr};`, { db, json: true }));
  const state = `'{"source":"spotify_android","artist":"Synthetic Artist","track":"Synthetic Track","isPlaying":true}'::jsonb`;
  const results = {
    publishBadSecret: call(`public.publish_playback('nope', 1, 'dev-a', 1, ${state}, now())`),
    publishRevoked: call(`public.publish_playback('revoked-secret-000000000000', 1, 'dev-a', 1, ${state}, now())`),
    publishFirst: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 5, ${state}, now())`),
    publishNewer: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 6, ${state}, now())`),
    publishStale: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 6, ${state}, now())`),
    publishOtherDevice: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-b', 1, ${state}, now())`),
    publishTakeover: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-b', 1, ${state}, now(), true)`),
    readWithWriteSecret: call(`public.read_playback(${lit(WRITE)})`),
    read: call(`public.read_playback(${lit(READ)})`),
    ambientStatusEmpty: call(`public.read_ambient_control_status(${lit(READ)})`),
    ambientReadEmpty: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientSetOn: call(`public.set_ambient_control(${lit(READ)}, true)`),
    ambientSetOff: call(`public.set_ambient_control(${lit(READ)}, false)`),
    ambientStatus: call(`public.read_ambient_control_status(${lit(READ)})`),
    ambientRead: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientAckStale: call(`public.ack_ambient_control(${lit(WRITE)}, 1, true, 'dev-b')`),
    ambientAck: call(`public.ack_ambient_control(${lit(WRITE)}, 2, false, 'dev-b')`),
    ambientReadAfterAck: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientSetBadSecret: call(`public.set_ambient_control('nope', true)`),
    provisionWeak: call(`public.provision_ambient_control(${lit(READ)}, 'short')`),
    provisionBadRead: call(`public.provision_ambient_control('nope', 'a-long-enough-control-secret-xyz')`),
  };
  // Live behaviour (documented drift): the capability CHECK constraint only
  // allows 'write'/'read', so a real provisioning attempt raises 23514.
  results.provisionValid = c.asError("anon",
    `select public.provision_ambient_control(${lit(READ)}, 'a-long-enough-control-secret-xyz');`, { db })
    ?.match(/transport_devices_capability_check/)?.[0] ?? "no error";
  return results;
}

test("LDE.1a baseline + hardening", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());

  const before = c.createDb("before_db");
  c.bootstrap(before, { migrations: false });
  const after = c.createDb("after_db");
  c.bootstrap(after, { migrations: true, upTo: "20261206090100_lde1a_legacy_trigger_search_path.sql" });

  await t.test("every function body matches production byte-for-byte", () => {
    const rows = c.sql(`select json_object_agg(n.nspname || '.' || p.proname, md5(p.prosrc))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private')`,
      { db: before, json: true });
    assert.deepEqual(rows, FP.functions);
  });

  await t.test("execute grants match production", () => {
    for (const [fn, roles] of Object.entries(FP.executeRoles)) {
      const got = c.sql(`select coalesce(json_agg(r order by r), '[]') from unnest(array['anon','authenticated','service_role']) r
        where has_function_privilege(r, (select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname || '.' || p.proname = ${lit(fn)}), 'EXECUTE')`, { db: before, json: true });
      assert.deepEqual(got, roles, fn);
    }
  });

  await t.test("RLS flags match production before hardening", () => {
    const got = c.sql(`select json_object_agg(n.nspname || '.' || c.relname, c.relrowsecurity)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public','private') and c.relkind = 'r'`, { db: before, json: true });
    assert.deepEqual(got, FP.rowLevelSecurity);
  });

  await t.test("hardening enables RLS on ambient_control and nothing else changes", () => {
    const got = c.sql(`select json_object_agg(n.nspname || '.' || c.relname, c.relrowsecurity)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public','private') and c.relkind = 'r'`, { db: after, json: true });
    assert.deepEqual(got, { ...FP.rowLevelSecurity, "private.ambient_control": true });
    const bodies = c.sql(`select json_object_agg(n.nspname || '.' || p.proname, md5(p.prosrc))
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','private')`,
      { db: after, json: true });
    assert.deepEqual(bodies, FP.functions, "migrations must not alter any function body");
  });

  await t.test("relay and ambient RPCs behave identically before and after", () => {
    seedRelay(c, before);
    seedRelay(c, after);
    const a = scenario(c, before);
    const b = scenario(c, after);
    assert.deepEqual(b, a);
    // Sanity: the scenario exercised the real paths.
    assert.equal(a.publishFirst.reason, "first_write");
    assert.equal(a.publishStale.reason, "stale_sequence");
    assert.equal(a.publishOtherDevice.reason, "active_other_device");
    assert.equal(a.publishTakeover.reason, "explicit_takeover");
    assert.equal(a.read.present, true);
    assert.equal(a.ambientSetOff.command_sequence, 2);
    assert.equal(a.ambientAck.reason, "acked");
    assert.equal(a.ambientAckStale.reason, "stale_command");
    assert.equal(a.provisionValid, "transport_devices_capability_check");
  });

  await t.test("API roles cannot reach private tables directly", () => {
    for (const db of [before, after]) for (const role of ["anon", "authenticated"]) {
      for (const table of ["private.ambient_control", "private.current_playback", "private.transport_devices"]) {
        assert.match(c.asError(role, `select count(*) from ${table};`, { db, sub: OWNER }) || "", /permission denied/, `${role} ${table}`);
      }
    }
  });

  await t.test("defence in depth: even with an accidental grant, RLS now hides ambient_control", () => {
    const leak = `grant usage on schema private to anon; grant select on private.ambient_control to anon;`;
    c.sql(leak, { db: before });
    c.sql(leak, { db: after });
    assert.equal(c.as("anon", "select count(*) from private.ambient_control;", { db: before }), "1", "pre-hardening: exposed");
    assert.equal(c.as("anon", "select count(*) from private.ambient_control;", { db: after }), "0", "post-hardening: hidden");
    const undo = `revoke select on private.ambient_control from anon; revoke usage on schema private from anon;`;
    c.sql(undo, { db: before });
    c.sql(undo, { db: after });
  });

  await t.test("legacy trigger functions keep behaving with a pinned search_path", () => {
    const cfg = c.sql(`select json_object_agg(proname, proconfig) from pg_proc where proname in ('touch_updated_at','stamp_status_change')`,
      { db: after, json: true });
    assert.deepEqual(cfg, { touch_updated_at: ['search_path=""'], stamp_status_change: ['search_path=""'] });
    for (const db of [before, after]) {
      const r = c.sql(`
        insert into public.concerts(owner_id, event_date, updated_at) values (${lit(OWNER)}, '2027-01-01', '2000-01-01');
        update public.concerts set status = 'planned';
        select json_build_object('planned', planned_at is not null, 'touched', updated_at > '2001-01-01') from public.concerts;`,
        { db, json: true });
      assert.deepEqual(r, { planned: true, touched: true });
    }
  });

  await t.test("migrations are re-runnable", () => {
    assert.equal(c.sqlError(readFileSync(path.join(REPO_ROOT, "supabase/migrations/20261206090000_lde1a_harden_ambient_control_rls.sql"), "utf8"), { db: after }), null);
    assert.equal(c.sqlError(readFileSync(path.join(REPO_ROOT, "supabase/migrations/20261206090100_lde1a_legacy_trigger_search_path.sql"), "utf8"), { db: after }), null);
  });
});
