import test from "node:test";
import assert from "node:assert/strict";
import {selectSimilaritySeeds,exactMusicBrainzArtist,exactDeezerArtist,listenBrainzEdges,deezerEdges,reusableSimilarity} from "../js/listening-data/similarity-engine.js";
const a="11111111-1111-1111-1111-111111111111",b="22222222-2222-2222-2222-222222222222";
test("seeds combine all-time and recent artists without publishing counts",()=>{
 const series={meta:{source:"lde",artistsComplete:true,backfillComplete:true},artists:{a:{name:"A",weeks:{"2010-01-03":1000}},b:{name:"B",weeks:{"2026-12-27":20}},c:{name:"C",weeks:{"2010-01-03":500}}}};
 assert.deepEqual(selectSimilaritySeeds(series,"2027-01-01",{allTime:1,recent:1}),[{name:"A"},{name:"B"}]);
 assert.throws(()=>selectSimilaritySeeds({...series,meta:{source:"snapshot"}},"2027-01-01"));
});
test("no fuzzy first-result match and ambiguous same names fail closed",()=>{
 assert.equal(exactMusicBrainzArtist({artists:[{id:a,name:"Synthetic Band Tribute"}]},"Synthetic Band").state,"not_found");
 assert.equal(exactMusicBrainzArtist({artists:[{id:a,name:"Mono"},{id:b,name:"MONO"}]},"MONO").state,"ambiguous");
 assert.equal(exactMusicBrainzArtist({artists:[{id:a,name:"Sólstafir"}]},"Solstafir").id,a);
 assert.equal(exactDeezerArtist({data:[{id:1,name:"Mono"},{id:2,name:"Mono"}]},"Mono").state,"ambiguous");
});
test("provider edges require actual evidence, exclude seed and never invent calibrated scores",()=>{
 assert.deepEqual(listenBrainzEdges({[a]:[],[b]:[{similar_artist_mbid:b,similar_artist_name:"Synthetic B",total_listen_count:300}]},a,"Synthetic A"),[{artist:"Synthetic B",source:"listenbrainz",sourceArtistId:b,strength:null}]);
 assert.deepEqual(listenBrainzEdges({},a,"Synthetic A"),[]);
 assert.throws(()=>listenBrainzEdges({error:"unavailable"},a,"Synthetic A"));
 assert.deepEqual(deezerEdges({data:[{id:1,name:"Seed"},{id:2,name:"Related"},{id:2,name:"Related"}]},1,"Seed"),[{artist:"Related",source:"deezer",sourceArtistId:"2",strength:null}]);
});
test("successful empty cache can be reused, but errors and expired results cannot",()=>{
 const now=Date.parse("2027-01-01T10:00:00Z");
 assert.ok(reusableSimilarity({state:"ok",edges:[],fetchedAt:"2026-12-31T10:00:00Z"},now));
 assert.ok(!reusableSimilarity({state:"failed",edges:[],fetchedAt:"2026-12-31T10:00:00Z"},now));
 assert.ok(!reusableSimilarity({state:"ok",edges:[],fetchedAt:"2026-11-30T10:00:00Z"},now));
});
