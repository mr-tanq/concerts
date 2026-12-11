import test from "node:test";
import assert from "node:assert/strict";
import { proposeMatches, previewReviewedMatches, MATCHER_VERSION } from "./matcher-core.mjs";
const row=(id,source,startMs,extra={})=>({
  id,source,startMs,ownerId:"synthetic-owner",recordingId:"synthetic-recording",
  committed:true,content:"music",durationMs:240_000,skipped:false,offline:false,
  privateSession:false,excluded:false,duplicateSuspect:false,
  qualification:source==="companion"?"qualified":"source_asserted",...extra
});
const c=(id,t,extra)=>row(id,"companion",t,extra);
const l=(id,t,extra)=>row(id,"lastfm_export",t,extra);
const approve=(id,companionId,lastfmId)=>({id,action:"approve",companionId,lastfmId});
const revoke=(id,approvalId)=>({id,action:"revoke",approvalId});

test("proposal is never an automatic merge; explicit approval and undo conserve evidence",()=>{
  const rows=[c("c1",1000),l("l1",3000)];
  const initial=previewReviewedMatches(rows);
  assert.equal(initial.version,MATCHER_VERSION);
  assert.equal(initial.candidates[0].category,"proposed_pair");
  assert.equal(initial.groupCount,2);
  const a=approve("a","c1","l1");
  const approved=previewReviewedMatches(rows,[a]);
  assert.equal(approved.groupCount,1);
  assert.deepEqual(approved.groups,[{primaryId:"c1",evidenceIds:["c1","l1"],approvalId:"a"}]);
  assert.deepEqual(previewReviewedMatches(rows,[a,revoke("r","a")]),initial);
  assert.deepEqual(previewReviewedMatches([...rows].reverse(),[a]),approved);
  assert.equal(rows[0].id,"c1");
});

test("genuine repeated plays are individually preserved and paired one-to-one",()=>{
  const rows=[c("c1",0),l("l1",1000),c("c2",240000),l("l2",241000)];
  assert.equal(previewReviewedMatches(rows).groupCount,4);
  const result=previewReviewedMatches(rows,[approve("a1","c1","l1"),approve("a2","c2","l2")]);
  assert.equal(result.groupCount,2);
  assert.equal(result.observationCount,4);
  assert.equal(result.reviewedPairCount,2);
  assert.deepEqual(result.groups.map(g=>g.evidenceIds),[["c1","l1"],["c2","l2"]]);
});

test("close repeats and reciprocal ambiguity are never approved",()=>{
  const rows=[c("c1",0),l("l1",1000),c("c2",4000),l("l2",5000)];
  assert.equal(proposeMatches(rows).length,4);
  assert.ok(proposeMatches(rows).every(p=>p.category==="ambiguous"));
  assert.equal(previewReviewedMatches(rows).groupCount,4);
  assert.throws(()=>previewReviewedMatches(rows,[approve("a","c1","l1")]),/lde_matcher_approval_not_eligible/);
});

test("duration cap and provisional threshold are independent of broad ambiguity window",()=>{
  assert.equal(proposeMatches([c("c",0),l("l",2001)])[0].category,"outside_proposal_window");
  assert.equal(proposeMatches([c("c",0,{durationMs:1000}),l("l",501)])[0].category,"outside_proposal_window");
  assert.equal(proposeMatches([c("c",0),l("l",120001)]).length,0);
  assert.equal(proposeMatches([c("c",0),l("l",1000),l("other",119000)])[0].category,"ambiguous");
});

test("same source, distinct recording identity, Spotify and transitive paths remain separate",()=>{
  const rows=[c("c",0),c("c2",0,{recordingId:"other"}),l("l",0),
    l("version",0,{recordingId:"remaster"}),row("s","spotify_export",0)];
  const result=previewReviewedMatches(rows,[approve("a","c","l")]);
  assert.equal(result.candidates.length,1);
  assert.equal(result.groupCount,4);
  assert.ok(result.groups.some(g=>g.primaryId==="s"&&g.evidenceIds.length===1));
  assert.equal(proposeMatches([l("l1",0),l("l2",1)]).length,0);
});

test("excluded, incomplete, untrusted or suspected observations remain untouched",()=>{
  for (const extra of [{committed:false},{content:"podcast"},{recordingId:null},
    {startMs:null},{offline:true},{privateSession:true},{skipped:true},{excluded:true},
    {duplicateSuspect:true},{offline:undefined}]) {
    const rows=[c("c",0,extra),l("l",0)];
    assert.equal(proposeMatches(rows).length,0);
    assert.equal(previewReviewedMatches(rows).groupCount,2);
  }
  for(const qualification of ["not_qualified","indeterminate",null])
    assert.equal(proposeMatches([c("c",0,{qualification}),l("l",0)])[0].category,"qualification_review");
});

test("invalid inputs and stale or duplicate approvals fail closed with code-only errors",()=>{
  const rows=[c("c",0),l("l",0)];
  const a=approve("a","c","l");
  assert.throws(()=>proposeMatches([...rows,rows[0]]),/lde_matcher_invalid_snapshot/);
  assert.throws(()=>proposeMatches([rows[0],l("l",0,{ownerId:"other"})]),/lde_matcher_mixed_owners/);
  assert.throws(()=>proposeMatches([c("c",NaN)]),/lde_matcher_invalid_time/);
  assert.throws(()=>proposeMatches([c("c",0,{durationMs:0})]),/lde_matcher_invalid_duration/);
  assert.throws(()=>previewReviewedMatches(rows,[a,a]),/lde_matcher_invalid_ledger/);
  assert.throws(()=>previewReviewedMatches(rows,[a,approve("b","c","l")]),/lde_matcher_approval_not_eligible/);
  assert.throws(()=>previewReviewedMatches(rows,[revoke("r","a")]),/lde_matcher_invalid_revocation/);
  assert.throws(()=>previewReviewedMatches([...rows,l("l2",1000)],[a]),/lde_matcher_approval_not_eligible/);
  assert.equal(previewReviewedMatches(rows,[a,revoke("r","a"),approve("b","c","l")]).reviewedPairCount,1);
});

test("generated disjoint repeat sequences conserve all evidence and are order independent",()=>{
  const rows=[],events=[];
  for(let i=0;i<200;i++){
    rows.push(c("c"+i,i*300000),l("l"+i,i*300000+(i%2001)));
    if(i%2===0)events.push(approve("a"+i,"c"+i,"l"+i));
  }
  const result=previewReviewedMatches(rows,events);
  assert.equal(result.observationCount,400);
  assert.equal(result.groupCount,300);
  assert.equal(result.reviewedPairCount,100);
  assert.deepEqual(previewReviewedMatches([...rows].reverse(),events),result);
  assert.equal(new Set(result.groups.flatMap(g=>g.evidenceIds)).size,400);
});

test("unknown source flags stay unknown and require explicit review",()=>{
  const rows=[c("c",0,{privateSession:null}),l("l",1000,{skipped:null,offline:null,privateSession:null})];
  const initial=previewReviewedMatches(rows);
  assert.equal(initial.candidates[0].category,"proposed_pair");
  assert.equal(initial.candidates[0].unknownSourceFlags,true);
  assert.equal(initial.groupCount,2);
  assert.equal(previewReviewedMatches(rows,[approve("a","c","l")]).groupCount,1);
});

test("ineligible neighbors block an apparently unique pair",()=>{
  for(const extra of [{duplicateSuspect:true},{excluded:true},{privateSession:true},{offline:true}]){
    const rows=[c("c",0),l("l",0),l("neighbor",1000,extra)];
    assert.equal(proposeMatches(rows).length,1);
    assert.equal(proposeMatches(rows)[0].category,"ambiguous");
    assert.throws(()=>previewReviewedMatches(rows,[approve("a","c","l")]),/lde_matcher_approval_not_eligible/);
  }
});
