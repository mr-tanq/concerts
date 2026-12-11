import test from "node:test";
import assert from "node:assert/strict";
import {updateSimilarityCache,freshSimilarityIndex} from "../js/listening-data/similarity-cache.js";
const now=Date.parse("2027-01-01T10:00:00Z");
const base={seed:"Synthetic A",seedId:"1",source:"deezer",state:"ok",fetchedAt:"2026-12-30T10:00:00Z",
 edges:[{artist:"Synthetic B",source:"deezer",sourceArtistId:"2"}]};
const index=new Map([["synthetic a",{name:"Synthetic A",frequency:1,recency:1}]]);
test("cache is idempotent and keeps good evidence across failures and old results",()=>{
 const a=updateSimilarityCache([],base,now);
 assert.deepEqual(updateSimilarityCache(a,base,now),a);
 assert.deepEqual(updateSimilarityCache(a,{state:"failed",edges:[]},now),a);
 assert.deepEqual(updateSimilarityCache(a,{...base,fetchedAt:"2026-12-29T10:00:00Z",edges:[]},now),a);
 assert.deepEqual(updateSimilarityCache(a,{...base,fetchedAt:"2026-12-31T10:00:00Z",edges:[]},now)[0].edges,[]);
 assert.equal(a[0].edges.length,1);
});
test("private index excludes expired, unknown seeds, invalid future and fabricated provider rows",()=>{
 assert.equal(freshSimilarityIndex([base],index,now).get("synthetic b")[0].seed,"Synthetic A");
 assert.equal(freshSimilarityIndex([base],new Map(),now).size,0);
 assert.equal(freshSimilarityIndex([{...base,fetchedAt:"2026-11-30T10:00:00Z"}],index,now).size,0);
 assert.equal(freshSimilarityIndex([{...base,fetchedAt:"2027-01-02T10:00:00Z"}],index,now).size,0);
 assert.equal(freshSimilarityIndex([{...base,edges:[{artist:"Fake",source:"manual",sourceArtistId:"2"}]}],index,now).size,0);
 assert.equal(freshSimilarityIndex([base,{...base,edges:[]}],index,now).size,0);
});

test("malformed responses cannot overwrite valid evidence",()=>{
 const rows=updateSimilarityCache([],base,now);
 assert.throws(()=>updateSimilarityCache(rows,{...base,fetchedAt:"2026-12-31T10:00:00Z",edges:[{artist:"Bad",source:"manual",sourceArtistId:"2"}]},now),/invalid_similarity_edge/);
 assert.equal(rows[0].edges.length,1);
});
