// Advisor note on lde.auto_tick (drift D-13). The linter asks for a fixed
// search_path clause on the procedure. PostgreSQL forbids COMMIT inside a
// procedure that has a SET clause, and auto_tick commits after every unit,
// so it pins search_path with set_config instead: at the start and again
// after each commit. These tests keep both facts true.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres } from "./pg-harness.mjs";

test("a SET clause would forbid the commits auto_tick needs", { skip: skipUnlessPostgres() }, (t) => {
  const c = new Cluster(); t.after(() => c.stop());
  c.sql(`create table units(n int);
    create procedure with_set() language plpgsql set search_path = pg_catalog, pg_temp as $$
    begin insert into public.units values (1); commit; end $$;
    create procedure with_set_config() language plpgsql as $$
    begin perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
      insert into public.units values (2); commit;
      perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
      insert into public.units values (3); commit; end $$;`);
  assert.match(c.sqlError("call with_set();") || "", /invalid transaction termination/);
  c.sql("call with_set_config();");
  assert.equal(c.sql("select string_agg(n::text, ',' order by n) from units;").trim(), "2,3");
});

test("auto_tick pins search_path at the start and after every commit", () => {
  const sql = readFileSync(path.join(REPO_ROOT, "supabase/migrations/20261211090000_lde6d_auto_processing.sql"), "utf8");
  const start = sql.indexOf("create procedure lde.auto_tick(");
  assert.ok(start > 0, "auto_tick is defined in the LDE.6d migration");
  const body = sql.slice(start, sql.indexOf("$$;", sql.indexOf("as $$", start)));
  assert.doesNotMatch(body.slice(0, body.indexOf("as $$")), /\bset\s+search_path\b/i, "no procedure-level SET clause");
  assert.doesNotMatch(body, /security definer/i, "runs as its caller");
  const pin = "perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);";
  const begin = body.indexOf("begin\n");
  assert.equal(body.slice(begin + 6).trimStart().indexOf(pin), 0, "pinned before anything else runs");
  const loop = body.slice(body.indexOf("  loop\n"));
  assert.equal(loop.slice(7).trimStart().indexOf(pin), 0, "re-pinned at the top of each unit, after the previous commit");
  assert.ok(loop.indexOf("commit;") > loop.indexOf(pin));
  // Revoked from public and every API role (checked as roles by auto-processing.test.mjs).
  assert.match(sql, /'procedure lde\.auto_tick\(integer\)'\] loop\s+execute format\('revoke all on %s from public', f\);\s+if roles is not null then execute format\('revoke all on %s from %s', f, roles\);/);
});
