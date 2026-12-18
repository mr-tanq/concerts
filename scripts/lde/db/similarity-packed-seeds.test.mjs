// Real PostgreSQL, synthetic owners only; provider calls are stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";

const apply = "supabase/ops/similarity-packed-seeds.sql";
const undo = "supabase/ops/similarity-packed-seeds-rollback.sql";
const A = "00000000-0000-4000-8000-0000000000a8";
const B = "00000000-0000-4000-8000-0000000000b8";
const time = (days, seconds=0) => new Date(Date.now() - days*86400000 + seconds*1000).toISOString();

test("similarity seeds survive actual packed rebuild, preserve ranking, ACLs and rollback", {skip:skipUnlessPostgres()}, t => {
  const c = new Cluster(); t.after(() => c.stop());
  const db = c.createDb("packedseeds"); c.bootstrap(db);
  const q = (s,json=false) => c.sql(s,{db,json});
  q(`insert into auth.users(id) values (${lit(A)}),(${lit(B)})`);
  const a = owner(c,db,A), b = owner(c,db,B);
  a.importAll([
    row("old1",{artist:"Synthetic Longtime",track:"First",ts:time(100)}),
    row("old2",{artist:"Synthetic Longtime",track:"Second",ts:time(99)}),
    row("recent",{artist:"Synthetic Recent",track:"First",ts:time(2)}),
    row("short",{artist:"Synthetic Short",track:"First",ts:time(1),ms_played:1000}),
    row("indeterminate",{artist:"Synthetic Indeterminate",track:"First",ts:time(1),ms_played:30000,reason_end:3})
  ]);
  a.importAll([row("asserted",{artist:"Synthetic Asserted",track:"First",ts:time(1),ts_basis:"start",ms_played:null,
    reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null})],{source:"lastfm_export"});
  b.importAll([row("other",{artist:"Synthetic Other Owner",track:"First",ts:time(1)})]);
  a.rebuild(); b.rebuild();
  const build = () => q(`select active_build_id from lde.owner_state where owner_id=${lit(A)}`);
  const legacy = build();
  const oldTotals = q(`select a.display_name,sum(d.plays_counted),coalesce(sum(d.plays_counted) filter(where d.day_utc>=current_date-89),0)
    from lde.agg_daily_artist d join lde.artists a on a.id=d.artist_id
    where d.build_id=${legacy} group by a.display_name having sum(d.plays_counted)>0 order by a.display_name`);
  assert.equal(oldTotals,"Synthetic Asserted|1|1\nSynthetic Longtime|2|0\nSynthetic Recent|1|1");

  c.loadFile("supabase/ops/similarity-cache-deploy.sql",db);
  q(`create function lde._similarity_fetch(p_source text,p_stage text,p_value text)
    returns jsonb language sql as $$select '{"state":"failed"}'::jsonb$$`);
  c.loadFile("supabase/ops/similarity-refresh-core.sql",db);
  c.loadFile("supabase/ops/similarity-identity-s6.sql",db);
  c.loadFile("supabase/ops/similarity-provider-backoff-s6-1.sql",db);
  q(`create table public.synthetic_calls(stage text, value text);
    create or replace function lde._similarity_fetch_backoff(p_source text,p_stage text,p_value text) returns jsonb
    language plpgsql as $$begin
      insert into public.synthetic_calls values(p_stage,p_value);
      if p_source<>'deezer' then raise exception 'unexpected provider'; end if;
      if p_stage='identity' then
        return jsonb_build_object('state','ok','body',jsonb_build_object('data',jsonb_build_array(
          jsonb_build_object('id',111,'name',p_value,'nb_fan',10000))));
      end if;
      return '{"state":"ok","body":{"data":[{"id":999,"name":"Synthetic Neighbor"}]}}';
    end$$;
    insert into lde.similarity_refresh_config(owner_id,enabled,next_tick,listenbrainz_pause_until)
      values(${lit(A)},true,now(),now()+interval '1 day')`);
  const before = q("select md5(prosrc) from pg_proc where oid='lde.similarity_refresh_tick(integer)'::regprocedure");
  const tick = () => q("select lde.similarity_refresh_tick(6)",true);
  const due = () => q(`update lde.similarity_refresh_config set next_tick=now() where owner_id=${lit(A)}`);
  // Preserve the actual legacy behavior, including the oldest/highest-count seed.
  assert.equal(tick().stored,3);
  assert.equal(q("select string_agg(value,',' order by value) from public.synthetic_calls where stage='identity'"),
    "Synthetic Asserted,Synthetic Longtime,Synthetic Recent");
  q("delete from lde.similarity_cache; delete from public.synthetic_calls");

  // Real packed rebuild through the existing automatic projection/swap path.
  q(`select lde._reviewed_matcher_enable(${lit(A)},true,'CHANGE REVIEWED MATCHER');
    select lde._deep_configure(${lit(A)},true,'CHANGE DEEP LISTENING')`);
  a.call("lde_auto_configure","p_enabled=>true","p_timezone=>'UTC'","p_quiet_minutes=>0",
    "p_min_interval_minutes=>0","p_confirm=>'ENABLE AUTOMATIC PROCESSING'");
  q("call lde.auto_tick(20000)");
  assert.equal(q(`select phase from lde.auto_state where owner_id=${lit(A)}`),"idle");
  const packed=build();
  assert.notEqual(packed,legacy);
  assert.equal(q(`select count(*) from lde.agg_daily_artist where build_id=${packed}`),"0");
  assert.ok(Number(q(`select count(*) from lde.listen_blocks where build_id=${packed}`))>0);
  due();
  assert.equal(tick().attempted,0,"old function reproduces the silent failure");
  assert.equal(q("select count(*) from public.synthetic_calls"),"0");

  const config=()=>q("select row_to_json(t) from lde.similarity_refresh_config t");
  const cfg=config();
  c.loadFile(apply,db);
  assert.equal(config(),cfg,"install does not reset provider cooldown or next tick");
  const sql=readFileSync(new URL("../../../"+apply,import.meta.url),"utf8");
  const newFragment=sql.split("$new$")[1];
  const totals=q(`select a.display_name,t.total,t.recent from (${newFragment
    .replaceAll("c.active_build_id",packed).replaceAll("c.owner_id",lit(A))}) t
    join lde.artists a on a.id=t.artist_id order by a.display_name`);
  assert.equal(totals,oldTotals,"exact counted/UTC recent totals match legacy");
  due();
  const result=tick();
  assert.equal(result.stored,3);
  assert.equal(result.requests,6);
  assert.equal(q("select string_agg(value,',' order by value) from public.synthetic_calls where stage='identity'"),
    "Synthetic Asserted,Synthetic Longtime,Synthetic Recent");
  assert.equal(q("select count(*) from lde.similarity_cache"),"3");
  const cache=q("select jsonb_agg(to_jsonb(t) order by artist_id,source) from lde.similarity_cache t");
  for (const role of ["anon","authenticated","service_role"]) {
    assert.equal(q(`select has_function_privilege(${lit(role)},'lde.similarity_refresh_tick(integer)','execute')`),"f");
  }
  const after=config();
  assert.match(c.sqlError(sql,{db}),/similarity_seed_definition_mismatch/,"re-apply refuses drift");
  c.loadFile(undo,db);
  assert.equal(q("select md5(prosrc) from pg_proc where oid='lde.similarity_refresh_tick(integer)'::regprocedure"),before);
  assert.equal(config(),after);
  assert.equal(q("select jsonb_agg(to_jsonb(t) order by artist_id,source) from lde.similarity_cache t"),cache);
});
