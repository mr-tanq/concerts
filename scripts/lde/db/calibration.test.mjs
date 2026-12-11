import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";
import { calibrationSql } from "../reconciliation/calibration.mjs";
import { vaultSnapshotSql, bindVaultSnapshot, newReviewLedger, appendVaultReview, replayVaultReview } from "../reconciliation/vault-review.mjs";
import { loadReviewSql, appendReviewSql } from "../reconciliation/review-ledger-sql.mjs";
import { packageReviewSql,packageReview } from "../reconciliation/package-review.mjs";

// Real concurrent psql sessions, on the harness's private Unix socket only.
function session(c,db,name){
  const child=spawn(path.join(c.bin,"psql"),["-X","-q","-At","-v","ON_ERROR_STOP=1",
    "-h",c.dir,"-p",String(c.port),"-U","postgres","-d",db],
    {env:{...process.env,PGAPPNAME:name},stdio:["pipe","pipe","pipe"]});
  let stdout="",stderr="";
  child.stdout.on("data",x=>{stdout+=x.toString();});
  child.stderr.on("data",x=>{stderr+=x.toString();});
  child.stdin.on("error",()=>{});
  const done=new Promise(resolve=>{
    child.once("error",e=>resolve({code:-1,stdout,stderr:String(e)}));
    child.once("close",code=>resolve({code,stdout,stderr}));
  });
  return {child,done};
}
async function waitFor(predicate){
  for(let i=0;i<150;i++){if(predicate())return;await delay(40);}
  assert.fail("concurrent test did not reach synchronization point");
}

const A="00000000-0000-4000-8000-0000000003c1";
const B="00000000-0000-4000-8000-0000000003c2";
const base=Date.parse("2024-03-01T12:00:00Z");
const lf=(seed,seconds,track,artist="Synthetic Artist")=>row(seed,{
  ts:new Date(base+seconds*1000).toISOString(),ts_basis:"start",ms_played:null,
  reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,
  private_session:null,platform:null,artist,track
});
test("calibration requires a UUID, never interpolates arbitrary SQL",()=>{
  for(const x of [undefined,"","' OR true --",A+";delete"]) assert.throws(()=>calibrationSql(x));
});
test("LDE.3c strict calibration is read-only and owner scoped", {skip:skipUnlessPostgres()}, async t=>{
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("calibration3c"); c.bootstrap(db);
  c.sql(`insert into auth.users(id) values (${lit(A)}),(${lit(B)});`,{db});
  const a=owner(c,db,A),b=owner(c,db,B);
  const lastfmBatch=a.importAll([
    lf("before",-600,"Boundary"),lf("match",1,"Match","SYNTHETIC ARTIST"),
    lf("repeat1",600,"Repeat"),lf("repeat2",601,"Repeat"),
    lf("conflict",1201,"Conflict"),lf("wide",1830,"Wide"),
    lf("other",3000,"Other"),lf("after",4000,"Boundary")
  ],{source:"lastfm_export"});
  b.importAll([lf("foreign",2400,"Foreign")],{source:"lastfm_export"});
  a.call("lde_device_ingest_set","true",lit("ENABLE COMPANION HISTORY UPLOADS"));
  const pc=a.call("lde_device_pairing_code",lit("Synthetic phone"));
  const token=randomBytes(32);
  const dev=c.as("anon",`select public.lde_device_pair(${lit(pc.code)},${lit(createHash("sha256").update(token).digest("hex"))});`,{db,json:true});
  const plays=[
    [0,"Match",190000],[600,"Repeat",190000],[1200,"Conflict",35000],
    [1800,"Wide",190000],[2400,"Foreign",190000],[3000,"Different",190000]
  ].map(([sec,track,played],i)=>({
    id:randomUUID(),seq:i+1,source:"spotify_android",artist:"Synthetic Artist",track,
    album:"Synthetic Album",media_id:"spotify:track:synthetic"+i,duration_ms:200000,
    played_ms:played,start_ms:base+sec*1000,end_ms:base+sec*1000+played,
    utc_offset_min:0,end_reason:"TRACK_CHANGE",flags:0
  }));
  const up=c.as("anon",`select public.lde_device_upload(${lit(dev.device_id)}::uuid,${lit(token.toString("hex"))},${lit(JSON.stringify(plays))}::jsonb);`,{db,json:true});
  assert.equal(up.accepted,6);
  a.rebuild();
  const before=c.sql("select count(*) from lde.observations",{db});
  const report=c.sql("begin read only; "+calibrationSql(A)+" commit;",{db,json:true});
  assert.equal(report.eligible_companion_in_overlap,6);
  assert.equal(report.candidate_pairs,5);
  assert.equal(report.proposed_pairs,1);
  assert.equal(report.ambiguous_pairs,2);
  assert.equal(report.qualification_review_pairs,1);
  assert.equal(report.outside_proposal_window,1);
  assert.equal(report.companion_without_candidate,2);
  assert.equal(report.within_2s,4);
  assert.equal(report.within_10_30s,1);
  assert.ok(!JSON.stringify(report).includes("Synthetic"));
  const review=c.sql("begin read only; "+calibrationSql(A,{review:true})+" commit;",{db,json:true});
  assert.equal(review.length,7);
  assert.equal(review.filter(r=>r.category==="proposed_pair").length,1);
  assert.equal(review.find(r=>r.companion_track==="Foreign").category,"no_strict_candidate");
  assert.deepEqual(c.sql(calibrationSql(A,{review:true}),{db,json:true}),review);
  assert.equal(c.sql(calibrationSql(B),{db,json:true}).candidate_pairs,0);
  assert.equal(c.sql("select count(*) from lde.observations",{db}),before);
  // B2a: use the actual imported source flags and current m0 build.
  const snapshot=()=>c.sql("begin read only; "+vaultSnapshotSql(A)+" commit;",{db,json:true});
  const snap=snapshot();
  const bound=bindVaultSnapshot(snap,A);
  const packageData=c.sql("begin read only; "+packageReviewSql(A)+" commit;",{db,json:true});
  assert.deepEqual(packageData.snapshot,snap);
  assert.ok(packageData.tracks.length>0);
  assert.ok(packageData.tracks.every(r=>r.ownerId===A));
  const aggregate=packageReview(packageData,A);
  assert.equal(aggregate.mode,"compare-only");
  assert.equal(aggregate.activation,false);
  assert.equal(aggregate.spotify.spotifyRows,0);
  assert.ok(!JSON.stringify(aggregate).includes("Synthetic"));
  assert.deepEqual(snapshot(),snap);
  assert.equal(bound.rows.length,14);
  assert.ok(bound.rows.every(r=>r.ownerId===A));
  assert.ok(bound.rows.filter(r=>r.source==="lastfm_export").every(r=>r.privateSession===null));
  assert.equal(bindVaultSnapshot({...snap,rows:[...snap.rows].reverse()},A).fingerprint,bound.fingerprint);
  assert.throws(()=>bindVaultSnapshot(snap,B),/lde_matcher_snapshot_unavailable/);
  const empty=newReviewLedger(snap,A);
  const initial=replayVaultReview(snap,A,empty);
  assert.equal(initial.groupCount,14);
  const proposed=initial.candidates.filter(p=>p.category==="proposed_pair");
  assert.equal(proposed.length,1);
  assert.equal(proposed[0].unknownSourceFlags,true);
  const pair=proposed[0];
  const ledger=appendVaultReview(snap,A,empty,{id:"a",action:"approve",companionId:pair.companionId,lastfmId:pair.lastfmId});
  assert.equal(empty.events.length,0);
  assert.equal(replayVaultReview(snap,A,JSON.parse(JSON.stringify(ledger))).groupCount,13);
  const undone=appendVaultReview(snap,A,ledger,{id:"r",action:"revoke",approvalId:"a"});
  assert.deepEqual(replayVaultReview(snap,A,undone),initial);
  assert.deepEqual(snapshot(),snap);
  assert.equal(c.sql("select count(*) from lde.observations",{db}),before);
  // B2b rehearsal: load the experimental schema only in this throwaway DB.
  c.loadFile("scripts/lde/reconciliation/review-ledger-prototype.sql",db);
  c.loadFile("scripts/lde/reconciliation/canonical-review.sql",db);
  c.loadFile("scripts/lde/reconciliation/canonical-projection-rehearsal.sql",db);
  // Complete a normal baseline run before trying reviewed history.
  const baselineRun=a.call("lde_projection_start",lit("UTC"));
  for(let i=0;i<1000;i++){
    const step=a.call("lde_projection_step",baselineRun.run_id);
    assert.ok(!step.failed,JSON.stringify(step));
    if(step.done)break;
    assert.ok(i<999,"baseline projection did not finish");
  }
  const served=a.call("lde_stats",lit("all"));
  const baselineCounts=()=>c.sql(`select jsonb_build_array(
    (select count(*) from lde.builds where owner_id=${lit(A)}),
    (select count(*) from lde.proj_runs where owner_id=${lit(A)}),
    (select count(*) from lde.audit where owner_id=${lit(A)}))`,{db,json:true});
  const baselineObjects=baselineCounts();
  const load=()=>c.sql("begin read only; "+loadReviewSql(snap,A)+" commit;",{db,json:true});
  const first=load();
  assert.equal(first.revision,"0");
  assert.deepEqual(first.ledger,empty);
  const approval={id:"db-a",action:"approve",companionId:pair.companionId,lastfmId:pair.lastfmId};
  const approveSql=appendReviewSql(snap,A,first,approval);
  const canonical=(revision="0",identityRevision="0")=>c.sql(
    `select lde._canonical_review_summary(${lit(A)}::uuid,${lit(bound.fingerprint)},${revision},${identityRevision});`,{db,json:true});
  const canonicalBefore=canonical();
  assert.equal(canonicalBefore.listens,14);
  assert.equal(canonicalBefore.evidence,14);
  assert.equal(canonicalBefore.reviewed_pairs,0);
  assert.equal(canonicalBefore.activation,false);
  const oldBuild=a.summary().active_build;
  const rehearseSql=(revision)=>`select lde._canonical_projection_rehearsal(
    ${lit(A)}::uuid,${lit(bound.fingerprint)},${revision},0,'UTC');`;
  const rehearse=(revision)=>c.sql(rehearseSql(revision),{db,json:true});
  const baseAnalytics=rehearse("0");
  assert.equal(baseAnalytics.activation,false);
  assert.equal(baseAnalytics.totals.listens,14);
  assert.equal(baseAnalytics.totals.plays,canonicalBefore.plays);
  assert.equal(baseAnalytics.projection_hash,served.meta.projection_hash);
  assert.deepEqual(baselineCounts(),baselineObjects);
  assert.deepEqual(a.call("lde_stats",lit("all")),served);
  assert.match(c.sqlError("begin; set local lde.capacity_stop_mb='1'; "+rehearseSql("0")+" rollback;",{db}),/lde_capacity_stop/);
  assert.deepEqual(baselineCounts(),baselineObjects);
  // B2c: PostgreSQL independently reproduces the adapter's snapshot/hash.
  const snapshotExpr=`lde._matcher_review_snapshot(${lit(A)}::uuid)`;
  assert.deepEqual(c.sql(`select ${snapshotExpr};`,{db,json:true}),snap);
  assert.equal(c.sql(`select lde._matcher_review_hash(${snapshotExpr});`,{db}),bound.fingerprint);
  assert.match(c.sqlError(approveSql.replace(bound.fingerprint,"0".repeat(64)),{db}),/lde_matcher_stale_ledger/);
  // Construct deliberately invalid calls directly. Do not mutate formatted
  // SQL with substring replacements: a line break between IDs can silently
  // leave the valid approval unchanged.
  const directApprovalSql=(companionId,lastfmId,revision=first.revision,eventId="invalid-attempt")=>
    `select lde._matcher_review_append(
      ${lit(A)}::uuid,${lit(bound.fingerprint)},${snap.buildId}::bigint,
      ${lit(snap.buildFingerprint)},${lit(empty.version)},${revision}::bigint,
      ${lit(eventId)},'approve',${companionId}::bigint,${lastfmId}::bigint,null);`;
  // Check all JS candidate classifications against independent SQL rules.
  for(const candidate of initial.candidates){
    const checked=c.sql(`select lde._matcher_review_candidate(${snapshotExpr},${candidate.companionId}::bigint,${candidate.lastfmId}::bigint);`,{db});
    assert.equal(checked,candidate.category==="proposed_pair"?"t":"f");
    if(candidate.category!=="proposed_pair"){
      const invalid=directApprovalSql(candidate.companionId,candidate.lastfmId);
      assert.notEqual(invalid,approveSql);
      assert.match(c.sqlError(invalid,{db}),/lde_matcher_invalid_candidate/);
    }
  }
  for(const role of ["anon","authenticated","service_role"]){
    for(const sig of ["_matcher_review_snapshot(uuid)","_matcher_review_hash(jsonb)","_matcher_review_candidate(jsonb,bigint,bigint)"])
      assert.equal(c.sql(`select has_function_privilege('${role}','lde.${sig}','execute')`,{db}),"f");
  }
  assert.equal(c.sql("select count(*) from lde.matcher_review_events",{db}),"0");
  assert.match(c.sqlError("begin; set local lde.capacity_stop_mb='1'; "+approveSql+" commit;",{db}),/lde_capacity_stop/);
  assert.equal(c.sql("select count(*) from lde.matcher_review_events",{db}),"0");
  const result=c.sql(approveSql,{db,json:true});
  const saved=load();
  assert.equal(saved.revision,result.revision);
  assert.deepEqual(saved.ledger.events,[approval]);
  assert.equal(replayVaultReview(snap,A,saved.ledger).groupCount,13);
  const mergedCanonical=canonical(saved.revision);
  assert.equal(mergedCanonical.listens,13);
  assert.equal(mergedCanonical.evidence,14);
  assert.equal(mergedCanonical.reviewed_pairs,1);
  assert.equal(mergedCanonical.plays,canonicalBefore.plays-1);
  assert.equal(mergedCanonical.measured_ms,canonicalBefore.measured_ms);
  assert.notEqual(mergedCanonical.digest,canonicalBefore.digest);
  assert.deepEqual(canonical(saved.revision),mergedCanonical);
  const mergedAnalytics=rehearse(saved.revision);
  assert.equal(mergedAnalytics.totals.plays,baseAnalytics.totals.plays-1);
  assert.equal(mergedAnalytics.totals.listens,13);
  assert.equal(mergedAnalytics.evidence,14);
  assert.equal(mergedAnalytics.reviewed_pairs,1);
  assert.equal(mergedAnalytics.totals.listening_ms_measured,baseAnalytics.totals.listening_ms_measured);
  assert.equal(mergedAnalytics.weekly_plays,mergedAnalytics.totals.plays);
  assert.equal(mergedAnalytics.wrapped_plays,mergedAnalytics.totals.plays);
  assert.equal(mergedAnalytics.affinity_plays,mergedAnalytics.totals.plays);
  assert.notEqual(mergedAnalytics.projection_hash,baseAnalytics.projection_hash);
  assert.deepEqual(rehearse(saved.revision),mergedAnalytics);
  assert.deepEqual(a.call("lde_stats",lit("all")),served);
  assert.deepEqual(baselineCounts(),baselineObjects);
  for(const role of ["anon","authenticated","service_role"])
    assert.equal(c.sql(`select has_function_privilege('${role}','lde._canonical_projection_rehearsal(uuid,text,bigint,bigint,text)','execute')`,{db}),"f");
  const evidence=c.sql(`select jsonb_agg(x.evidence_ids) from lde._canonical_review_rows(
    ${lit(A)}::uuid,${lit(bound.fingerprint)},${saved.revision},0) x where cardinality(x.evidence_ids)>1;`,{db,json:true});
  assert.deepEqual(evidence,[[Number(pair.companionId),Number(pair.lastfmId)]]);
  const allEvidence=c.sql(`select jsonb_build_array(count(*),count(distinct ev)) from lde._canonical_review_rows(
    ${lit(A)}::uuid,${lit(bound.fingerprint)},${saved.revision},0) x cross join lateral unnest(x.evidence_ids) ev;`,{db,json:true});
  assert.deepEqual(allEvidence,[14,14]);
  assert.match(c.sqlError(`select lde._canonical_review_summary(${lit(A)}::uuid,${lit(bound.fingerprint)},0,0);`,{db}),/lde_canonical_revision_conflict/);
  assert.deepEqual(a.summary().active_build,oldBuild);
  assert.match(c.sqlError(approveSql,{db}),/lde_matcher_revision_conflict/);
  assert.throws(()=>appendReviewSql(snap,A,saved,approval),/lde_matcher_invalid_ledger/);
  assert.throws(()=>appendReviewSql(snap,A,saved,{id:"' OR true",action:"revoke",approvalId:"db-a"}),/lde_matcher_invalid_persistence_input/);
  // No API role gets access to the private table or the invoker function.
  for(const role of ["anon","authenticated","service_role"]){
    assert.equal(c.sql(`select has_table_privilege('${role}','lde.matcher_review_events','select')`,{db}),"f");
    assert.equal(c.sql(`select has_function_privilege('${role}','lde._matcher_review_append(uuid,text,bigint,text,text,bigint,text,text,bigint,bigint,text)','execute')`,{db}),"f");
  }
  assert.equal(c.sql("select relrowsecurity from pg_class where oid='lde.matcher_review_events'::regclass",{db}),"t");
  assert.match(c.asError("authenticated","select * from lde.matcher_review_events;",{db,sub:B}),/permission denied/);
  const foreign=c.sql(`select id from lde.observations where owner_id=${lit(B)}`,{db});
  // Database independently rejects a foreign observation, even if a trusted
  // SQL caller bypassed the local adapter.
  const forgedCurrent=directApprovalSql(pair.companionId,foreign,saved.revision,"foreign-attempt");
  assert.match(c.sqlError(forgedCurrent,{db}),/lde_matcher_invalid_pair/);
  const reversal={id:"db-r",action:"revoke",approvalId:"db-a"};
  c.sql("begin; set local lde.capacity_stop_mb='1'; "+appendReviewSql(snap,A,saved,reversal)+" commit;",{db,json:true});
  const persistedUndo=load();
  assert.deepEqual(persistedUndo.ledger.events,[approval,reversal]);
  assert.deepEqual(replayVaultReview(snap,A,persistedUndo.ledger),initial);
  assert.deepEqual(canonical(persistedUndo.revision),canonicalBefore);
  assert.deepEqual(rehearse(persistedUndo.revision),baseAnalytics);
  assert.deepEqual(a.call("lde_stats",lit("all")),served);
  assert.deepEqual(baselineCounts(),baselineObjects);
  // Both writers start from the same ledger revision. Keep writer A's
  // transaction open until PostgreSQL confirms writer B is actually waiting.
  const raceA={...approval,id:"race-a"},raceB={...approval,id:"race-b"};
  const sqlA=appendReviewSql(snap,A,persistedUndo,raceA);
  const sqlB=appendReviewSql(snap,A,persistedUndo,raceB);
  const writerA=session(c,db,"lde-review-race-a");
  let writerB;
  try {
    writerA.child.stdin.write("begin;\nset local statement_timeout='20s';\n"+sqlA+"\n");
    await waitFor(()=>c.sql("select count(*) from pg_stat_activity where application_name='lde-review-race-a' and state='idle in transaction' and query like '%lde._matcher_review_append%'",{db})==="1");
    writerB=session(c,db,"lde-review-race-b");
    writerB.child.stdin.end("begin;\nset local statement_timeout='20s';\n"+sqlB+"\ncommit;\n");
    await waitFor(()=>c.sql("select count(*) from pg_stat_activity where application_name='lde-review-race-b' and wait_event_type='Lock' and lower(wait_event)='advisory'",{db})==="1");
    writerA.child.stdin.end("commit;\n");
    const [ra,rb]=await Promise.all([writerA.done,writerB.done]);
    assert.equal(ra.code,0,ra.stderr);
    assert.notEqual(rb.code,0);
    assert.match(rb.stderr,/lde_matcher_revision_conflict/);
  } finally {
    writerA.child.kill();
    if(writerB)writerB.child.kill();
    await Promise.all([writerA.done,...(writerB?[writerB.done]:[])]);
  }
  const afterRace=load();
  assert.deepEqual(afterRace.ledger.events,[approval,reversal,raceA]);
  assert.equal(replayVaultReview(snap,A,afterRace.ledger).groupCount,13);
  c.sql(appendReviewSql(snap,A,afterRace,{id:"race-undo",action:"revoke",approvalId:"race-a"}),{db,json:true});
  const finalReview=load();
  assert.deepEqual(replayVaultReview(snap,A,finalReview.ledger),initial);
  const nextApproval={...approval,id:"db-a2"};
  const pendingSql=appendReviewSql(snap,A,finalReview,nextApproval);
  assert.deepEqual(snapshot(),snap);
  assert.equal(c.sql("select count(*) from lde.observations",{db}),before);
  // A new committed batch makes the old m0 view stale until rebuilt.
  const newer=a.importAll([lf("new-batch",5000,"New")],{source:"lastfm_export"});
  assert.match(c.sqlError(pendingSql,{db}),/lde_matcher_stale_build/);
  assert.throws(()=>bindVaultSnapshot(snapshot(),A),/lde_matcher_snapshot_unavailable/);
  a.rebuild();
  assert.throws(()=>replayVaultReview(snapshot(),A,ledger),/lde_matcher_stale_ledger/);
  assert.match(c.sqlError(pendingSql,{db}),/lde_matcher_stale_build/);
  assert.equal(c.sql("select count(*) from lde.matcher_review_events",{db}),"4");
  a.rollbackAll(newer);
  a.rollbackAll(lastfmBatch);
  assert.equal(c.sql("select count(*) from lde.matcher_review_events",{db}),"0");
  assert.equal(c.sql(`select count(*) from lde.observations where owner_id=${lit(B)}`,{db}),"1");
  // Roll back only the rehearsal objects; the Vault and m0 remain usable.
  c.sql("drop function lde._canonical_projection_rehearsal(uuid,text,bigint,bigint,text);",{db});
  c.loadFile("scripts/lde/reconciliation/canonical-review-rollback.sql",db);
  c.loadFile("scripts/lde/reconciliation/review-ledger-prototype-rollback.sql",db);
  assert.equal(c.sql("select to_regclass('lde.matcher_review_events') is null",{db}),"t");
  assert.equal(c.sql("select to_regprocedure('lde._matcher_review_snapshot(uuid)') is null",{db}),"t");
  a.rebuild();
  b.rebuild();
});
