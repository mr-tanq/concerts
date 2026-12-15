// LDE.1a — the capacity check is read-only, classifies size correctly and
// reports names/sizes only.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Cluster, REPO_ROOT, skipUnlessPostgres } from "./pg-harness.mjs";

const skip = skipUnlessPostgres();
const SQL = readFileSync(path.join(REPO_ROOT, "supabase/ops/capacity-check.sql"), "utf8");

test("LDE.1a capacity check", { skip }, async (t) => {
  const c = new Cluster();
  t.after(() => c.stop());
  const db = c.createDb("cap");
  c.bootstrap(db);

  await t.test("runs inside a READ ONLY transaction and reports ok on a small database", () => {
    const r = c.sql(`begin transaction read only;\n${SQL}\ncommit;`, { db, json: true });
    assert.equal(r.status, "ok");
    assert.ok(r.database_mb > 0 && r.database_mb < 300);
    assert.deepEqual(r.thresholds, { warn_mb: 300, stop_mb: 400, critical_mb: 425, plan_limit_mb: 500 });
    assert.ok(r.largest.length > 0 && r.largest.every((x) => typeof x.relation === "string" && typeof x.mb === "number"));
    assert.ok("private" in r.schemas);
  });

  await t.test("server matches policy and honors stricter local limits", () => {
    for (const [setting,expected] of [["",400],["350",350],["500",400]]) {
      const cap=c.sql(`begin; set local lde.capacity_stop_mb='${setting}'; select lde._capacity(); rollback;`,{db,json:true});
      assert.deepEqual([cap.warn_mb,cap.stop_mb,cap.critical_mb],[300,expected,425]);
    }
  });

  await t.test("classification boundaries", () => {
    // Re-evaluate the CASE with a substituted size to test the thresholds.
    for (const [mb, want] of [[299, "ok"], [300, "warn"], [350, "warn"], [399, "warn"], [400, "stop"], [424, "stop"], [425, "critical"]]) {
      const got = c.sql(SQL.replace("select pg_database_size(current_database()) as bytes", `select ${mb}::bigint * 1048576 as bytes`), { db, json: true });
      assert.equal(got.status, want, `${mb} MB`);
    }
  });
});
