// Production deployment check (supabase/ops/lde-deploy-verify.sql): it is
// read-only, detects each deployment stage, passes on a correct deployment
// and fails on the posture regressions it exists to catch.
// Synthetic data only, throwaway cluster.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, listMigrations, lit } from "./pg-harness.mjs";

const skip = skipUnlessPostgres();
const RAW = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-deploy-verify.sql"), "utf8");
// Production must be PostgreSQL 17; test clusters may be 16 (CI image). Only
// that one threshold is relaxed here, and the substitution must happen once.
assert.equal(RAW.split("server_version_num')::int >= 170000").length, 2);
const VERIFY = RAW.replace("server_version_num')::int >= 170000", "server_version_num')::int >= 160000");

test("LDE production deployment check", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("deploy");
  c.bootstrap(db, { migrations: false });
  c.sql(`insert into auth.users(id) values ('00000000-0000-4000-8000-0000000000d1');
    insert into private.transport_devices(label, secret_hash, capability, owner_id)
    values ('phone', 'synthetic-hash', 'write', '00000000-0000-4000-8000-0000000000d1');`, { db });
  const run = () => c.sql(`begin transaction read only;\n${VERIFY}\ncommit;`, { db, json: true });
  const failing = (r) => r.checks.filter((x) => x.ok === false).map((x) => x.id);
  const migrations = listMigrations();

  await t.test("the deployment is exactly three migrations", () => {
    assert.deepEqual(migrations.map((m) => path.basename(m)), [
      "20261206090000_lde1a_harden_ambient_control_rls.sql",
      "20261206090100_lde1a_legacy_trigger_search_path.sql",
      "20261206100000_lde1b_listening_vault.sql"]);
  });

  await t.test("baseline (production today): stage baseline, invariants pass, steps pending", () => {
    const r = run();
    assert.equal(r.stage, "baseline");
    assert.equal(r.ok, true, JSON.stringify(failing(r)));
    assert.ok(r.checks.filter((x) => x.step > 0).every((x) => x.pending === true));
  });

  for (const [i, want] of [[0, "step1"], [1, "step2"], [2, "step3"]]) {
    await t.test(`after migration ${i + 1}: stage ${want}, every applicable check passes`, () => {
      c.loadFile(path.relative(REPO_ROOT, migrations[i]), db);
      const r = run();
      assert.equal(r.stage, want);
      assert.equal(r.ok, true, JSON.stringify(failing(r)));
    });
  }

  await t.test("detects posture regressions after deployment (each inside a rolled-back transaction)", () => {
    const broken = [
      ["grant usage on schema lde to anon", "lde_schema_not_usable_by_api"],
      ["grant select on lde.observations to authenticated", "lde_no_table_grants_to_api"],
      ["grant execute on function public.lde_summary() to anon", "lde_rpcs_definer_pinned_authenticated_only"],
      ["alter function public.lde_summary() reset search_path", "lde_rpcs_definer_pinned_authenticated_only"],
      ["alter table lde.audit disable row level security", "lde_rls_on_every_table"],
      ["grant select on private.ambient_control to authenticated", "ambient_control_no_api_table_grants"],
      ["grant execute on function public.read_playback(text) to authenticated", "relay_execute_anon_and_service_only"],
      ["insert into lde.owner_state(owner_id) values ('00000000-0000-4000-8000-0000000000d1'); insert into lde.builds(owner_id, matcher_version, qualifier_version, input_fingerprint, batch_ids, windows) values ('00000000-0000-4000-8000-0000000000d1', 'm0', 'q1', '\\x00', '{}', '{}')", "lde_ships_empty"],
      ["update pg_proc set prosrc = prosrc || ' ' where oid = 'public.read_playback(text)'::regprocedure", "relay_and_ambient_bodies_unchanged"],
    ];
    for (const [sql, id] of broken) {
      const r = c.sql(`begin;\n${sql};\n${VERIFY}\nrollback;`, { db, json: true });
      assert.equal(r.ok, false, sql);
      assert.ok(failing(r).includes(id), `${sql} -> ${JSON.stringify(failing(r))}`);
    }
    assert.equal(run().ok, true, "every regression was rolled back");
  });
});
