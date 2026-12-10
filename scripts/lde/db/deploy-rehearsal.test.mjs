// Production deployment rehearsal: LDE.1a -> LDE.1b -> LDE.4b -> LDE.5 -> LDE.6b -> LDE.6c -> LDE.6d on the recorded
// production baseline, configured like production (postgres's search_path),
// exactly as the owner will run it (one file at a time, each one transaction),
// with supabase/ops/lde-deploy-verify.sql after every step, the relay and
// ambient remote scenario at every stage, the full rollback chain back to a
// schema identical to the baseline, and a clean re-deployment.
//
// Synthetic data only. Runs against throwaway clusters.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { OWNER, seedRelay, scenario } from "./relay-scenario.mjs";

const skip = skipUnlessPostgres();
const VERIFY = readFileSync(path.join(REPO_ROOT, "supabase/ops/lde-deploy-verify.sql"), "utf8");
const M = {
  lde1a: ["supabase/migrations/20261206090000_lde1a_harden_ambient_control_rls.sql",
    "supabase/migrations/20261206090100_lde1a_legacy_trigger_search_path.sql"],
  lde1b: ["supabase/migrations/20261206100000_lde1b_listening_vault.sql"],
  lde4b: ["supabase/migrations/20261208090000_lde4b_device_history_ingest.sql"],
  lde5: ["supabase/migrations/20261208120000_lde5_projections.sql",
    "supabase/migrations/20261208130000_lde5_coverage_report_plan.sql"],
  lde6b: ["supabase/migrations/20261209090000_lde6b_weekly_artist_series.sql"],
  lde6c: ["supabase/migrations/20261210090000_lde6c_listening_history.sql"],
  lde6d: ["supabase/migrations/20261211090000_lde6d_auto_processing.sql"],
};
const STAGES = Object.keys(M);
const ROLLBACK = {
  lde6d: "supabase/ops/lde6d-rollback.sql",
  lde6c: "supabase/ops/lde6c-rollback.sql",
  lde6b: "supabase/ops/lde6b-rollback.sql",
  lde5: "supabase/ops/lde5-rollback.sql",
  lde4b: "supabase/ops/lde4b-rollback.sql",
  lde1b: "supabase/ops/lde1b-rollback.sql",
  lde1a: "supabase/ops/lde1a-rollback.sql",
};

/** A database set up like production: shim, baseline, postgres's search_path. */
function prodLike(c, name) {
  const db = c.createDb(name);
  c.loadFile("supabase/tests/supabase_shim.sql", db);
  c.loadFile("supabase/baseline/20261206_live_schema_baseline.sql", db);
  // Production: search_path="$user", public, extensions for postgres (pg_roles.rolconfig).
  c.sql(`alter role postgres in database ${name} set search_path = "$user", public, extensions;`, { db });
  return db;
}

/** Runs the verification script in a READ ONLY transaction (it must never write). */
function verify(c, db, prefix = "") {
  const out = c.sql(`begin read only;\n${prefix}\n${VERIFY}\ncommit;`, { db });
  const rows = Object.fromEntries(out.split("\n").map((l) => { const [k, ok, ...d] = l.split("|"); return [k, { ok: ok === "t", detail: d.join("|") }]; }));
  return rows;
}

function assertAllOk(rows, stage) {
  const failing = Object.entries(rows).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.detail}`);
  assert.deepEqual(failing, [], `verify at ${stage}`);
  assert.equal(rows.stage.detail, stage);
}

const schemaDump = (c, db) => execFileSync(path.join(c.bin, "pg_dump"),
  ["-s", "-h", c.dir, "-p", c.port, "-U", "postgres", "--no-comments", db], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n").filter((l) => !/^--|^SET |^SELECT pg_catalog\.set_config|^\\(un)?restrict /.test(l)).join("\n").trim();

const dbBytes = (c, db) => Number(c.sql(`select pg_database_size(current_database());`, { db }));

test("LDE production deployment rehearsal", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());

  const prod = prodLike(c, "prod");
  seedRelay(c, prod);
  const reference = prodLike(c, "reference");   // untouched baseline, for the final comparison
  seedRelay(c, reference);
  const relayRef = prodLike(c, "relay_ref");
  seedRelay(c, relayRef);
  const expectedRelay = scenario(c, relayRef);

  await t.test("preflight: the baseline passes every check (as production does today)", () => {
    assertAllOk(verify(c, prod), "baseline");
  });

  await t.test("the verification script is read-only", () => {
    // Already run inside BEGIN READ ONLY above; any write would have raised 25006.
    assert.match(c.sqlError(`begin read only; create table public.x(i int); commit;`, { db: prod }) || "", /read-only transaction/);
  });

  const sizes = { baseline: dbBytes(c, prod) };
  const relayAt = {};
  let lde5Dump = null;   // the schema as deployed at LDE.5, for the LDE.6b rollback comparison
  let lde6bDump = null;  // ... at LDE.6b, for the LDE.6c rollback comparison
  let lde6cDump = null;  // ... at LDE.6c, for the LDE.6d rollback comparison

  for (const stage of STAGES) {
    await t.test(`deploy ${stage}: applies cleanly, verifies, relay unchanged`, () => {
      for (const f of M[stage]) c.loadFile(f, prod);
      assertAllOk(verify(c, prod), stage);
      sizes[stage] = dbBytes(c, prod);
      if (stage === "lde5") lde5Dump = schemaDump(c, prod);
      if (stage === "lde6b") lde6bDump = schemaDump(c, prod);
      if (stage === "lde6c") lde6cDump = schemaDump(c, prod);
      // The relay and ambient remote behave exactly as on the baseline, on a
      // fresh database at this stage (same seed, same calls).
      const name = `relay_${stage}`;
      const db = prodLike(c, name);
      for (const s of STAGES) { for (const f of M[s]) c.loadFile(f, db); if (s === stage) break; }
      seedRelay(c, db);
      relayAt[stage] = scenario(c, db);
      assert.deepEqual(relayAt[stage], expectedRelay, `relay at ${stage}`);
    });
  }

  await t.test("capacity: the empty vault adds well under 2 MB", () => {
    const added = (sizes.lde6d - sizes.baseline) / 1048576;
    assert.ok(added < 2, `added ${added.toFixed(2)} MB`);
    const cap = c.sql(readFileSync(path.join(REPO_ROOT, "supabase/ops/capacity-check.sql"), "utf8"), { db: prod, json: true });
    assert.equal(cap.status, "ok");
  });

  await t.test("activation stays off after deployment: ingestion disabled, devices cannot upload", () => {
    const a = (sql) => c.as("authenticated", sql, { db: prod, sub: OWNER, json: true });
    const devices = a(`select public.lde_device_list();`);
    assert.equal(devices.ingest_enabled, false);
    assert.equal((devices.devices || []).length, 0);
    const err = c.asError("anon", `select public.lde_device_upload('00000000-0000-4000-8000-000000000001', ${lit("ab".repeat(32))}, '[]'::jsonb);`, { db: prod }) || "";
    assert.match(err, /lde_device_unauthorized/);
    assert.equal(verify(c, prod).lde4b_ingestion_disabled.ok, true);
  });

  await t.test("automatic processing stays off after deployment: no job, no owner enabled, a tick does nothing", () => {
    const rows = verify(c, prod);
    assert.match(rows.lde6d_auto_schedule.detail, /cron job: (pg_cron not installed|none);/);
    assert.match(rows.lde6d_auto_schedule.detail, /owners enabled: 0; halted: 0/);
    c.sql(`call lde.auto_tick(0);`, { db: prod });
    assert.equal(Number(c.sql(`select count(*) from lde.auto_state`, { db: prod })), 0);
    assert.equal(Number(c.sql(`select count(*) from lde.builds`, { db: prod })), 0);
  });

  await t.test("a migration that fails part-way leaves nothing behind (one transaction)", () => {
    const db = prodLike(c, "partial");
    for (const f of [...M.lde1a, ...M.lde1b]) c.loadFile(f, db);
    // Force a failure deep inside LDE.4b: the name of a table it creates already exists.
    c.sql(`create table lde.pairing_codes(x int);`, { db });
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde4b[0]), "utf8"), { db }));
    c.sql(`drop table lde.pairing_codes;`, { db });
    assertAllOk(verify(c, db), "lde1b");
    // ... and it then applies cleanly.
    c.loadFile(M.lde4b[0], db);
    assertAllOk(verify(c, db), "lde4b");
  });

  await t.test("the verification catches unsafe states", () => {
    const broken = {
      "lde_no_table_grants_to_api_roles": "grant select on lde.observations to anon;",
      "lde_schema_not_api_accessible": "grant usage on schema lde to authenticated;",
      "lde_rpc_permissions": "grant execute on function public.lde_device_upload(uuid, text, jsonb) to authenticated;",
      "lde_internal_functions_not_executable": "grant execute on function lde._pairing_norm(text) to anon;",
      "lde_tables_rls_and_policies": "alter table lde.ingest_devices disable row level security;",
      "lde4b_ingestion_disabled": `insert into lde.owner_state(owner_id, device_ingest_enabled) values (${lit(OWNER)}, true)
        on conflict (owner_id) do update set device_ingest_enabled = true;`,
      "relay_function_bodies_unchanged": `create or replace function public.touch_updated_at() returns trigger language plpgsql as $$ begin return new; end $$;`,
      "relay_execute_grants_unchanged": "grant execute on function public.read_playback(text) to authenticated;",
      "public_relations_unchanged": "create view public.lde_leak as select 1 as x;",
      "lde_rpcs_definer_pinned_search_path": "alter function public.lde_summary() reset search_path;",
      "private_schema_not_api_accessible": "grant usage on schema private to anon;",
      "lde1a_ambient_control_rls": "alter table private.ambient_control disable row level security;",
      "lde5_build_gc_frees_projections": `create or replace function lde._drop_build_partitions(bid bigint) returns void
        language plpgsql set search_path = pg_catalog, pg_temp as $$ begin null; end $$;`,
      // LDE.5 applied without its follow-up (the finalize body of 20261208120000).
      "lde5_coverage_report_bounded": `create or replace function lde._proj_step_finalize(pr lde.proj_runs) returns jsonb
        language plpgsql set search_path = pg_catalog, pg_temp as $$ begin return null; end $$;`,
      // LDE.6b half-applied: new runs would not get a weekly partition.
      "lde6b_weekly_series": `create or replace function lde._proj_tables() returns text[]
        language sql immutable set search_path = pg_catalog, pg_temp as $$ select array['proj_day'] $$;`,
      // LDE.6c half-applied: the RPC without its helper.
      "lde6c_listening_history": "drop function lde._history_q1(lde.source_kind, integer, integer, smallint) cascade;",
      // LDE.6d: the tick must run as its caller (the job owner), never as definer.
      "lde6d_auto_processing": "alter procedure lde.auto_tick(integer) security definer;",
    };
    for (const [check, sql] of Object.entries(broken)) {
      // Break, verify (in the same transaction, so the change is visible), roll back.
      const out = c.sql(`begin;\n${sql}\n${VERIFY}\nrollback;`, { db: prod });
      const row = out.split("\n").find((l) => l.startsWith(`${check}|`));
      assert.ok(row && row.split("|")[1] === "f", `${check} must fail after: ${sql}`);
      assert.ok(out.startsWith("ALL|f|"), check);
    }
    assertAllOk(verify(c, prod), "lde6d");
  });

  await t.test("rollback chain: 6d -> 6c -> 6b -> 5 -> 4b -> 1b -> 1a returns exactly to the baseline schema", () => {
    c.loadFile(ROLLBACK.lde6d, prod);
    assertAllOk(verify(c, prod), "lde6c");
    assert.equal(schemaDump(c, prod), lde6cDump, "LDE.6d rollback: schema identical to LDE.6c as deployed");
    c.loadFile(ROLLBACK.lde6c, prod);
    assertAllOk(verify(c, prod), "lde6b");
    assert.equal(schemaDump(c, prod), lde6bDump, "LDE.6c rollback: schema identical to LDE.6b as deployed");
    c.loadFile(ROLLBACK.lde6b, prod);
    assertAllOk(verify(c, prod), "lde5");
    assert.equal(schemaDump(c, prod), lde5Dump, "LDE.6b rollback: schema identical to LDE.5 as deployed");
    c.loadFile(ROLLBACK.lde5, prod);
    assertAllOk(verify(c, prod), "lde4b");
    c.loadFile(ROLLBACK.lde4b, prod);
    assertAllOk(verify(c, prod), "lde1b");
    c.loadFile(ROLLBACK.lde1b, prod);
    assertAllOk(verify(c, prod), "lde1a");
    c.loadFile(ROLLBACK.lde1a, prod);
    assertAllOk(verify(c, prod), "baseline");
    assert.equal(schemaDump(c, prod), schemaDump(c, reference), "schema identical to the untouched baseline");
  });

  await t.test("re-deployment after a full rollback works", () => {
    for (const s of STAGES) for (const f of M[s]) c.loadFile(f, prod);
    assertAllOk(verify(c, prod), "lde6d");
  });

  await t.test("re-running an applied migration is refused without damage", () => {
    // The owner pastes LDE.1b a second time by mistake: it fails and changes nothing.
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde1b[0]), "utf8"), { db: prod }));
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde5[0]), "utf8"), { db: prod }));
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde6b[0]), "utf8"), { db: prod }));
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde6c[0]), "utf8"), { db: prod }));
    assert.ok(c.sqlError(readFileSync(path.join(REPO_ROOT, M.lde6d[0]), "utf8"), { db: prod }));
    assertAllOk(verify(c, prod), "lde6d");
    // The LDE.5 follow-up only replaces function bodies: running it again is harmless.
    c.loadFile(M.lde5[1], prod);
    assertAllOk(verify(c, prod), "lde6d");
  });
});
