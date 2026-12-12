import test from "node:test";
import assert from "node:assert/strict";
import {buildDailyCatalogue} from "./run-neutral-catalogue.mjs";
test("daily builder returns a reusable separate cache, with honest incomplete coverage",async()=>{
  const now=Date.parse("2027-01-01T10:00:00Z");
  const args={entries:{"2027-01-02":{checkedAt:new Date(now).toISOString(),candidates:[
    {concertId:"1",href:"/concert/1/synthetic/",rawTitle:"Synthetic band"}]}},
    startDate:"2027-01-02",endDate:"2027-01-03",countries:["NL"],now,
    fetchers:{podiumFetcher:async()=>"<title>Concert Synthetic band in Venue, Utrecht op 2 januari 2027</title>",
      festivalFetcher:async()=>{throw Error("offline")},officialFetcher:async()=>assert.fail("unexpected official fetch")}};
  const r=await buildDailyCatalogue(args);
  assert.equal(r.catalogue.events.length,1);assert.equal(r.catalogue.complete,false);
  assert.equal(r.catalogue.coverage.podiuminfo.missingDays,1);
  assert.equal(r.cache.version,1);assert.ok(r.cache.details["1"]);
  const second=await buildDailyCatalogue({...args,previous:r.cache,requestBudget:0,
    fetchers:{...args.fetchers,podiumFetcher:async()=>assert.fail("fresh cache should be reused")}});
  assert.equal(second.catalogue.events.length,1);assert.equal(second.catalogue.coverage.podiuminfo.reused,1);
  assert.ok(!JSON.stringify(second.catalogue).includes("matchedTracked"));
});

import {refreshPodiumDayIndex} from "./sources/podiuminfo.mjs";
test("neutral day index scans every date independently and keeps old data on failure",async()=>{
 const entries={"2027-01-03":{checkedAt:"2026-12-30T00:00:00Z",candidates:[{concertId:"9",href:"/concert/9/old/",rawTitle:"Old"}]}};
 const calls=[];
 const r=await refreshPodiumDayIndex({entries,startDate:"2027-01-02",endDate:"2027-01-04",clock:()=>Date.parse("2027-01-01T10:00:00Z"),fetcher:async url=>{
   calls.push(url);
   if(url.includes("/02/"))return '<a href="/concert/1/new/" title="Concert Synthetic in Venue">Synthetic</a>';
   if(url.includes("/03/"))return "<html>Unrecognised response</html>";
   throw Error("source_budget");
 }});
 assert.equal(calls.length,3);assert.equal(r.stats.fresh,1);assert.equal(r.stats.stale,1);
 assert.equal(r.stats.missing,1);assert.equal(r.stats.deferred,1);assert.equal(r.stats.failed,1);
 assert.deepEqual(r.entries["2027-01-03"],entries["2027-01-03"]);
 assert.equal(r.entries["2027-01-02"].candidates[0].concertId,"1");
 assert.equal(r.entries["2027-01-04"],undefined);
 const empty=await refreshPodiumDayIndex({entries,startDate:"2027-01-03",endDate:"2027-01-03",fetcher:async url=>'<link rel="canonical" href="'+url+'">'});
 assert.equal(empty.stats.fresh,1);assert.deepEqual(empty.entries["2027-01-03"].candidates,[]);
});
test("budget-deferred details are not false provider failures",async()=>{
 const now=Date.parse("2027-01-01T10:00:00Z");
 const r=await buildDailyCatalogue({entries:{"2027-01-02":{checkedAt:new Date(now).toISOString(),candidates:[{concertId:"1",href:"/concert/1/synthetic/",rawTitle:"Synthetic"}]}},startDate:"2027-01-02",endDate:"2027-01-03",countries:["NL"],now,
 fetchers:{podiumFetcher:async()=>{throw Error("source_budget")},festivalFetcher:async()=>{throw Error("offline")},officialFetcher:async()=>assert.fail("unexpected official fetch")}});
 assert.equal(r.catalogue.coverage.podiuminfo.failed,0);assert.equal(r.catalogue.coverage.podiuminfo.budgetDeferred,1);
 assert.equal(r.catalogue.coverage.podiuminfo.unverified,1);assert.deepEqual(r.cache.attempts,{});
});

test("missing canonical is not a relative URL; explicit wrong-day canonical is rejected",async()=>{
 const entries={"2027-01-03":{checkedAt:"2026-12-30T00:00:00Z",candidates:[]}};
 const args={entries,startDate:"2027-01-03",endDate:"2027-01-03"};
 const concert='<a href="/concert/1/new/" title="Concert Synthetic in Venue">Synthetic</a>';
 for(const canonical of ["",'<link rel="canonical" href="">']){
  const r=await refreshPodiumDayIndex({...args,fetcher:async()=>canonical+concert});
  assert.equal(r.stats.fresh,1);
 }
 const wrong=await refreshPodiumDayIndex({...args,fetcher:async()=>'<link rel="canonical" href="/concertagenda/2027/01/04/">'+concert});
 assert.equal(wrong.stats.fresh,0);assert.equal(wrong.stats.stale,1);
 assert.deepEqual(wrong.entries,entries);
});
