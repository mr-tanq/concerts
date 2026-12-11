import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Cluster, skipUnlessPostgres, lit } from "./pg-harness.mjs";
import { owner, row } from "./vault-helpers.mjs";
import { calibrationSql } from "../reconciliation/calibration.mjs";
import { vaultSnapshotSql, bindVaultSnapshot, newReviewLedger, appendVaultReview, replayVaultReview } from "../reconciliation/vault-review.mjs";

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
  a.importAll([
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
  // A new committed batch makes the old m0 view stale until rebuilt.
  a.importAll([lf("new-batch",5000,"New")],{source:"lastfm_export"});
  assert.throws(()=>bindVaultSnapshot(snapshot(),A),/lde_matcher_snapshot_unavailable/);
  a.rebuild();
  assert.throws(()=>replayVaultReview(snapshot(),A,ledger),/lde_matcher_stale_ledger/);
});
