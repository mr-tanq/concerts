import test from "node:test";
import assert from "node:assert/strict";
import {collectNeutralPodium,collectNeutralCatalogue,neutralPodiumTTL} from "./lib/neutral-concert-catalogue.mjs";
import {discoverFestivals} from "./sources/festivalinfo.mjs";
import {discoverOfficialFestivals} from "./sources/official-festivals.mjs";
const now=Date.parse("2027-04-01T10:00:00Z");
const url=id=>"https://www.podiuminfo.nl/concert/"+id+"/synthetic/";
const row=id=>({concertId:id,href:url(id),rawTitle:"Synthetic "+id});
const opts={startDate:"2027-04-15",endDate:"2027-04-16",now,
  dayCacheEntries:{"2027-04-15":{checkedAt:new Date(now).toISOString(),candidates:[row("1"),row("2")]}}};
const detail=n=>"<html><head><title>Concert Synthetic "+n+" in Venue, Utrecht op 15 april 2027</title></head></html>";
test("neutral Podium collector verifies unfiltered candidates, caps requests and preserves missing-day coverage",async()=>{
  const requested=[];
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async u=>{requested.push(u);return detail("1");}});
  assert.deepEqual(requested,[url("1")]);
  assert.equal(first.events[0].country,"NL");
  assert.deepEqual(first.events[0].lineup,["Synthetic 1"]);
  assert.equal(first.stats.deferred,1);
  assert.equal(first.stats.missingDays,1);
  assert.equal(first.stats.requests,1);
  assert.equal("match" in first.events[0],false);
  const second=await collectNeutralPodium({...opts,details:first.details,maxDetailRequests:1,fetcher:async u=>{requested.push(u);return detail("2");}});
  assert.deepEqual(requested,[url("1"),url("2")]);
  assert.equal(second.events.length,2);
  assert.equal(second.stats.reused,1);
});
test("unverified detail, wrong dates and non-neutral cache cannot create verified events",async()=>{
  const legacy={date:"2027-04-15",url:url("1"),checkedAt:new Date(now).toISOString(),lineup:["Synthetic"]};
  const skipped=await collectNeutralPodium({...opts,details:{"1":legacy},maxDetailRequests:0,fetcher:async()=>assert.fail()});
  assert.equal(skipped.events.length,0);
  const bad=await collectNeutralPodium({...opts,maxDetailRequests:2,fetcher:async()=>detail("1").replace("15 april","16 april")});
  assert.equal(bad.events.length,0);
  assert.equal(bad.stats.failed,2);
});
test("festival and official neutral modes reject personalized arguments",async()=>{
  await assert.rejects(discoverFestivals({...opts,neutralCatalogue:true,trackedArtistNames:["Synthetic"]}));
  await assert.rejects(discoverOfficialFestivals({...opts,neutralCatalogue:true,trackedArtistNames:["Synthetic"]}));
});
test("all three sources produce public records with no personalization",async()=>{
  const festURL="https://www.festivalinfo.nl/festival/12345/Synthetic/2027/";
  const festival={"@type":"Festival",url:festURL,name:"Synthetic Fest",startDate:"2027-04-15",endDate:"2027-04-16",
    location:{name:"Synthetic venue",address:{addressLocality:"Tilburg",addressCountry:"NL"}},performer:[{name:"Synthetic unrelated"}]};
  const html="<script type=\"application/ld+json\">"+JSON.stringify(festival)+"</script>";
  const month=html+'<a href="/festivals/?type_select=maand&maand=05&jaar=2027">Next month</a>';
  const result=await collectNeutralCatalogue({...opts,maxDetailRequests:2,
    podiumFetcher:async u=>detail(u===url("1")?"1":"2"),
    festivalFetcher:async u=>u===festURL?html:month,
    officialFetcher:async u=>u.endsWith("/line-up/")?
      Array.from({length:6},(_,i)=>'<a href="/band/synthetic-'+i+'/"><h3>Synthetic band '+i+'</h3></a>').join(""):
      "<body>April 15-18, 2027</body>",pause:async()=>{}});
  assert.deepEqual(new Set(result.events.map(e=>e.source)),new Set(["podiuminfo","festivalinfo","officialfestival"]));
  assert.equal(result.events.length,4);
  assert.ok(result.events.every(e=>!("matchedTracked" in e)&&!("score" in e)&&!("match" in e)));
});

test("neutral collector supports the configured 18-month horizon without network access",async()=>{
  const r=await collectNeutralPodium({...opts,startDate:"2026-12-11",endDate:"2028-06-11",dayCacheEntries:{},maxDetailRequests:0,fetcher:async()=>assert.fail()});
  assert.equal(r.stats.days,549);assert.equal(r.stats.missingDays,549);assert.equal(r.stats.requests,0);
  await assert.rejects(collectNeutralPodium({...opts,startDate:"2026-12-11",endDate:"2030-12-11",fetcher:async()=>assert.fail()}),/invalid_window/);
});

test("public date policy refreshes near events more often",()=>{
  const t=Date.parse("2026-12-11T12:00:00Z"),day=86400000;
  assert.equal(neutralPodiumTTL("2026-12-17",t),day);
  assert.equal(neutralPodiumTTL("2026-12-18",t),7*day);
  assert.equal(neutralPodiumTTL("2027-01-10",t),30*day);
  assert.equal(neutralPodiumTTL("2027-03-11",t),90*day);
});
test("bounded incremental refresh reserves work for both new and overdue records",async()=>{
  const requested=[];
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>detail("1")});
  const future=now+8*86400000;
  const next=await collectNeutralPodium({...opts,now:future,details:first.details,maxDetailRequests:2,
    fetcher:async u=>{requested.push(u);return detail(u===url("1")?"1":"2");}});
  assert.deepEqual(requested,[url("1"),url("2")]);
  assert.equal(next.stats.refreshes,1);
  assert.equal(next.stats.firstChecks,1);
  assert.equal(next.events.length,2);
});
test("failed candidates back off so subsequent runs can progress",async()=>{
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>{throw Error("offline")}});
  assert.equal(first.stats.failed,1);
  assert.equal(first.attempts["1"].failures,1);
  const calls=[];
  const second=await collectNeutralPodium({...opts,now:now+3600000,details:first.details,attempts:first.attempts,
    maxDetailRequests:1,fetcher:async u=>{calls.push(u);return detail("2");}});
  assert.deepEqual(calls,[url("2")]);
  assert.equal(second.stats.backoff,1);
  assert.equal(second.events.length,1);
  const third=await collectNeutralPodium({...opts,now:now+9*3600000,details:second.details,attempts:second.attempts,
    maxDetailRequests:1,fetcher:async u=>{calls.push(u);return detail("1");}});
  assert.deepEqual(calls,[url("2"),url("1")]);
  assert.deepEqual(third.attempts,{});
  assert.equal(third.events.length,2);
});
test("transient failure retains stale evidence; confirmed different date suppresses it",async()=>{
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>detail("1")});
  const future=now+8*86400000;
  const failure=await collectNeutralPodium({...opts,now:future,details:first.details,maxDetailRequests:1,fetcher:async()=>{throw Error("offline")}});
  assert.equal(failure.events[0].stale,true);
  const moved=await collectNeutralPodium({...opts,now:future,details:first.details,maxDetailRequests:1,
    fetcher:async()=>detail("1").replace("15 april","16 april")});
  assert.equal(moved.stats.dateChanged,1);
  assert.equal(moved.events.length,0);
  assert.equal(moved.details["1"],undefined);
});

test("changed public agenda title triggers re-verification even inside the TTL",async()=>{
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>detail("1")});
  const entries={"2027-04-15":{...opts.dayCacheEntries["2027-04-15"],candidates:[{...row("1"),rawTitle:"Synthetic changed"}]}};
  const second=await collectNeutralPodium({...opts,dayCacheEntries:entries,details:first.details,
    maxDetailRequests:1,fetcher:async()=>detail("changed")});
  assert.equal(second.stats.requests,1);
  assert.deepEqual(second.events[0].lineup,["Synthetic changed"]);
});
test("confirmed cancelled events are not published and cancellation is cached",async()=>{
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>detail("1")+"<h1>Concert afgelast</h1>"});
  assert.equal(first.events.length,0);assert.equal(first.stats.cancelled,1);
  const second=await collectNeutralPodium({...opts,details:first.details,maxDetailRequests:0,fetcher:async()=>assert.fail()});
  assert.equal(second.events.length,0);assert.equal(second.stats.cancelled,1);
  assert.equal(second.stats.reused,1);
});

test("reused neutral details suppress an unrelated portrait without refetching or dropping the concert",async()=>{
  const first=await collectNeutralPodium({...opts,maxDetailRequests:1,fetcher:async()=>detail("1")});
  first.details["1"].image="https://www.podiuminfo.nl/img/artist/999/100_Editors_1.jpg";
  const r=await collectNeutralPodium({...opts,details:first.details,maxDetailRequests:0,fetcher:async()=>assert.fail()});
  assert.equal(r.events.length,1);
  assert.equal(r.events[0].image,null);
  assert.equal(r.stats.requests,0);
  assert.equal(r.stats.reused,1);
  first.details["1"].image="https://www.podiuminfo.nl/img/artist/1/100_Synthetic_1_2.jpg";
  const valid=await collectNeutralPodium({...opts,details:first.details,maxDetailRequests:0,fetcher:async()=>assert.fail()});
  assert.equal(valid.events[0].image,first.details["1"].image);
});
