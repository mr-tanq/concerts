import test from "node:test";
import assert from "node:assert/strict";
import {refreshSimilarity,createProviderLookup} from "./refresh-similarity.mjs";
const now=Date.parse("2027-01-01T10:00:00Z");
test("private refresh skips recent cache, preserves failures, saves only actual success",async()=>{
 const seeds=[{key:"a",name:"Synthetic A"},{key:"b",name:"Synthetic B"}],calls=[],writes=[];
 const cache=[{seedKey:"a",source:"deezer",seedId:"1",fetchedAt:"2026-12-30T10:00:00Z"},{seedKey:"b",source:"deezer",seedId:"2",fetchedAt:"2026-11-01T10:00:00Z"}];
 const result=await refreshSimilarity({seeds,cache,now,lookup:async(n,s,id)=>{calls.push([n,s,id]);return s==="listenbrainz"?{state:"ambiguous"}:{state:"ok",seedId:"2",edges:[]};},save:async(seed,e)=>{writes.push([seed,e]);return true;}});
 assert.equal(calls.length,3);assert.equal(writes.length,1);assert.equal(writes[0][0].key,"b");
 assert.equal(calls.find(c=>c[0]==="Synthetic B"&&c[1]==="deezer")[2],"2");
 assert.deepEqual(result.providers.deezer,{reused:1,saved:1,empty:1,failed:0,ambiguous:0,notFound:0});
 assert.equal(result.providers.listenbrainz.ambiguous,2);
 assert.ok(!JSON.stringify(result).includes("Synthetic"));
});
test("lookup reuses known ID, stops provider after 429 and sends no credentials",async()=>{
 const urls=[];
 const lookup=createProviderLookup({wait:async()=>{},fetchFn:async(url,init)=>{urls.push(url.href);assert.ok(!init.headers.Authorization);return new Response(JSON.stringify({data:[]}),{status:429});}});
 await assert.rejects(lookup("Synthetic A","deezer","1"));
 await assert.rejects(lookup("Synthetic B","deezer","2"));
 assert.deepEqual(urls,["https://api.deezer.com/artist/1/related?limit=25"]);
});
