import test from "node:test";
import assert from "node:assert/strict";
import {sampleIndex,benchmark} from "./neutral-catalogue-benchmark.mjs";
const now=Date.parse("2026-12-11T12:00:00Z");
const entries={
 "2026-12-11":{checkedAt:new Date(now).toISOString(),candidates:Array.from({length:8},(_,i)=>({concertId:String(i+1)}))},
 "2027-01-01":{checkedAt:"2026-12-01T00:00:00Z",candidates:[{concertId:"1"},{concertId:"9"}]},
 "2028-06-11":{checkedAt:new Date(now).toISOString(),candidates:[{concertId:"10"},{concertId:"oops"}]}
};
test("full horizon index report is aggregate, deduplicated and bounded",()=>{
 const r=sampleIndex(entries,"2026-12-11","2028-06-11",now);
 assert.equal(r.counts.days,549);assert.equal(r.counts.missing,546);
 assert.equal(r.counts.stale,1);assert.equal(r.counts.uniqueCandidates,10);
 assert.equal(r.counts.malformed,1);assert.equal(r.counts.sampleCandidates,6);
 assert.equal(r.counts.sampleDays,3);
 assert.deepEqual(r.sample["2026-12-11"].candidates.map(x=>x.concertId),["1","3","5","7"]);
});
test("default benchmark cannot make requests or publish event records",async()=>{
 const r=await benchmark({entries,startDate:"2026-12-11",endDate:"2028-06-11",now,fetchImpl:()=>assert.fail("network")});
 assert.equal(r.mode,"index_only");assert.equal(r.complete,false);
 assert.equal(r.index.uniqueCandidates,10);assert.equal(r.cold,undefined);assert.equal(r.sample,undefined);
});
