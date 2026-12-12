import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, mkdtemp, rm, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { lastfmFetchJson, snapshotSignal, resolveListeningSignal } from "./lib/discovery-listening-signal.mjs";

const snapshot = () => ({
  $schema: "Listening Mirror Identity v1",
  meta: {lastfmUser:"tester",lastUpdated:"2020-01-01T00:00:00Z",artistCountsComplete:false},
  profile: {totalScrobbles:100}, artistCounts:{overall:{mono:70,"test artist":20}},
  topArtistsOverall:[{name:"MONO",playcount:70}], recentTracks:[{artist:"MONO"}]
});
test("actual repository snapshot passes strict validation", async () => {
  const saved = JSON.parse(await readFile(new URL("../data/identity.json",import.meta.url),"utf8"));
  const signal = snapshotSignal(saved,saved.meta.lastfmUser);
  assert.ok(signal.signals.length > 100);
  assert.ok(signal.signals.every(a => a.recencyScore === 0));
});
test("403 / error 33 (including HTTP 200 envelope) never retries or leaks credentials", async () => {
  for (const status of [403,200,401]) {
    let calls=0;
    await assert.rejects(lastfmFetchJson("https://example.invalid/?api_key=SECRET",4,{
      fetchImpl:async()=>{calls++;return new Response(JSON.stringify({error:33,message:"SECRET"}),{status})},
      wait:async()=>assert.fail("permanent error retried")
    }), e=>e.permanent && e.providerCode===33 && !e.message.includes("SECRET"));
    assert.equal(calls,1);
  }
});
test("transient failure retries and recovers",async()=>{
  let calls=0;
  const result=await lastfmFetchJson("https://example.invalid",4,{wait:async()=>{},fetchImpl:async()=>{
    calls++;return new Response(JSON.stringify(calls===1?{error:16}:{ok:true}),{status:calls===1?503:200});
  }});
  assert.equal(calls,2);assert.deepEqual(result,{ok:true});
});
test("snapshot is validated, does not invent recency, and live recovery takes precedence",async()=>{
  const saved=snapshot(), original=JSON.stringify(saved);
  const loadSnapshot=async()=>saved;
  const result=await resolveListeningSignal({loadLive:async()=>{throw Object.assign(new Error("SECRET"),{providerCode:33})},loadSnapshot,expectedUser:"TESTER"});
  assert.equal(result.source,"snapshot");assert.equal(result.recencyAvailable,false);
  assert.equal(result.artistCountsComplete,false);assert.match(result.providerFailure,/error 33/);
  assert.equal(result.signals[0].frequencyScore,1);assert.equal(result.signals[0].recencyScore,0);
  assert.equal(JSON.stringify(saved),original);
  const recovered=await resolveListeningSignal({loadLive:async()=>[{name:"new",playcount:100}],loadSnapshot:async()=>assert.fail("snapshot read on recovery"),expectedUser:"tester"});
  assert.equal(recovered.source,"live");assert.equal(recovered.recencyAvailable,true);
});
test("missing, corrupt, wrong-user and empty snapshots fail closed",async()=>{
  for(const bad of [null,{}, {...snapshot(),meta:{...snapshot().meta,lastfmUser:"other"}},
    {...snapshot(),artistCounts:{overall:{}}}, {...snapshot(),artistCounts:{overall:{mono:-1}}},
    {...snapshot(),artistCounts:{overall:{mono:101}}}, {...snapshot(),artistCounts:{overall:{mono:"70"}}}]) {
    await assert.rejects(resolveListeningSignal({loadLive:async()=>{throw Error("offline")},loadSnapshot:async()=>bad,expectedUser:"tester"}));
  }
});
test("actual discovery entry point reaches all three crawlers, publishes with saved signal, and protects output if neither signal works", async () => {
  const root=await mkdtemp(join(tmpdir(),"discovery-outage-"));
  try {
    for(const dir of ["scripts/lib","scripts/sources","js","data"]) await mkdir(join(root,dir),{recursive:true});
    const write=(p,s)=>writeFile(join(root,p),s);
    const json=(p,v)=>write(p,JSON.stringify(v));
    await json("package.json",{type:"module"});
    for(const p of ["scripts/discover-concerts.mjs","scripts/lib/discovery-listening-signal.mjs","js/concert-search-window.js","js/concert-search-model.js","js/festival-revisit-model.js","scripts/lib/merge-official-festivals.mjs"]) {
      // The crawl boundaries are faked; the actual entry point, scoring,
      // snapshot resolver and publication path are run in a temporary repo.
      if(p==="scripts/lib/merge-official-festivals.mjs" || p.startsWith("js/")) continue;
      await copyFile(new URL("../"+p,import.meta.url),join(root,p));
    }
    await write("js/concert-search-window.js",'export const concertSearchEnd=()=>"2099-12-31";');
    await write("js/concert-search-model.js",'export const preserveManualConcerts=(r)=>r; export const sameSearchConcert=(a,b)=>a.id===b.id;');
    await write("js/festival-revisit-model.js",'export const festivalLineupRevisit=()=>null; export const sameFestivalUpdate=()=>false;');
    await write("scripts/lib/merge-official-festivals.mjs",'export const mergeOfficialFestivalEvents=(a,b)=>({events:[...a,...b],stats:{}});');
    await write("scripts/sources/podiuminfo.mjs",`
      export const normalizeArtistName=s=>(s||"").toLowerCase();
      export const isTrackedName=(s,set)=>set.has(normalizeArtistName(s));
      export async function discoverEvents({trackedArtistNames,startDate}) {
        if(!trackedArtistNames.includes("MONO")) throw Error("snapshot not used");
        console.log("CRAWLER_PODIUMINFO");
        return {events:process.env.EMPTY_CRAWL ? [] : [{concertId:"1",date:startDate,venue:"Venue",city:"City",country:"NL",lineup:["MONO"],matchedTracked:["MONO"]}],
          stats:{daysTotal:1,daysMissing:0,daysStale:0,concertsFailed:0}};
      }`);
    await write("scripts/sources/festivalinfo.mjs",'export const watchedFestivalUrls=()=>[]; export async function discoverFestivals(){console.log("CRAWLER_FESTIVALINFO");return {events:[],stats:{}}}');
    await write("scripts/sources/official-festivals.mjs",'export async function discoverOfficialFestivals(){console.log("CRAWLER_OFFICIAL");return {events:[],stats:{failed:0}}}');
    await write("mock.mjs",`globalThis.fetch=async ()=>{
      console.error("UNEXPECTED_NETWORK_CALL");
      process.exit(71);
    };`);
    await json("data/config.json",{location:{homeCountry:"NL",searchCountries:["NL"]},discovery:{minPlaycountToTrack:5,minScoreToShow:30,includeSimilarArtists:true},scoring:{weights:{directArtistMatch:40,listeningFrequency:25,listeningRecency:20,distanceBonus:5}}});
    await json("data/archive.json",{concerts:[]});await json("data/planned.json",{concerts:[]});
    await json("data/recommendation-history.json",{dismissedIds:[],plannedIds:[]});
    await json("data/recommendations.json",{concerts:[]});
    await json("data/identity.json",snapshot());
    const run=(extraEnv={})=>spawnSync(process.execPath,["--import",join(root,"mock.mjs"),join(root,"scripts/discover-concerts.mjs")],{encoding:"utf8",env:{...process.env,LASTFM_USER:"tester",LASTFM_API_KEY:"",...extraEnv},timeout:15000});
    const result=run();assert.equal(result.status,0,result.stderr+"\n"+result.stdout);
    for(const marker of ["CRAWLER_PODIUMINFO","CRAWLER_FESTIVALINFO","CRAWLER_OFFICIAL"])assert.match(result.stdout,new RegExp(marker));
    const path=join(root,"data/recommendations.json"),published=await readFile(path,"utf8"),parsed=JSON.parse(published);
    assert.equal(parsed.concerts.length,1);assert.equal(parsed.meta.runStatus,"DEGRADED");
    assert.equal(parsed.meta.listening.source,"snapshot");assert.equal(parsed.meta.listening.similarComplete,false);
    assert.equal(parsed.meta.listening.fetchedAt,snapshot().meta.lastUpdated);
    assert.ok(parsed.meta.discoveryFetchedAt>parsed.meta.listening.fetchedAt);
    const empty=run({EMPTY_CRAWL:"1",LASTFM_API_KEY:"unused-legacy-key"});assert.equal(empty.status,0,empty.stderr+"\n"+empty.stdout);
    const emptyPublished=await readFile(path,"utf8"),emptyResult=JSON.parse(emptyPublished);
    assert.deepEqual(emptyResult.concerts,[]);
    assert.equal(emptyResult.meta.runStatus,"DEGRADED");
    assert.equal(emptyResult.meta.listening.recencyAvailable,false);
    assert.match(emptyResult.meta.listening.providerFailure,/provider retired/);
    await json("data/identity.json",{});const failed=run();assert.notEqual(failed.status,0);
    assert.doesNotMatch(failed.stdout,/CRAWLER_/);assert.equal(await readFile(path,"utf8"),emptyPublished);
  } finally {await rm(root,{recursive:true,force:true});}
});

test("active discovery entry points and workflows cannot depend on the Last.fm API", async () => {
  for (const path of ["scripts/discover-concerts.mjs", "scripts/sources/taste-concert-search.mjs", "scripts/search-concerts.mjs"]) {
    const source=await readFile(new URL("../"+path,import.meta.url),"utf8");
    assert.doesNotMatch(source,/audioscrobbler\\.com|LASTFM_API_KEY|lastfmFetchJson|resolveListeningSignal|artist\\.getsimilar/i,path);
  }
  for (const path of [".github/workflows/discover-concerts.yml",".github/workflows/discover-concerts-full.yml",".github/workflows/search-concerts.yml"]) {
    const source=await readFile(new URL("../"+path,import.meta.url),"utf8");
    assert.doesNotMatch(source,/LASTFM_API_KEY/,path);
  }
});

test("daily full discovery runs once at 07:00 Netherlands time; both manual paths remain",async()=>{
  const read=path=>readFile(new URL("../"+path,import.meta.url),"utf8");
  const regular=await read(".github/workflows/discover-concerts.yml");
  const full=await read(".github/workflows/discover-concerts-full.yml");
  assert.doesNotMatch(regular,/^\s+schedule:/m);
  assert.match(regular,/workflow_dispatch:/);
  assert.equal((full.match(/- cron:/g)||[]).length,1);
  assert.match(full,/- cron: "0 7 \* \* \*"\s+timezone: "Europe\/Amsterdam"/);
  assert.match(full,/workflow_dispatch:/);
  assert.match(full,/neutral-catalogue:[\s\S]*?node scripts\/run-neutral-catalogue\.mjs/);
  assert.match(regular,/uses: \.\/\.github\/workflows\/discover-concerts-full\.yml/);
  assert.match(full,/workflow_call:/);
  assert.doesNotMatch(full,/LASTFM_USER|discover-refresh:|discover-concerts\.mjs|data\/recommendations\.json/);
  assert.doesNotMatch(full,/FORCE_REFRESH_DAYS: "true"/);
  const discovery=await read("scripts/discover-concerts.mjs");
  assert.match(discovery,/cache:FESTIVAL_CACHE,watchedUrls,forceRefresh:FORCE_REFRESH/);
  assert.match(discovery,/cache:OFFICIAL_FESTIVAL_CACHE,forceRefresh:FORCE_REFRESH/);
});

test("active discovery and explicit server searches never consume a frozen listening profile",async()=>{
 for(const path of [".github/workflows/discover-concerts.yml",".github/workflows/discover-concerts-full.yml","scripts/run-neutral-catalogue.mjs","scripts/search-concerts.mjs","scripts/sources/manual-festival-search.mjs"]){
  const s=await readFile(new URL("../"+path,import.meta.url),"utf8");
  assert.doesNotMatch(s,/LASTFM_USER|LASTFM_API_KEY|data\/identity\.json|snapshotSignal\(|searchByTaste\(|listeningCandidates\(/,path);
 }
});
