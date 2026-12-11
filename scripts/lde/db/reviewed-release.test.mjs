import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {Cluster,skipUnlessPostgres,lit,listMigrations,REPO_ROOT} from "./pg-harness.mjs";
import {readFileSync} from "node:fs";
import path from "node:path";
import {owner,row} from "./vault-helpers.mjs";
import {O,generate} from "./scale-history.mjs";
import {reviewedReleaseSql} from "../reconciliation/generate-reviewed-release.mjs";
const A="00000000-0000-4000-8000-0000000009c1";
const B="00000000-0000-4000-8000-0000000009c2";
const base=Date.parse("2024-03-01T12:00:00Z");
const lf=(seed,seconds,track)=>row(seed,{ts:new Date(base+seconds*1000).toISOString(),
  ts_basis:"start",ms_played:null,reason_start:null,reason_end:null,skipped:null,shuffle:null,
  offline:null,private_session:null,platform:null,artist:"Synthetic Artist",track});
test("release SQL is deterministic and contains targeted engine replacements",()=>{
  const sql=reviewedReleaseSql();
  assert.equal(sql,reviewedReleaseSql());
  for(const name of ["lde._fingerprint","public.lde_build_start","public.lde_build_step","public.lde_build_activate","lde._auto_due"])
    assert.ok(sql.includes("create or replace function "+name+"("));
  assert.ok(sql.trimEnd().endsWith("commit;"));
  const generated=listMigrations().filter(f=>f.endsWith("_lde3c_reviewed_matcher.sql"));
  assert.ok(generated.length<=1);
  if(generated.length)assert.equal(readFileSync(path.join(REPO_ROOT,generated[0]),"utf8"),sql);
});
test("reviewed release: actual auto rebuild, evidence, undo, new uploads, default off and owner isolation",
  {skip:skipUnlessPostgres()}, async t=>{
  const c=new Cluster();t.after(()=>c.stop());
  const db=c.createDb("reviewed_release");c.bootstrap(db,{upTo:"20261211090000_lde6d_auto_processing.sql"});
  const q=(sql,json=false)=>c.sql(sql,{db,json});
  q("insert into auth.users(id) values ("+lit(A)+"),("+lit(B)+");");
  const a=owner(c,db,A),b=owner(c,db,B);
  a.importAll([lf("match",1,"Match"),lf("repeat1",600,"Repeat"),lf("repeat2",601,"Repeat"),
    lf("conflict",1201,"Conflict"),lf("cross",0,"Unrelated")],{source:"lastfm_export"});
  b.importAll([lf("foreign",0,"Match")],{source:"lastfm_export"});
  const oldForeign=b.rebuild();
  a.call("lde_device_ingest_set","true",lit("ENABLE COMPANION HISTORY UPLOADS"));
  const pc=a.call("lde_device_pairing_code",lit("Synthetic phone"));
  const token=randomBytes(32);
  const dev=c.as("anon","select public.lde_device_pair("+lit(pc.code)+","+lit(createHash("sha256").update(token).digest("hex"))+");",{db,json:true});
  const play=(seq,seconds,track,played=190000)=>({
    id:randomUUID(),seq,source:"spotify_android",artist:"Synthetic Artist",track,
    album:"Synthetic Album",media_id:"spotify:track:synthetic"+seq,duration_ms:200000,played_ms:played,
    start_ms:base+seconds*1000,end_ms:base+seconds*1000+played,utc_offset_min:0,end_reason:"TRACK_CHANGE",flags:0
  });
  const upload=plays=>c.as("anon","select public.lde_device_upload("+lit(dev.device_id)+"::uuid,"+
    lit(token.toString("hex"))+","+lit(JSON.stringify(plays))+"::jsonb);",{db,json:true});
  assert.equal(upload([play(1,0,"Match"),play(2,600,"Repeat"),play(3,1200,"Conflict",35000)]).accepted,3);
  const baseBuild=a.rebuild();
  const p=a.call("lde_projection_start",lit("UTC"));
  for(let i=0;i<1000;i++){
    const r=a.call("lde_projection_step",p.run_id);
    assert.ok(!r.failed,JSON.stringify(r));
    if(r.done)break;
    assert.ok(i<999);
  }
  const before=a.call("lde_stats",lit("all"));
  const active=()=>a.summary().active_build;
  const fp=()=>q("select encode(lde._fingerprint("+lit(A)+",'m0','q1'),'hex');");
  const oldFp=fp();
  q(reviewedReleaseSql());
  assert.equal(fp(),oldFp);
  assert.equal(q("select lde._reviewed_matcher("+lit(A)+")"),"m0");
  assert.deepEqual(a.call("lde_stats",lit("all")),before);
  assert.deepEqual(a.rebuild(),{noop:true,build_id:baseBuild.build_id});
  const obs=(o,src,track)=>q("select min(x.id) from lde.observations x join lde.source_tracks st on st.id=x.source_track_id "+
    "where x.owner_id="+lit(o)+" and x.source_kind="+lit(src)+" and st.track_raw="+lit(track));
  const ci=obs(A,"companion","Match"),li=obs(A,"lastfm_export","Match");
  const foreign=obs(B,"lastfm_export","Match"),rc=obs(A,"companion","Repeat"),rl=obs(A,"lastfm_export","Repeat");
  const approve=(cId,lId,build=baseBuild.build_id)=>"select lde._reviewed_pair_approve("+lit(A)+","+build+","+cId+","+lId+",'APPROVE REVIEWED LISTEN PAIR');";
  assert.match(c.sqlError(approve(ci,foreign),{db}),/lde_reviewed_invalid_pair/);
  assert.match(c.sqlError(approve(rc,rl),{db}),/lde_reviewed_invalid_pair/);
  assert.match(c.sqlError(approve(ci,li,0),{db}),/lde_reviewed_stale_build/);
  const proposal=q("select lde._reviewed_pair_list("+lit(A)+");",true);
  assert.equal(proposal.build_id,String(baseBuild.build_id));
  assert.deepEqual(proposal.pairs.map(x=>[x.companion_id,x.lastfm_id]),[[ci,li]]);
  const invalidBatch=JSON.stringify([{companion_id:ci,lastfm_id:li},{companion_id:rc,lastfm_id:rl}]);
  assert.match(c.sqlError("select lde._reviewed_pair_approve_batch("+lit(A)+","+baseBuild.build_id+","+lit(invalidBatch)+"::jsonb,'APPROVE REVIEWED LISTEN PAIR');",{db}),/lde_reviewed_invalid_pair/);
  assert.equal(q("select count(*) from lde.reviewed_play_pairs"),"0");
  const decision=q(approve(ci,li));
  assert.ok(/^[1-9][0-9]*$/.test(decision));
  assert.deepEqual(a.call("lde_stats",lit("all")),before);
  for(const role of ["anon","authenticated","service_role"]){
    assert.equal(q("select has_table_privilege("+lit(role)+",'lde.reviewed_play_pairs','select')"),"f");
    assert.equal(q("select has_function_privilege("+lit(role)+",'lde._reviewed_pair_approve(uuid,bigint,bigint,bigint,text)','execute')"),"f");
  }
  const enable=v=>q("select lde._reviewed_matcher_enable("+lit(A)+","+v+",'CHANGE REVIEWED MATCHER');");
  enable(true);
  a.call("lde_auto_configure","p_enabled=>true","p_timezone=>'UTC'","p_quiet_minutes=>0",
    "p_min_interval_minutes=>0","p_confirm=>'ENABLE AUTOMATIC PROCESSING'");
  const drain=()=>{
    for(let i=0;i<100;i++){
      q("call lde.auto_tick(0);");
      const state=q("select row_to_json(s) from lde.auto_state s where owner_id="+lit(A),true);
      assert.ok(!state?.halted,JSON.stringify(state));
      assert.equal(state?.last_error??null,null,JSON.stringify(state));
      if(state?.phase==="idle"&&!q("select lde._auto_due("+lit(A)+");"))return;
    }
    throw Error("automatic processing did not settle");
  };
  // First unit starts a staged build; old public readers still serve.
  q("call lde.auto_tick(0);");
  assert.equal(active().build_id,baseBuild.build_id);
  const stillServed=a.call("lde_stats",lit("all"));
  assert.equal(stillServed.meta.projection_hash,before.meta.projection_hash);
  assert.deepEqual(stillServed.rows,before.rows);
  assert.equal(stillServed.meta.needs_rebuild,true);
  drain();
  const merged=active();
  assert.equal(merged.matcher,"m1-reviewed");
  assert.equal(a.call("lde_auto_status").inputs_changed,false);
  assert.equal(a.call("lde_stats",lit("all")).meta.reviewed_pairs,1);
  assert.equal(merged.metrics.reviewed_pairs,1);
  assert.equal(merged.metrics.listens,baseBuild.metrics.listens-1);
  assert.equal(merged.metrics.plays_counted,baseBuild.metrics.plays_counted-1);
  assert.equal(merged.metrics.unapplied_reviewed_pairs,0);
  assert.equal(q("select count(*) from lde.listen_evidence where build_id="+merged.build_id+
    " and observation_id="+li+" and listen_id="+ci+" and role=2"),"1");
  assert.equal(q("select count(*) from lde.listens where build_id="+merged.build_id+" and id="+li),"0");
  assert.equal(q("select source_mask from lde.listens where build_id="+merged.build_id+" and id="+ci),"6");
  // A new unrelated play and full auto rebuild retain the reviewed pair.
  assert.equal(upload([play(4,7200,"New")]).accepted,1);
  drain();
  assert.equal(active().metrics.reviewed_pairs,1);
  assert.equal(active().metrics.listens,merged.metrics.listens+1);
  // A new same-recording neighbor invalidates the approval, without deleting
  // any observation. It is reported as unapplied and the old pair is split.
  assert.equal(upload([play(5,2,"Match")]).accepted,1);
  drain();
  assert.equal(active().metrics.reviewed_pairs,0);
  assert.equal(active().metrics.unapplied_reviewed_pairs,1);
  q("select lde._reviewed_pair_revoke("+lit(A)+","+decision+",'REVOKE REVIEWED LISTEN PAIR');");
  drain();
  assert.equal(active().metrics.unapplied_reviewed_pairs,0);
  enable(false);drain();
  assert.equal(active().matcher,"m0");
  assert.equal(active().metrics.listens,baseBuild.metrics.listens+2);
  assert.equal(b.summary().active_build.build_id,oldForeign.build_id);
  assert.equal(q("select count(*) from lde.observations where owner_id="+lit(A)),"10");
  assert.equal(q("select count(*) from lde.reviewed_play_pairs where owner_id="+lit(A)),"1");
});

test("reviewed release at current listening-history scale (synthetic only)",{skip:skipUnlessPostgres()},async t=>{
  const c=new Cluster();t.after(()=>c.stop());
  const db=c.createDb("reviewed_scale");c.bootstrap(db,{upTo:"20261211090000_lde6d_auto_processing.sql"});
  const q=(sql,json=false)=>c.sql(sql,{db,json});
  q("insert into auth.users(id) values ("+lit(O)+");");
  generate(c,db,{spotify:1,duplicates:0,lastfm:144557,companion:101});
  // Insert a deterministic overlap by retiming one generated Last.fm row
  // before any build exists. Synthetic fixture setup, never production SQL.
  const pair=q("with chosen as (select c.id cid,l.id lid,c.start_est ts "+
    "from lde.observations c join lde.source_tracks cs on cs.id=c.source_track_id "+
    "join lde.source_tracks ls on ls.owner_id=c.owner_id and ls.source_kind='lastfm_export' and ls.recording_id=cs.recording_id "+
    "join lateral (select x.id from lde.observations x where x.owner_id=c.owner_id and x.source_track_id=ls.id "+
    "and x.source_kind='lastfm_export' order by x.id limit 1) l on true "+
    "where c.owner_id="+lit(O)+" and c.source_kind='companion' and c.ms_played>=240000 "+
    "and not exists(select 1 from lde.observations x join lde.source_tracks st on st.id=x.source_track_id "+
    "where x.owner_id=c.owner_id and st.recording_id=cs.recording_id and x.id<>c.id "+
    "and x.source_kind in ('companion','lastfm_export') and x.t_sort between c.start_est-interval '121 seconds' and c.start_est+interval '121 seconds') "+
    "order by c.id limit 1), updated as (update lde.observations x set start_est=z.ts+interval '1 second',ts_raw=z.ts+interval '1 second' "+
    "from chosen z where x.id=z.lid returning x.id) select json_build_object('c',(select cid::text from chosen),'l',(select id::text from updated));",true);
  assert.ok(pair.c&&pair.l);
  const a=owner(c,db,O), baseline=a.rebuild();
  q(reviewedReleaseSql());
  q("select lde._reviewed_pair_approve("+lit(O)+","+baseline.build_id+","+pair.c+","+pair.l+",'APPROVE REVIEWED LISTEN PAIR');");
  q("select lde._reviewed_matcher_enable("+lit(O)+",true,'CHANGE REVIEWED MATCHER');");
  a.call("lde_auto_configure","p_enabled=>true","p_timezone=>'UTC'","p_quiet_minutes=>0",
    "p_min_interval_minutes=>0","p_confirm=>'ENABLE AUTOMATIC PROCESSING'");
  let done=false;const start=Date.now();let observedPeak=0;
  for(let i=0;i<1000;i++){
    q("call lde.auto_tick(0);");
    const state=q("select row_to_json(s) from lde.auto_state s where owner_id="+lit(O),true);
    assert.ok(!state.halted,JSON.stringify(state));
    assert.equal(state.last_error,null,JSON.stringify(state));
    if(i%10===0||state.phase==="swapping")observedPeak=Math.max(observedPeak,Number(q("select pg_database_size(current_database())")));
    if(state.phase==="idle"&&!q("select lde._auto_due("+lit(O)+");")){done=true;break;}
  }
  assert.ok(done,"production-size staged build must finish");
  const active=a.summary().active_build;
  assert.equal(active.matcher,"m1-reviewed");
  assert.equal(active.metrics.reviewed_pairs,1);
  assert.equal(active.metrics.listens,baseline.metrics.listens-1);
  assert.equal(active.metrics.plays_counted,baseline.metrics.plays_counted-1);
  assert.equal(q("select count(*) from lde.observations where owner_id="+lit(O)),"144659");
  assert.equal(a.call("lde_stats",lit("all")).meta.reviewed_pairs,1);
  assert.ok(observedPeak<350*1048576);
  t.diagnostic(JSON.stringify({syntheticObservations:144659,wallSeconds:(Date.now()-start)/1000,
    sampledPeakMb:Math.round(observedPeak/1048576),reviewedPairs:active.metrics.reviewed_pairs}));
});
