import test from "node:test";
import assert from "node:assert/strict";
import {fullListeningIndex,rankVaultCatalogue} from "../js/listening-data/vault-concert-ranking.js";
const today="2027-01-01";
const series={meta:{source:"lde",artistsComplete:true,backfillComplete:true},artists:{}};
for(let i=0;i<650;i++)series.artists["band "+i]={name:"Band "+i,weeks:{"2026-12-27":10}};
series.artists["late"]={name:"Synthetic Écho",weeks:{"2010-01-03":100}};
const config={discovery:{lookbackDays:180,minPlaycountToTrack:5,minScoreToShow:30},location:{homeCountry:"NL",searchCountries:["NL"],highScoreSearchCountries:["NL","BE"],highScoreThreshold:70},scoring:{weights:{directArtistMatch:40,listeningFrequency:25,listeningRecency:20,distanceBonus:5}}};
const event=(id,lineup,extra={})=>({source:"podiuminfo",sourceId:id,date:"2027-01-15",endDate:"2027-01-15",venue:"Venue "+id,city:"Utrecht",country:"NL",lineup,sourceUrl:"https://www.podiuminfo.nl/concert/"+id+"/synthetic/",checkedAt:"2027-01-01T10:00:00Z",stale:false,...extra});
const catalogue={version:1,startDate:today,endDate:"2028-07-01",generatedAt:"2027-01-01T11:00:00Z",complete:false,events:[event("1",["Band 649"]),event("2",["Synthetic Echo"]),event("3",["Band 649 Tribute"]),event("4",["Band 649"],{stale:true}),event("5",["Band 649"],{cancelled:true})]};
test("matches the complete weekly artist index beyond 500, with exact names and no stale or cancelled events",()=>{
 const r=rankVaultCatalogue({catalogue,series,config,today});
 assert.equal(r.totalArtists,651);assert.equal(r.eligibleArtists,651);
 assert.deepEqual(new Set(r.events.map(e=>e.sourceId)),new Set(["1","2"]));
 assert.equal(r.stale,1);assert.equal(r.complete,false);
 assert.equal(r.private,true);
});
test("fails closed when the complete vault series is absent; no legacy fallback",()=>{
 assert.throws(()=>fullListeningIndex({...series,meta:{...series.meta,artistsComplete:false}},today),/vault_weekly_unavailable/);
 assert.throws(()=>fullListeningIndex({...series,meta:{...series.meta,source:"snapshot"}},today),/vault_weekly_unavailable/);
});
test("matches do not mutate public or private inputs",()=>{
 const before=JSON.stringify({catalogue,series,config});
 rankVaultCatalogue({catalogue,series,config,today});
 assert.equal(JSON.stringify({catalogue,series,config}),before);
});
