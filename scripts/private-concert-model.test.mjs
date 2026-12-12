import test from "node:test";
import assert from "node:assert/strict";
import {publicSuggestionRecord,availablePrivateSuggestions} from "../js/listening-data/private-concert-model.js";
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
