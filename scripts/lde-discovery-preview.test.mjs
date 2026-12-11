import test from "node:test";
import assert from "node:assert/strict";
import { previewPodiumCandidates } from "../js/listening-data/discovery-preview.js";

const now=Date.parse("2027-01-01T10:00:00Z");
const affinity={private:true,artists:6,meta:{build_id:1,projection_run_id:2,projection_hash:"synthetic"},items:[
  {artist:"Synthetic Álpha",score:1,plays:20},
  {artist:"Synthetic-Beta",score:0.6,plays:10},
  {artist:"Synthetic + Gamma",score:0.4,plays:4},
]};
const entry=(candidates,checkedAt="2027-01-01T09:00:00Z")=>({candidates,checkedAt});
const row=(id,rawTitle,href="/concert/"+id+"/synthetic/")=>({concertId:id,rawTitle,href});
const opts=(entries,overrides={})=>({affinity,dayCacheEntries:entries,startDate:"2027-01-02",endDate:"2027-01-04",now,...overrides});

test("private preview uses untracked catalogue names and ranks exact matches without treating candidates as verified",()=>{
  const input=opts({"2027-01-02":entry([row("1","Synthetic Alpha + Synthetic Beta"),row("2","Synthetic Alpha Tribute"),row("3","Synthetic + Gamma"),row("4","Synthetic Beta")]),"2027-01-04":entry([],"2026-12-30T00:00:00Z")});
  const before=JSON.stringify(input);
  const result=previewPodiumCandidates(input);
  assert.equal(JSON.stringify(input),before);
  assert.equal(result.private,true);
  assert.deepEqual(result.candidates.map(c=>c.id),["1","4","3"]);
  assert.deepEqual(result.candidates[0].matchedArtists,["Synthetic Álpha","Synthetic-Beta"]);
  assert.ok(result.candidates.every(c=>c.verification==="required"));
  assert.deepEqual(result.coverage,{affinityArtists:3,affinityTotal:6,affinityTruncated:true,daysAvailable:2,daysMissing:1,daysStale:1,conflictingIds:0});
  assert.equal(result.projection.hash,"synthetic");
});

test("duplicate dates and unsafe links fail closed; stale candidates stay marked",()=>{
  const result=previewPodiumCandidates(opts({
    "2027-01-02":entry([row("1","Synthetic Alpha"),row("2","Synthetic Beta"),row("3","Synthetic Alpha","https://example.invalid/concert/3/x"),row("4","Synthetic Alpha","/concert/5/x")],"2026-12-30T00:00:00Z"),
    "2027-01-03":entry([row("1","Synthetic Alpha")])
  }));
  assert.deepEqual(result.candidates.map(c=>c.id),["2"]);
  assert.equal(result.candidates[0].stale,true);
  assert.equal(result.coverage.conflictingIds,1);
});

test("invalid or absent projection and malformed dates never fabricate an empty library",()=>{
  for (const bad of [null,{...affinity,private:false},{...affinity,items:[]},{...affinity,meta:{}},{...affinity,items:[{artist:"X",score:2,plays:1}]}])
    assert.throws(()=>previewPodiumCandidates(opts({}, {affinity:bad})));
  assert.throws(()=>previewPodiumCandidates(opts({}, {startDate:"2027-02-30"})));
  const result=previewPodiumCandidates(opts({}));
  assert.equal(result.coverage.daysMissing,3);
  assert.equal(result.coverage.affinityTruncated,true);
});
