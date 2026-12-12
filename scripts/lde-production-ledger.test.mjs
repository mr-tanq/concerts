// The SQL production has applied must never change in place. Each hash is
// the MD5 of the statement production recorded in
// supabase_migrations.schema_migrations (checked 2026-12-12), which equals
// the file below. A change goes in a new file; see
// docs/lde/SCHEMA_BASELINE_AND_DRIFT.md, "Production migration ledger".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

const APPLIED = {
  "supabase/migrations/20261206090000_lde1a_harden_ambient_control_rls.sql": "809368485dd442841ab1383a405f9750",
  "supabase/migrations/20261206090100_lde1a_legacy_trigger_search_path.sql": "2c12227e6f3f81e9e8b6d222ad95d601",
  "supabase/migrations/20261206100000_lde1b_listening_vault.sql": "3898dae43bed2ffd0e6f594e171e5260",
  "supabase/migrations/20261208090000_lde4b_device_history_ingest.sql": "9f7bbdaad8a11bb03e2a539774294871",
  "supabase/migrations/20261208120000_lde5_projections.sql": "38ae130ea5281b2a71e4b2d7ac819462",
  "supabase/migrations/20261208130000_lde5_coverage_report_plan.sql": "dcccc1a4ae37281b27813bb414eb2533",
  "supabase/migrations/20261209090000_lde6b_weekly_artist_series.sql": "a269923d839dcd78c7ddc1a42502f947",
  "supabase/migrations/20261210090000_lde6c_listening_history.sql": "463367e4d37f1f3b41fedfc6847323ad",
  "supabase/migrations/20261211090000_lde6d_auto_processing.sql": "7ae95d17fad7e080eaf157182829f3e5",
  "supabase/migrations/20261211090001_lde3c_reviewed_matcher.sql": "153bc209ac86b345708d4deb1c40ea38",
  "supabase/ops/similarity-cache-deploy.sql": "044a989b68ce166ee0f31183d5af86df",
  "supabase/ops/similarity-refresh-http.sql": "7e8d8ed9c5c77b071c16c80bb08f7ef5",
  "supabase/ops/similarity-refresh-core.sql": "85ac6f511566b5e05110f37c258809c2",
  "supabase/ops/similarity-hidden-deploy.sql": "f88030a546cd99d8d58f731110105bb9",
  "supabase/ops/similarity-identity-s6-http.sql": "fc6c409c256a24f525bcd94ec1eaf840",
  "supabase/ops/similarity-identity-s6.sql": "67c3bca746001d7d7d28cecd237984d8",
};

const md5 = (f) => createHash("md5").update(readFileSync(new URL("../" + f, import.meta.url))).digest("hex");

test("applied production SQL is unchanged in the repository", () => {
  for (const [file, hash] of Object.entries(APPLIED)) {
    assert.ok(existsSync(new URL("../" + file, import.meta.url)), `${file} exists`);
    assert.equal(md5(file), hash, `${file} was applied to production; make a change in a new file`);
  }
});

test("the drift record lists every applied file with its hash", () => {
  const doc = readFileSync(new URL("../docs/lde/SCHEMA_BASELINE_AND_DRIFT.md", import.meta.url), "utf8");
  for (const [file, hash] of Object.entries(APPLIED)) assert.ok(doc.includes("`" + file + "` | `" + hash + "`"), file);
});
