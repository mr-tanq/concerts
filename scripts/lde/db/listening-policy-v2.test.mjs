import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {Cluster,skipUnlessPostgres,lit} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
import {durationEstimate} from "../../../js/listening-data/lde-adapters.js";

test("partial estimates are separate, version-bound and bounded by missing plays", () => {
  const meta = {versions:{qualifier:"q2-spotify30"},duration_estimate:{
    method:"exact-recording-mean-v1",estimated_plays:2,estimated_additional_ms:400000}};
  const row = {listens_unmeasured:5,listening_ms_measured:800000};
  assert.deepEqual(durationEstimate(meta,row),{estimatedAdditionalMs:400000,estimatedPlays:2,
    stillUnknown:3,estimatedIncludingMeasuredMs:1200000});
  assert.equal(row.listening_ms_measured,800000);
  assert.equal(durationEstimate({...meta,versions:{qualifier:"q1"}},row),null);
  assert.equal(durationEstimate(meta,{...row,listens_unmeasured:1}),null);
  assert.equal(durationEstimate(meta,{...row,listens_unmeasured:null}),null);
  assert.equal(durationEstimate({...meta,duration_estimate:{...meta.duration_estimate,estimated_additional_ms:-1}},row),null);
  assert.equal(durationEstimate({},row),null);
});

test("Spotify 30s policy: inert install, blue-green counts, unchanged matches, estimates, rollback",
  {skip:skipUnlessPostgres()}, t => {
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("policy2"); c.bootstrap(db);
  const a=randomUUID(), other=randomUUID(), o=lit(a), api=owner(c,db,a), sql=s=>c.sql(s,{db});
  sql(`insert into auth.users(id) values(${o}),(${lit(other)})`);
  const ts=offset=>new Date(Date.parse("2024-06-08T00:00:00Z")+offset*1000).toISOString();
  const lf=(track,n)=>row("last"+track+n,{track,ts:ts(n),ts_basis:"start",ms_played:null,
    reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null});
  const sp=(track,n,ms,reason=1,extra={})=>row(track+n,{track,ts:ts(n),ms_played:ms,reason_end:reason,...extra});
  api.importAll([lf("Sample",0),lf("Pair",10000),lf("Partial",20000)],{source:"lastfm_export"});
  api.importAll([sp("Sample",1000,180000),sp("Sample",2000,180000),sp("Sample",3000,180000),
    sp("Pair",10200,200000),sp("Partial",20120,120000,2,{skipped:true}),
    sp("Thirty",30000,30000,2),sp("Under",31000,29999,2),
    sp("Unknown",32000,null,2),sp("Nonmusic",33000,60000,1,{content:"podcast"})]);
  sql(`select lde._reviewed_matcher_enable(${o},true,'CHANGE REVIEWED MATCHER');
    select lde._auto_configure(${o},true,'UTC',0,0,0,'ENABLE AUTOMATIC PROCESSING');
    select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING');
    call lde.auto_tick(20000);`);
  const stats=()=>api.call("lde_stats",lit("all"));
  const old=stats();
  assert.equal(old.meta.versions.qualifier,"q1");
  assert.equal(old.meta.spotify_links,1);
  const evidence=()=>sql("select count(*) from lde.listen_evidence e join lde.owner_state s on e.build_id=s.active_build_id where e.match_rule=2");
  const oldLinks=evidence();
  c.loadFile("supabase/ops/lde-listening-policy-v2.sql",db);
  assert.equal(sql(`select lde._qualifier_version(${o})`),"q1");
  assert.equal(api.call("lde_auto_status").inputs_changed,false);
  assert.equal(stats().rows[0].plays,old.rows[0].plays);
  assert.equal(sql("select has_function_privilege('authenticated','lde._spotify_30s_configure(uuid,boolean,text)','execute')"),"f");
  assert.equal(sql("select has_function_privilege('anon','lde._duration_estimate(bigint)','execute')"),"f");
  assert.equal(sql("select has_table_privilege('authenticated','lde.reviewed_matcher_config','update')"),"f");
  assert.match(c.sqlError(`select lde._spotify_30s_configure(${o},true,'wrong')`,{db}),/confirmation_required/);
  const enable=v=>sql(`select lde._spotify_30s_configure(${o},${v},'CHANGE SPOTIFY 30S POLICY')`);
  enable(true);
  assert.equal(api.call("lde_auto_status").inputs_changed,true);
  assert.equal(stats().meta.versions.qualifier,"q1","old pair stays served until complete swap");
  sql("call lde.auto_tick(20000)");
  assert.equal(sql("select phase from lde.auto_state"),"idle");
  const next=stats();
  assert.equal(next.meta.versions.qualifier,"q2-spotify30");
  assert.equal(next.rows[0].plays,old.rows[0].plays+2);
  assert.equal(next.rows[0].listening_ms_measured,old.rows[0].listening_ms_measured);
  assert.equal(evidence(),oldLinks,"q2 is applied after strict reconciliation");
  assert.equal(next.meta.spotify_links,old.meta.spotify_links);
  assert.equal(next.meta.duration_estimate.estimated_plays,1);
  assert.equal(next.meta.duration_estimate.estimated_additional_ms,180000);
  assert.equal(sql("select count(*) from lde._canonical l join lde.owner_state s on s.active_build_id=l.build_id where l.ms_played is null and l.source_mask=1 and l.qualification='indeterminate'"),"1");
  assert.equal(sql("select count(*) from lde._canonical l join lde.owner_state s on s.active_build_id=l.build_id where l.ms_played=29999 and l.qualification='not_qualified'"),"1");
  assert.equal(api.call("lde_auto_status").inputs_changed,false);
  assert.match(owner(c,db,other).callError("lde_stats",lit("all")),/lde_projection_not_ready/);
  enable(false);
  assert.equal(stats().meta.versions.qualifier,"q2-spotify30");
  sql("call lde.auto_tick(20000)");
  assert.equal(stats().meta.versions.qualifier,"q1");
  assert.equal(stats().rows[0].plays,old.rows[0].plays);
  assert.equal(stats().meta.duration_estimate,null);
  assert.equal(evidence(),oldLinks);
});
