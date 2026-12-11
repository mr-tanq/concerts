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
