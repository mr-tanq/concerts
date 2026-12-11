// Read-only bounded benchmark: public source index and public web pages only.
// No credentials, owner input, recommendation writes or persistent caches.
// Network is opt-in. Reports are aggregate counters only.
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { concertSearchEnd } from "../js/concert-search-window.js";
import { collectNeutralCatalogue, collectNeutralPodium } from "./lib/neutral-concert-catalogue.mjs";
import { OFFICIAL_FESTIVAL_EDITIONS } from "./sources/official-festivals.mjs";
import { pathToFileURL } from "node:url";

const ROOT = new URL("../",import.meta.url);
const DAY = 86400000;
const caps = {podiuminfo:12,festivalinfo:8,officialfestival:4};
const allow = {
  podiuminfo:new Set(["www.podiuminfo.nl","podiuminfo.nl"]),
  festivalinfo:new Set(["www.festivalinfo.nl","festivalinfo.nl"]),
  officialfestival:new Set(["roadburn.com","www.graspop.be"])
};
const read = async p=>JSON.parse(await readFile(new URL(p,ROOT),"utf8"));
const dateAt = t=>new Date(t).toISOString().slice(0,10);

export function sampleIndex(entries,startDate,endDate,now) {
  const start=Date.parse(startDate),end=Date.parse(endDate);
  if(!Number.isFinite(start)||!Number.isFinite(end)||start>end||end-start>1097*DAY)throw Error("invalid_window");
  const dates=[],seen=new Set(),sample={};
  let missing=0,stale=0,rows=0,malformed=0;
  for(let t=start;t<=end;t+=DAY){
    const date=dateAt(t),entry=entries?.[date];
    if(!Array.isArray(entry?.candidates)){missing++;continue;}
    const checked=Date.parse(entry.checkedAt);
    if(!Number.isFinite(checked)||checked>now||now-checked>=20*3600000)stale++;
    const valid=[];
    for(const row of entry.candidates){
      rows++;
      const id=String(row?.concertId??"");
      if(!/^\d+$/.test(id)){malformed++;continue;}
      if(seen.has(id))continue;
      seen.add(id);valid.push(row);
    }
    if(valid.length)dates.push({date,entry,valid});
  }
  // One nonempty day near the middle of each chronological third of the
  // populated dates, up to four evenly spaced candidates per selected day.
  // This is a deliberately small convenience sample, not a random estimate.
  for(let i=0;i<3;i++){
    const a=Math.floor(i*dates.length/3),b=Math.floor((i+1)*dates.length/3);
    if(a===b)continue;
    const {date,entry,valid}=dates[Math.floor((a+b-1)/2)];
    const n=Math.min(4,valid.length);
    sample[date]={checkedAt:entry.checkedAt,candidates:Array.from({length:n},(_,j)=>valid[Math.floor(j*valid.length/n)])};
  }
  return {sample,counts:{days:Math.round((end-start)/DAY)+1,missing,stale,rows,
    uniqueCandidates:seen.size,malformed,sampleDays:Object.keys(sample).length,
    sampleCandidates:Object.values(sample).reduce((n,e)=>n+e.candidates.length,0),
    minimumColdThrottleMinutes:Math.max(0,seen.size-1)*1.2/60}};
}

function boundedFetchers({enabled,now=()=>Date.now(),fetchImpl=fetch}){
  let last=0;
  const stats=Object.fromEntries(Object.keys(caps).map(k=>[k,{requests:0,ok:0,failed:0,blocked:0,bytes:0,elapsedMs:0,rateLimited:false}]));
  const make=source=>async raw=>{
    const s=stats[source];
    if(!enabled||s.requests>=caps[source]||s.rateLimited){s.blocked++;throw Error("benchmark_budget");}
    const u=new URL(raw);
    if(u.protocol!=="https:"||!allow[source].has(u.hostname)||u.username||u.password||u.port)throw Error("benchmark_url");
    const wait=last+1200-now();if(wait>0)await sleep(wait);
    last=now();s.requests++;
    const t=performance.now();
    try{
      // One physical request per call: no retries, no redirects.
      const res=await fetchImpl(u,{redirect:"manual",signal:AbortSignal.timeout(12000),
        headers:{"User-Agent":"ListeningMirror/2.0 (bounded public catalogue benchmark)","Accept":"text/html"}});
      if(res.status===429||res.status===403)s.rateLimited=true;
      if(!res.ok){await res.body?.cancel();throw Error("source_http");}
      if(!/text\/html/i.test(res.headers.get("content-type")||"")){await res.body?.cancel();throw Error("source_type");}
      const chunks=[];let bytes=0;
      for await(const chunk of res.body){
        bytes+=chunk.byteLength;
        if(bytes>8000000)throw Error("source_size");
        chunks.push(Buffer.from(chunk));
      }
      s.bytes+=bytes;s.ok++;
      return Buffer.concat(chunks).toString("utf8");
    }catch{ s.failed++;throw Error("source_unavailable");}
    finally{s.elapsedMs+=Math.round(performance.now()-t);}
  };
  return {stats,podiumFetcher:make("podiuminfo"),festivalFetcher:make("festivalinfo"),officialFetcher:make("officialfestival")};
}

export async function benchmark({entries,startDate,endDate,now=Date.now(),live=false,fetchImpl=fetch}){
  const {sample,counts}=sampleIndex(entries,startDate,endDate,now);
  const base={index:counts,window:{startDate,endDate},requestCaps:caps,mode:live?"live_sample":"index_only",
    complete:false,notes:["Public index only; candidate counts are not verified concerts.",
      "Throttle estimate excludes network delays, retries and festival requests.",
      "The live sample is small and not representative of the entire catalogue."]};
  if(!live)return base;
  const festivalCache={},officialCache={},coldFetch=boundedFetchers({enabled:true,fetchImpl});
  const args={dayCacheEntries:sample,startDate,endDate,countries:["NL","BE"],now};
  // Give Festivalinfo a short window so the request budget is not consumed
  // solely by monthly indexes; prefer a known upcoming official edition.
  const edition=OFFICIAL_FESTIVAL_EDITIONS.find(e=>e.endDate>=startDate&&e.date<=endDate);
  const festivalStart=edition && edition.date>startDate ? edition.date.slice(0,7)+"-01" : startDate;
  const fs=festivalStart<startDate?startDate:festivalStart;
  const candidateEnd=concertSearchEnd(fs,{lookaheadMonths:2});
  const fe=candidateEnd>endDate?endDate:candidateEnd;
  const festivalArgs={dayCacheEntries:{},startDate:fs,endDate:fe,countries:["NL","BE"],now,
    maxDetailRequests:0,festivalCache,officialCache,pause:async()=>{}};
  const run=async (network,details,budget)=>{
    const podium=await collectNeutralPodium({...args,details,maxDetailRequests:budget,fetcher:network.podiumFetcher});
    const festivals=await collectNeutralCatalogue({...festivalArgs,...network});
    return {events:[...podium.events,...festivals.events],neutralDetails:podium.details,
      coverage:{...festivals.coverage,podiuminfo:podium.stats}};
  };
  const started=performance.now();
  const cold=await run(coldFetch,{},caps.podiuminfo);
  const coldMs=Math.round(performance.now()-started);
  // Warm pass is strictly offline. A blocked request means a cache miss;
  // it is not reported as a successful refresh.
  const warmFetch=boundedFetchers({enabled:false,fetchImpl});
  const warmStart=performance.now();
  const warm=await run(warmFetch,cold.neutralDetails,0);
  const summarize=(r,network,elapsedMs)=>({elapsedMs,network:network.stats,
    eventCounts:Object.fromEntries(Object.keys(caps).map(k=>[k,r.events.filter(e=>e.source===k).length])),
    coverage:r.coverage,publicEventBytes:Buffer.byteLength(JSON.stringify(r.events))});
  return {...base,festivalSampleWindow:{startDate:fs,endDate:fe},cold:summarize(cold,coldFetch,coldMs),
    warm:summarize(warm,warmFetch,Math.round(performance.now()-warmStart)),
    neutralDetailCacheBytes:Buffer.byteLength(JSON.stringify(cold.neutralDetails))};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const data=await read("data/podiuminfo-day-cache.json"),config=await read("data/config.json");
  const now=Date.now(),startDate=dateAt(now),endDate=concertSearchEnd(startDate,config.discovery);
  const report=await benchmark({entries:data.entries,startDate,endDate,now,live:process.argv.includes("--live")});
  console.log("NEUTRAL_CATALOGUE_BENCHMARK "+JSON.stringify(report));
}
