import test from "node:test";
import assert from "node:assert/strict";
import {publicSuggestionRecord,availablePrivateSuggestions,mergePrivateDeck,privatePassedRecords} from "../js/listening-data/private-concert-model.js";
const e={source:"podiuminfo",sourceId:"123",date:"2027-01-15",endDate:"2027-01-15",venue:"Venue",city:"City",country:"NL",lineup:["Public Headliner","Public Support"],artist:"PRIVATE_MATCH",match:{score:39,matchedBy:"similar",similarTo:["PRIVATE_SEED"],similaritySources:["deezer"]},sourceUrl:"https://example.invalid/event",checkedAt:"2026-12-11T00:00:00Z",stale:false};
test("an explicit copy contains only neutral public event fields, not private reasons or matched artist",()=>{
 const r=publicSuggestionRecord(e,"2026-12-12T00:00:00Z");
 assert.equal(r.id,"rec-podiuminfo-123");assert.equal(r.artist,"Public Headliner");
 assert.equal(r.match.matchedBy,"manual");assert.equal(r.match.score,0);
 assert.ok(!JSON.stringify(r).includes("PRIVATE"));
 assert.deepEqual(r.supportingArtists,["Public Support"]);
 assert.equal(publicSuggestionRecord({...e,stale:true}),null);
 assert.equal(publicSuggestionRecord({...e,sourceUrl:"javascript:alert(1)"}),null);
});
test("existing decisions and same-event duplicates win; private passes remain reversible",()=>{
 const r=publicSuggestionRecord(e);
 assert.equal(availablePrivateSuggestions([e,e],{},[]).available.length,1);
 for(const state of ["recommendations","planned","dismissed","archived"])
  assert.equal(availablePrivateSuggestions([e],{[state]:[r]}).available.length,0);
 assert.equal(availablePrivateSuggestions([e],{dismissedIds:[r.id]}).available.length,0);
 const passed=availablePrivateSuggestions([e],{},[r.id]);assert.equal(passed.passed.length,1);assert.equal(passed.available.length,0);
 assert.equal(availablePrivateSuggestions([e],{},[]).available.length,1);
});

test("one deck, preserving Later order and legacy/manual cards; private match never in public record",()=>{
 const legacy={...publicSuggestionRecord({...e,sourceId:"99"}),artist:"Other",lineup:["Other"],venue:"Other venue"};
 const first=mergePrivateDeck([legacy],[e],{},[],[]).queue;
 assert.equal(first.length,2);
 assert.equal(first[0],legacy);
 assert.equal(first[1].privateDiscovery,true);
 assert.equal(first[1].match.similarTo[0],"PRIVATE_SEED");
 assert.ok(!JSON.stringify(first[1].publicRecord).includes("PRIVATE"));
 assert.deepEqual(mergePrivateDeck([first[1],legacy],[e],{},[],[]).queue.map(x=>x.id),[first[1].id,legacy.id]);
 assert.deepEqual(mergePrivateDeck(first,[e],{},[first[1].id],[]).queue,[legacy]);
 assert.deepEqual(mergePrivateDeck(first,[e],{},[],[first[1].id]).queue,[legacy]);
 assert.equal(mergePrivateDeck([publicSuggestionRecord(e)],[e],{},[],[]).queue.length,1);
 assert.equal(privatePassedRecords({events:[e]},[first[1].id],"2026-12-12")[0].privateDiscovery,true);
});

import {discoverySeries,privateLocationResults} from "../js/listening-data/private-concert-discovery.js";
test("location-only search stays local, respects the requested country and sanitizes results",()=>{
 const now=Date.parse("2026-12-12T00:00:00Z");
 const event={...e,lineup:["Private Listening Seed"],country:"BE",city:"Antwerpen",venue:"Venue"};
 const catalogue={version:1,startDate:"2026-12-12",endDate:"2027-12-12",generatedAt:new Date(now).toISOString(),complete:false,events:[event]};
 const series={meta:{source:"lde",artistsComplete:true,backfillComplete:true},artists:{a:{name:"Private Listening Seed",weeks:{"2026-12-07":20}}}};
 const config={discovery:{minScoreToShow:30,minPlaycountToTrack:5,lookbackDays:180},location:{homeCountry:"NL",searchCountries:["NL"],highScoreSearchCountries:["NL","BE"],highScoreThreshold:70},scoring:{weights:{directArtistMatch:40,listeningFrequency:25,listeningRecency:20,distanceBonus:5}}};
 const args={catalogue,config,series,entries:[],today:"2026-12-12",now};
 const result=privateLocationResults({...args,place:"Belgium"});
 assert.equal(result.concerts.length,1);assert.equal(result.concerts[0].match.score,0);
 assert.equal(result.concerts[0].match.matchedBy,"manual");assert.equal(result.concerts[0].match.matchedArtists,undefined);
 assert.ok(result.warnings.length);
 assert.equal(privateLocationResults({...args,place:"Netherlands"}).concerts.length,0);
 assert.throws(()=>privateLocationResults({...args,place:"Greece"}),/worldwide search/);
});

 test("own creations do not influence discovery; original weekly history is unchanged",()=>{
 const series={meta:{source:"lde",artistsComplete:true,backfillComplete:true},artists:{own:{name:"Synthetic Own",weeks:{"2026-12-06":1000}},real:{name:"Synthetic Band",weeks:{"2026-12-06":5}}}};
 const view={timeseries:series,identity:{myCreations:{overall:[{name:"Synthetic Own",playcount:1000}]}}};
 const filtered=discoverySeries(view);
 assert.deepEqual(Object.keys(filtered.artists),["real"]);
 assert.equal(series.artists.own.weeks["2026-12-06"],1000);
 assert.equal(discoverySeries({timeseries:series}),series);
});
