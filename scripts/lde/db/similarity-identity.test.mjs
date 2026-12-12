// S6 identity resolution: synthetic names, stubbed provider transport.
// Covers ambiguous names, incorrect popular matches, contradictions,
// provider failures and backoff, the per-tick request budget, cache
// preservation, re-evaluation of old ambiguous attempts, roles and rollback.
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const A = "00000000-0000-4000-8000-0000000000a6";
const MB = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const API_ROLES = ["anon", "authenticated", "service_role"];

// One stub transport: replies by (source, stage, value); every call is logged.
const STUB = `
create table public.s6_stub(source text,stage text,value text,reply jsonb,primary key(source,stage,value));
create table public.s6_calls(n serial primary key,source text,stage text,value text);
create or replace function lde._similarity_fetch(p_source text,p_stage text,p_value text) returns jsonb language plpgsql as $$
begin
  insert into public.s6_calls(source,stage,value) values(p_source,p_stage,p_value);
  return coalesce((select reply from public.s6_stub where source=p_source and stage=p_stage and value=p_value),'{"state":"failed"}');
end $$;
revoke all on function lde._similarity_fetch(text,text,text) from public,anon,authenticated,service_role;`;

const ok = (body) => ({ state: "ok", body });
const deezer = (name, ...cands) => ok({ data: cands.map(([id, fans]) => ({ id, name, nb_fan: fans, type: "artist" })) });
const mbSearch = (...artists) => ok({ artists: artists.map(([id, name]) => ({ id, name, score: 100 })) });
const mbLinks = (id, ...deezerIds) => ok({ id, relations: deezerIds.map((d) => ({ type: "free streaming", url: { resource: `https://www.deezer.com/artist/${d}` } })) });
const related = (id, name) => ok({ data: [{ id, name }] });

function setup(name, artists) {
  const c = new Cluster();
  const db = c.createDb(name);
  c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)});`, { db });
  const o = owner(c, db, A);
  // More plays for earlier artists, so the tick's order is fixed.
  const rows = [];
  artists.forEach((artist, i) => { for (let k = 0; k < artists.length - i; k++) rows.push(row(`${name}-${artist}-${k}`, { artist, track: `Track ${k}` })); });
  o.importAll(rows);
  o.rebuild();
  c.loadFile("supabase/ops/similarity-cache-deploy.sql", db);
  c.sql(STUB, { db });
  c.loadFile("supabase/ops/similarity-refresh-core.sql", db);
  const stub = (source, stage, value, reply) => c.sql(
    `insert into public.s6_stub values (${lit(source)},${lit(stage)},${lit(String(value))},${lit(JSON.stringify(reply))}::jsonb);`, { db });
  const artistId = (n) => c.sql(`select id from lde.artists where display_name=${lit(n)};`, { db });
  const calls = () => Number(c.sql("select count(*) from public.s6_calls;", { db }));
  const tick = () => c.sql("select lde.similarity_refresh_tick(6);", { db, json: true });
  const enable = () => c.sql(`insert into lde.similarity_refresh_config(owner_id,enabled) values (${lit(A)},true)
    on conflict(owner_id) do update set enabled=true,next_tick=now();`, { db });
  /** Tick until nothing is due; every tick stays within 6 attempts and 12 requests. */
  const drain = () => {
    for (let i = 0; i < 30; i++) {
      c.sql("update lde.similarity_refresh_config set next_tick=now();", { db });
      const before = calls();
      const r = tick();
      assert.ok(r.attempted <= 6, "six attempts at most");
      assert.ok(calls() - before <= 12, "twelve provider requests per tick at most");
      assert.equal(r.requests, calls() - before, "the tick counts its own requests");
      if (r.attempted === 0) return;
    }
    assert.fail("the queue never drained");
  };
  const cache = (n, source = "deezer") => c.sql(`select row_to_json(x) from (select seed_source_id,identity_evidence,edges,fetched_at
    from lde.similarity_cache where artist_id=(select id from lde.artists where display_name=${lit(n)}) and source=${lit(source)}) x;`, { db, json: true });
  // The parts of a cache row that existed before S6 (for preservation checks).
  const core = (n, source = "deezer") => c.sql(`select row_to_json(x) from (select seed_source_id,edges,fetched_at
    from lde.similarity_cache where artist_id=(select id from lde.artists where display_name=${lit(n)}) and source=${lit(source)}) x;`, { db, json: true });
  const attempt = (n, source = "deezer") => c.sql(`select row_to_json(x) from (select state,reason,
    round(extract(epoch from next_attempt_at-now())/3600) as hours from lde.similarity_refresh_attempts
    where artist_id=(select id from lde.artists where display_name=${lit(n)}) and source=${lit(source)}) x;`, { db, json: true });
  return { c, db, stub, artistId, calls, tick, enable, drain, cache, core, attempt };
}

test("S6 resolver: evidence decides, fans only support, ambiguity is kept", { skip: skipUnlessPostgres() }, (t) => {
  const c = new Cluster(); t.after(() => c.stop());
  const db = c.createDb("s6pure"); c.bootstrap(db);
  c.loadFile("supabase/ops/similarity-cache-deploy.sql", db);
  c.sql(STUB, { db });
  c.loadFile("supabase/ops/similarity-refresh-core.sql", db);
  c.loadFile("supabase/ops/similarity-identity-s6.sql", db);
  const resolve = (name, body, mb) => c.sql(`select lde._similarity_resolve_deezer(${lit(name)},${lit(JSON.stringify(body))}::jsonb,${mb === undefined ? "null" : lit(JSON.stringify(mb)) + "::jsonb"});`, { db, json: true });
  const two = deezer("Echo Valley", [111, 900000], [222, 300]).body;

  assert.deepEqual(resolve("Echo Valley", deezer("Echo Valley").body), { state: "not_found" });
  assert.deepEqual(resolve("Echo Valley", deezer("Echo Valley", [111, 5]).body), { state: "ok", id: "111", evidence: "unique" });
  assert.deepEqual(resolve("echo  valley", deezer("Echo Valley", [111, 5]).body), { state: "ok", id: "111", evidence: "unique" }, "same name key");
  assert.deepEqual(resolve("Echo Valley", two), { state: "needs_evidence" });
  // Incorrect popular match: MusicBrainz links the less followed artist.
  assert.deepEqual(resolve("Echo Valley", two, { state: "ok", links: ["222"] }), { state: "ok", id: "222", evidence: "musicbrainz" });
  // Contradiction: MusicBrainz links an artist that is not a candidate; fans cannot override.
  assert.deepEqual(resolve("Echo Valley", two, { state: "ok", links: ["999"] }), { state: "ambiguous", reason: "musicbrainz_contradicts" });
  assert.deepEqual(resolve("Echo Valley", two, { state: "ok", links: ["111", "222"] }), { state: "ambiguous", reason: "musicbrainz_multiple" });
  // Several MusicBrainz artists share the name: dominance is not enough.
  assert.deepEqual(resolve("Echo Valley", two, { state: "ambiguous" }), { state: "ambiguous", reason: "musicbrainz_ambiguous" });
  // No MusicBrainz identity, or one without Deezer links: dominance supports a choice.
  assert.deepEqual(resolve("Echo Valley", two, { state: "not_found" }), { state: "ok", id: "111", evidence: "fan_dominance" });
  assert.deepEqual(resolve("Echo Valley", two, { state: "ok", links: [] }), { state: "ok", id: "111", evidence: "fan_dominance" });
  // ...but only with a clear margin and a real audience.
  assert.deepEqual(resolve("Echo Valley", deezer("Echo Valley", [111, 9000], [222, 2000]).body, { state: "not_found" }), { state: "ambiguous", reason: "fans_insufficient" });
  assert.deepEqual(resolve("Echo Valley", deezer("Echo Valley", [111, 900], [222, 0]).body, { state: "not_found" }), { state: "ambiguous", reason: "fans_insufficient" });
  assert.deepEqual(resolve("Echo Valley", deezer("Echo Valley", [111, 5000], [222, 5000]).body, { state: "not_found" }), { state: "ambiguous", reason: "fans_insufficient" }, "a tie is never decided");
  assert.deepEqual(resolve("Echo Valley", { data: [{ id: 111, name: "Echo Valley", nb_fan: 90000 }, { id: 222, name: "Echo Valley" }] }, { state: "not_found" }), { state: "ambiguous", reason: "fans_unknown" });
  assert.deepEqual(resolve("Echo Valley", { data: [{ id: 111, name: "Echo Valley", nb_fan: 90000 }, { id: 222, name: "Echo Valley", nb_fan: "lots" }] }, { state: "not_found" }), { state: "ambiguous", reason: "fans_unknown" });
  // Provider trouble decides nothing.
  for (const mb of [{ state: "failed" }, { state: "pause" }, { state: "ok" }, { state: "weird" }])
    assert.deepEqual(resolve("Echo Valley", two, mb), { state: "failed", reason: "evidence_unavailable" }, JSON.stringify(mb));
  // A repeated Deezer ID counts once; other names and malformed IDs are ignored.
  assert.deepEqual(resolve("Echo Valley", { data: [{ id: 111, name: "Echo Valley", nb_fan: 1 }, { id: 111, name: "Echo Valley", nb_fan: 1 }, { id: 333, name: "Echo Valley Tribute", nb_fan: 1e6 }, { id: "x1", name: "Echo Valley", nb_fan: 1e6 }] }), { state: "ok", id: "111", evidence: "unique" });
  assert.deepEqual(resolve("Echo Valley", { error: {} }), { state: "failed" });

  const links = (mbid, body) => c.sql(`select to_json(lde._similarity_deezer_links(${lit(mbid)},${lit(JSON.stringify(body))}::jsonb));`, { db, json: true });
  assert.deepEqual(links(MB(1), mbLinks(MB(1), 222, 7).body), ["222", "7"]);
  assert.deepEqual(links(MB(1), { id: MB(1), relations: [
    { url: { resource: "https://www.deezer.com/en/artist/44" } }, { url: { resource: "https://deezer.com/artist/45/" } },
    { url: { resource: "https://www.deezer.com/artist/46" }, ended: true }, { url: { resource: "https://open.spotify.com/artist/x" } },
    { url: { resource: "https://www.deezer.com/album/47" } }, { url: { resource: "https://evil.example/www.deezer.com/artist/48" } }, "junk"] }), ["44", "45"]);
  assert.deepEqual(links(MB(1), { id: MB(1) }), []);
  assert.equal(links(MB(1), mbLinks(MB(2), 222).body), null, "a body for another artist is not evidence");

  for (const fn of ["lde._similarity_resolve_deezer(text,jsonb,jsonb)", "lde._similarity_deezer_links(text,jsonb)", "lde.similarity_refresh_tick(integer)"])
    for (const role of API_ROLES) assert.equal(c.sql(`select has_function_privilege(${lit(role)},${lit(fn)},'EXECUTE');`, { db }), "f", `${role} ${fn}`);
});

test("S6 tick: verified identities, kept ambiguity, preserved cache, re-evaluation and rollback", { skip: skipUnlessPostgres() }, (t) => {
  const names = ["Kept Artist", "Echo Valley", "Paper Coast", "Glass Harbour", "Quiet Field", "Close Call", "Solo Name"];
  const s = setup("s6tick", names); t.after(() => s.c.stop());
  const { c, db, stub } = s;
  // Before S6: a cached identity and an old ambiguous attempt on cooldown.
  c.sql(`insert into lde.similarity_cache(owner_id,artist_id,source,seed_source_id,fetched_at,edges)
    values (${lit(A)},${s.artistId("Kept Artist")},'deezer','808',now()-interval '3 days','[{"artist":"Old Related","source":"deezer","sourceArtistId":"809"}]');
    insert into lde.similarity_refresh_attempts(owner_id,artist_id,source,state,next_attempt_at)
    values (${lit(A)},${s.artistId("Echo Valley")},'deezer','ambiguous',now()+interval '29 days');`, { db });
  const kept = s.core("Kept Artist");

  stub("deezer", "identity", "Echo Valley", deezer("Echo Valley", [111, 900000], [222, 300]));
  stub("listenbrainz", "identity", "Echo Valley", mbSearch([MB(1), "Echo Valley"]));
  stub("musicbrainz", "links", MB(1), mbLinks(MB(1), 222));
  stub("deezer", "related", 222, related(5, "Synthetic Related"));
  stub("listenbrainz", "related", MB(1), ok({ [MB(9)]: [{ similar_artist_mbid: MB(9), similar_artist_name: "Synthetic LB" }] }));

  stub("deezer", "identity", "Paper Coast", deezer("Paper Coast", [301, 50000], [302, 10]));
  stub("listenbrainz", "identity", "Paper Coast", mbSearch([MB(2), "Paper Coast"]));
  stub("musicbrainz", "links", MB(2), mbLinks(MB(2), 999));

  stub("deezer", "identity", "Glass Harbour", deezer("Glass Harbour", [401, 50000], [402, 100]));
  stub("listenbrainz", "identity", "Glass Harbour", mbSearch());
  stub("deezer", "related", 401, related(6, "Synthetic Glass"));

  stub("deezer", "identity", "Quiet Field", deezer("Quiet Field", [501, 90000], [502, 5]));
  stub("listenbrainz", "identity", "Quiet Field", mbSearch([MB(3), "Quiet Field"], [MB(4), "Quiet Field"]));

  stub("deezer", "identity", "Close Call", deezer("Close Call", [601, 9000], [602, 2000]));
  stub("listenbrainz", "identity", "Close Call", mbSearch());

  stub("deezer", "identity", "Solo Name", deezer("Solo Name", [701, 3]));
  stub("deezer", "related", 701, related(7, "Synthetic Solo"));

  c.loadFile("supabase/ops/similarity-identity-s6.sql", db);
  // The old ambiguous attempt is due again, marked for re-evaluation.
  assert.deepEqual(s.attempt("Echo Valley"), { state: "ambiguous", reason: "s6_reevaluate", hours: 0 });
  assert.deepEqual(s.core("Kept Artist"), kept, "deploying S6 leaves cached identities as they were");
  assert.equal(s.cache("Kept Artist").identity_evidence, null, "rows from before S6 carry no evidence label");
  const listensBefore = c.sql("select count(*) from lde.listens;", { db });

  s.enable();
  s.drain();

  // Incorrect popular match avoided: MusicBrainz verified the less followed artist.
  assert.equal(s.cache("Echo Valley").seed_source_id, "222");
  assert.equal(s.cache("Echo Valley").identity_evidence, "musicbrainz");
  assert.equal(s.cache("Echo Valley", "listenbrainz").identity_evidence, "unique");
  assert.equal(s.attempt("Echo Valley"), null, "a resolved attempt is cleared");
  // Contradiction and shared names stay ambiguous, with their reason and cooldown.
  assert.deepEqual(s.attempt("Paper Coast"), { state: "ambiguous", reason: "musicbrainz_contradicts", hours: 720 });
  assert.deepEqual(s.attempt("Quiet Field"), { state: "ambiguous", reason: "musicbrainz_ambiguous", hours: 720 });
  assert.deepEqual(s.attempt("Close Call"), { state: "ambiguous", reason: "fans_insufficient", hours: 720 });
  assert.equal(s.cache("Paper Coast"), null);
  assert.equal(s.cache("Quiet Field"), null);
  // Dominance with no MusicBrainz identity; a unique name needs no evidence.
  assert.equal(s.cache("Glass Harbour").seed_source_id, "401");
  assert.equal(s.cache("Glass Harbour").identity_evidence, "fan_dominance");
  assert.equal(s.cache("Solo Name").identity_evidence, "unique");
  assert.equal(c.sql("select count(*) from public.s6_calls where value='Solo Name' and source<>'deezer';", { db }), "1", "a unique Deezer name asks MusicBrainz nothing extra");
  // Preserved: the old cache row, untouched and never re-fetched.
  assert.deepEqual(s.core("Kept Artist"), kept);
  assert.equal(c.sql("select count(*) from public.s6_calls where source='deezer' and value in ('Kept Artist','808');", { db }), "0");
  assert.equal(c.sql("select count(*) from lde.listens;", { db }), listensBefore, "listening data is untouched");
  // The owner reads the new identities through the existing RPC.
  const read = c.as("authenticated", "select public.lde_similarity_read();", { db, sub: A, json: true });
  assert.ok(read.some((e) => e.seed === "Echo Valley" && e.source === "deezer" && e.seedId === "222"));

  // Rollback: S4 behaviour, evidence-decided rows removed, everything else kept.
  c.loadFile("supabase/ops/similarity-identity-s6-rollback.sql", db);
  assert.equal(s.c.sql("select count(*) from information_schema.columns where table_schema='lde' and column_name in ('identity_evidence','reason');", { db }), "0");
  assert.equal(c.sql("select to_regprocedure('lde._similarity_resolve_deezer(text,jsonb,jsonb)') is null and to_regprocedure('lde._similarity_deezer_links(text,jsonb)') is null;", { db }), "t");
  assert.equal(c.sql(`select count(*) from lde.similarity_cache where artist_id in (${s.artistId("Echo Valley")},${s.artistId("Glass Harbour")}) and source='deezer';`, { db }), "0");
  assert.equal(c.sql(`select count(*) from lde.similarity_cache where artist_id in (${s.artistId("Kept Artist")},${s.artistId("Solo Name")}) and source='deezer';`, { db }), "2");
  assert.doesNotMatch(c.sql("select prosrc from pg_proc where oid='lde.similarity_refresh_tick(integer)'::regprocedure;", { db }), /budget|musicbrainz/);
  for (const role of API_ROLES) assert.equal(c.sql(`select has_function_privilege(${lit(role)},'lde.similarity_refresh_tick(integer)','EXECUTE');`, { db }), "f", role);
});

test("S6 tick: provider failures back off and decide nothing", { skip: skipUnlessPostgres() }, (t) => {
  const s = setup("s6fail", ["Low Signal", "Lost Links", "Deezer Down", "Waiting Name"]); t.after(() => s.c.stop());
  const { c, db, stub } = s;
  c.loadFile("supabase/ops/similarity-identity-s6.sql", db);
  // MusicBrainz links lookup fails (no stub): failed, retried after a day.
  stub("deezer", "identity", "Lost Links", deezer("Lost Links", [801, 70000], [802, 1]));
  stub("listenbrainz", "identity", "Lost Links", mbSearch([MB(5), "Lost Links"]));
  // Deezer identity fails outright (no stub for "Deezer Down").
  // MusicBrainz asks us to slow down: pause it for a day, decide nothing.
  stub("deezer", "identity", "Low Signal", deezer("Low Signal", [901, 70000], [902, 1]));
  stub("listenbrainz", "identity", "Low Signal", { state: "pause" });
  stub("deezer", "identity", "Waiting Name", deezer("Waiting Name", [911, 70000], [912, 1]));
  s.enable();
  s.drain();

  assert.deepEqual(s.attempt("Low Signal"), { state: "failed", reason: "evidence_unavailable", hours: 24 });
  assert.equal(s.cache("Low Signal"), null, "fans never stand in for unreachable evidence");
  assert.equal(c.sql("select listenbrainz_pause_until>now()+interval '23 hours' from lde.similarity_refresh_config;", { db }), "t");
  // While MusicBrainz is paused, no MusicBrainz request is made for later names.
  assert.deepEqual(s.attempt("Waiting Name"), { state: "failed", reason: "evidence_unavailable", hours: 24 });
  assert.equal(c.sql("select count(*) from public.s6_calls where value='Waiting Name' and source<>'deezer';", { db }), "0");
  assert.deepEqual(s.attempt("Lost Links"), { state: "failed", reason: "evidence_unavailable", hours: 24 });
  assert.deepEqual(s.attempt("Deezer Down"), { state: "failed", reason: null, hours: 24 });
  assert.equal(c.sql("select count(*) from lde.similarity_cache;", { db }), "0");

  // A Deezer pause still pauses Deezer, as before S6.
  c.sql(`update lde.similarity_refresh_attempts set next_attempt_at=now()-interval '1 minute';
    update lde.similarity_refresh_config set listenbrainz_pause_until=null;
    delete from public.s6_stub where source='deezer';
    insert into public.s6_stub values ('deezer','identity','Low Signal','{"state":"pause"}');`, { db });
  s.drain();
  assert.equal(c.sql("select deezer_pause_until>now()+interval '23 hours' from lde.similarity_refresh_config;", { db }), "t");
});
