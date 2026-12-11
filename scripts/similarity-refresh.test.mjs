import test from "node:test";
import assert from "node:assert/strict";
import {planRefresh,fetchEvidence,refreshPrivateSimilarity} from "./lde/similarity/refresh.mjs";
const now=()=>Date.parse("2027-01-01T10:00:00Z");
const base={seed:"Synthetic A",seedId:"1",source:"deezer",state:"ok",fetchedAt:"2026-12-31T10:00:00Z",edges:[]};
test("plan skips fresh successful empty and keeps independent source TTLs",()=>{
 assert.deepEqual(planRefresh(["Synthetic A"],[base],now()).map(j=>j.source),["listenbrainz"]);
 assert.equal(planRefresh(["Synthetic A"],[{...base,fetchedAt:"2026-11-30T10:00:00Z"}],now()).length,2);
});
test("cached identity avoids searching again, ambiguous first search never makes related query",async()=>{
 let urls=[];
 const get=async u=>{urls.push(u.pathname);return {data:[{id:2,name:"Synthetic B"}]};};
 const r=await fetchEvidence({seed:"Synthetic A",source:"deezer",old:base},get,{now});
 assert.deepEqual(urls,["/artist/1/related"]);assert.equal(r.edges[0].artist,"Synthetic B");
 urls=[];
 const a=await fetchEvidence({seed:"Synthetic A",source:"deezer"},async u=>{urls.push(u.pathname);return {data:[{id:1,name:"Synthetic A"},{id:2,name:"Synthetic A"}]};},{now});
 assert.equal(a.state,"ambiguous");assert.deepEqual(urls,["/search/artist"]);
});
test("explicit consent, failure preserves cache, no invented rows or private values in report",async()=>{
 let writes=0,reads=0;
 const store={seeds:async()=>{reads++;return ["Synthetic A"];},entries:async()=>[base],save:async()=>{writes++;}};
 await assert.rejects(refreshPrivateSimilarity({store,get:async()=>{},now}),/provider_consent_required/);
 assert.equal(reads,0);
 const report=await refreshPrivateSimilarity({store,get:async()=>{throw Error("outage");},allowProviderQueries:true,now});
 assert.equal(report.failed,1);assert.equal(writes,0);assert.ok(!JSON.stringify(report).includes("Synthetic"));
});
test("store failure halts further provider work",async()=>{
 const store={seeds:async()=>["Synthetic A"],entries:async()=>[],save:async()=>{throw Error("db_down");}};
 let calls=0;
 await assert.rejects(refreshPrivateSimilarity({store,now,allowProviderQueries:true,get:async u=>{calls++;return u.pathname.includes("search")?{data:[{id:1,name:"Synthetic A"}]}:{data:[]};}}),/db_down/);
 assert.equal(calls,2);
});
