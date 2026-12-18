// Synthetic structural regression checks; never connects to Supabase.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = f => readFileSync(new URL("../supabase/ops/" + f, import.meta.url), "utf8");
const original = read("similarity-provider-backoff-s6-1.sql")
  .split("create or replace function lde.similarity_refresh_tick")[1].split("$$")[1];
const md5 = s => createHash("md5").update(s).digest("hex");
const fragment = (sql, marker) => sql.split("$" + marker + "$")[1];

test("packed seed deployment changes only the seed totals and is exactly reversible", () => {
  const fix = read("similarity-packed-seeds.sql"), undo = read("similarity-packed-seeds-rollback.sql");
  const old = fragment(fix, "old"), next = fragment(fix, "new");
  assert.ok(old && next);
  assert.equal(original.split(old).length, 2, "one exact legacy totals fragment");
  assert.match(old, /lde\.agg_daily_artist/);
  assert.match(next, /lde\._canonical/);
  assert.match(next, /l\.build_id=c\.active_build_id/);
  assert.match(next, /r\.owner_id=c\.owner_id/);
  assert.match(next, /l\.qualification in \('qualified', 'source_asserted'\)/);
  assert.match(next, /l\.flags & \(2 \| 32\) = 0/);
  assert.match(next, /coalesce\(l\.ts_start,l\.ts_end\) at time zone 'UTC'/);
  assert.match(next, /current_date-89/);
  const updated = original.replace(old, next);
  assert.ok(fix.includes(md5(original)));
  assert.ok(fix.includes(md5(updated)));
  assert.equal(fragment(undo, "old"), next);
  assert.equal(fragment(undo, "new"), old);
  assert.equal(updated.replace(next, old), original);
  assert.ok(undo.includes(md5(updated)));
  assert.ok(undo.includes(md5(original)));
  for (const sql of [fix, undo]) {
    assert.match(sql, /pg_try_advisory_xact_lock\(hashtextextended\('lde-similarity-refresh',0\)\)/);
    assert.match(sql, /pg_get_functiondef\(target\)/);
    assert.doesNotMatch(sql, /\b(?:grant|truncate|drop table|delete from|insert into|update lde\.)\b/i);
  }
});
