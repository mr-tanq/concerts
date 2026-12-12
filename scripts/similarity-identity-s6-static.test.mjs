// Static checks for the prepared S6 SQL. They keep the transport change to the
// one MusicBrainz stage, and the core and rollback files safe to review.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL("../supabase/ops/" + f, import.meta.url), "utf8");
const body = (sql) => sql.slice(sql.indexOf("lde._similarity_fetch(")).trimEnd();
const s4 = read("similarity-refresh-http.sql"), s6 = read("similarity-identity-s6-http.sql");
const core = read("similarity-identity-s6.sql"), rollback = read("similarity-identity-s6-rollback.sql");
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

test("S6 transport is the S4 transport plus one MusicBrainz stage", () => {
  const branch = s6.match(/ elsif p_source='musicbrainz' and p_stage='links'[\s\S]*?params:='\{"inc":"url-rels","fmt":"json"\}';\n/);
  assert.ok(branch, "the links stage is present");
  assert.ok(branch[0].includes(`p_value ~ '${UUID}'`), "only a MusicBrainz UUID is sent");
  const without = body(s6).replace(branch[0], "").replace("create or replace function", "create function");
  assert.equal(without, body(s4), "everything else is unchanged");
});

test("S6 transport keeps hosts, spacing, timeouts and no credentials", () => {
  const hosts = new Set([...s6.matchAll(/https:\/\/([a-z0-9.-]+)\//g)].map((m) => m[1]));
  hosts.delete("github.com");
  assert.deepEqual([...hosts].sort(), ["api.deezer.com", "api.listenbrainz.org", "musicbrainz.org"]);
  assert.match(s6, /pg_sleep\(1\.1\)/);
  assert.match(s6, /CURLOPT_TIMEOUT_MS','6000'/);
  assert.match(s6, /r\.status in \(401,403,429,503\)/);
  assert.doesNotMatch(s6, /authorization|api[_-]?key|token|secret|password|bearer/i);
  assert.doesNotMatch(s6, /create extension|create schema|grant /i);
  assert.match(s6, /revoke all on function lde\._similarity_fetch\(text,text,text\) from public,anon,authenticated,service_role;/);
});

test("S6 core is private, bounded and keeps existing cache rows", () => {
  const revoke = core.match(/revoke all on function ([^;]*?) from public,anon,authenticated,service_role;/)?.[1] || "";
  for (const fn of ["_similarity_deezer_links(text,jsonb)", "_similarity_resolve_deezer(text,jsonb,jsonb)", "similarity_refresh_tick(integer)"])
    assert.ok(revoke.includes("lde." + fn), fn);
  assert.doesNotMatch(core, /\bgrant\b/i);
  assert.doesNotMatch(core, /security definer/i);
  assert.match(core, /budget constant int:=12/);
  // The only cache delete is the unchanged S4 30-day freshness rule.
  const deletes = core.match(/delete from lde\.similarity_cache[^;]*;/g) || [];
  assert.deepEqual(deletes, ["delete from lde.similarity_cache where owner_id=c.owner_id and fetched_at<=now()-interval '30 days';"]);
  assert.doesNotMatch(core, /truncate|drop table/i);
  // Only ambiguous Deezer attempts are made due again.
  const reeval = core.match(/update lde\.similarity_refresh_attempts[^;]*;/g) || [];
  assert.ok(reeval.some((u) => /source='deezer' and state='ambiguous'/.test(u)));
  assert.doesNotMatch(core, /lde\.auto_tick|cron\.(schedule|unschedule)/, "S6 does not touch processing or cron");
  assert.doesNotMatch(core, /authorization|api[_-]?key|token|password|bearer/i);
});

test("S6 rollback restores S4 and removes only S6 additions", () => {
  assert.match(rollback, /delete from lde\.similarity_cache where identity_evidence in \('musicbrainz','fan_dominance'\)/);
  assert.match(rollback, /drop function lde\._similarity_resolve_deezer/);
  assert.match(rollback, /drop function lde\._similarity_deezer_links/);
  assert.ok(rollback.includes(body(s4).replace("create function", "create or replace function").split("\n")[0]));
  assert.doesNotMatch(rollback, /musicbrainz' and p_stage='links'/);
  assert.doesNotMatch(rollback, /drop table|drop schema|drop extension|lde\.auto_tick/i);
});
