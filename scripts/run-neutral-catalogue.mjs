// Public neutral catalogue only. Never read identity, recommendations,
// listening history or private credentials. Separate cache and output files.
import { readFile,writeFile,rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { concertSearchEnd } from "../js/concert-search-window.js";
import { collectNeutralCatalogue, seedFirstSeen, validFirstSeen } from "./lib/neutral-concert-catalogue.mjs";
import { refreshPodiumDayIndex } from "./sources/podiuminfo.mjs";
const ROOT=new URL("../",import.meta.url);
const CACHE="data/neutral-catalogue-cache.json",OUTPUT="data/neutral-concert-catalogue.json";
const caps={podiumindex:650,podiuminfo:2000,festivalinfo:500,officialfestival:12};
const hosts={podiumindex:["www.podiuminfo.nl","podiuminfo.nl"],podiuminfo:["www.podiuminfo.nl","podiuminfo.nl"],festivalinfo:["www.festivalinfo.nl","festivalinfo.nl"],officialfestival:["roadburn.com","www.graspop.be"]};
const read=async p=>JSON.parse(await readFile(new URL(p,ROOT),"utf8"));
async function save(p,obj){
  const temp=new URL(p+".tmp",ROOT);
  await writeFile(temp,JSON.stringify(obj)+"\n");await rename(temp,new URL(p,ROOT));
}
function network(fetchImpl=fetch){
  const stats=Object.fromEntries(Object.keys(caps).map(k=>[k,{requests:0,failed:0,blocked:0,rateLimited:false}]));
  let last=0;
  const blockedHosts=new Set();
  const deadline=Date.now()+120*60000;
  const consecutive=Object.fromEntries(Object.keys(caps).map(k=>[k,0]));
  const make=source=>async raw=>{
    const s=stats[source];
    const u=new URL(raw);
    const hostGroup=source==="podiumindex"?"podiuminfo":source;
    if(s.requests>=caps[source]||blockedHosts.has(hostGroup)||s.rateLimited||consecutive[source]>=5||Date.now()>=deadline){s.blocked++;throw Error("source_budget");}
    if(u.protocol!=="https:"||!hosts[source].includes(u.hostname)||u.username||u.password||u.port)throw Error("source_url");
    const wait=last+1200-Date.now();if(wait>0)await sleep(wait);
    last=Date.now();s.requests++;
    try{
      const res=await fetchImpl(u,{redirect:"manual",signal:AbortSignal.timeout(15000),headers:{"User-Agent":"ListeningMirror/2.0 (public concert catalogue)","Accept":"text/html"}});
      if(res.status===403||res.status===429){s.rateLimited=true;blockedHosts.add(hostGroup);}
      if(!res.ok||!/text\/html/i.test(res.headers.get("content-type")||"")){await res.body?.cancel();throw Error("source_http");}
      const chunks=[];let bytes=0;
      for await(const chunk of res.body){bytes+=chunk.byteLength;if(bytes>8000000)throw Error("source_size");chunks.push(Buffer.from(chunk));}
      consecutive[source]=0;
      return Buffer.concat(chunks).toString("utf8");
    }catch{ s.failed++;consecutive[source]++;if(consecutive[source]>=5)blockedHosts.add(hostGroup);throw Error("source_unavailable");}
  };
  return {stats,indexFetcher:make("podiumindex"),podiumFetcher:make("podiuminfo"),festivalFetcher:make("festivalinfo"),officialFetcher:make("officialfestival")};
}

const INDEX="data/podiuminfo-day-cache.json";
const idsOf=entries=>Object.values(entries||{}).flatMap(e=>Array.isArray(e?.candidates)?e.candidates.map(c=>String(c?.concertId??"")):[]);
// Earlier stored day indexes, oldest first, to start the first-seen record
// (used once, when the cache has no record). The stored index read before
// this run's refresh is always one of them; git history of the same public
// file, when available, adds the last 14 days. No other data is read.
export async function dayIndexSnapshots({stored,now=Date.now(),git}={}){
  const snapshots=[];
  try{
    const log=await git(["log","--format=%H %ct","--since=14 days ago","-n","40","--",INDEX]);
    for(const line of log.trim().split("\n").filter(Boolean)){
      const [sha,ct]=line.split(" ");
      if(!/^[0-9a-f]{40}$/.test(sha)||!/^\d+$/.test(ct))continue;
      const at=Number(ct)*1000;if(at>now)continue;
      snapshots.push({at,ids:idsOf(JSON.parse(await git(["show",sha+":"+INDEX])).entries)});
    }
  }catch{/* history is optional; the stored index alone still separates new ids */}
  const checked=Object.values(stored?.entries||{}).map(e=>Date.parse(e?.checkedAt)).filter(t=>Number.isFinite(t)&&t<=now);
  snapshots.push({at:checked.length?Math.max(...checked):now,ids:idsOf(stored?.entries)});
  return snapshots;
}
const run=promisify(execFile);
const gitIn=root=>async args=>(await run("git",args,{cwd:fileURLToPath(root),maxBuffer:64*1024*1024})).stdout;

export async function buildDailyCatalogue({entries,previous={},startDate,endDate,countries,now=Date.now(),fetchers,requestBudget=caps.podiuminfo,seedSnapshots=[]}){
  if(previous.version!==undefined&&previous.version!==1)throw Error("unknown_cache_version");
  const festivalCache=previous.festivals||{},officialCache=previous.official||{};
  const firstSeen=validFirstSeen(previous.firstSeen,now)?previous.firstSeen:seedFirstSeen(seedSnapshots,now);
  const r=await collectNeutralCatalogue({dayCacheEntries:entries,details:previous.details,attempts:previous.attempts,firstSeen,
    festivalCache,officialCache,startDate,endDate,countries,now,maxDetailRequests:requestBudget,
    ...fetchers,pause:async()=>{},forceRefresh:true});
  // A full index pass is not equivalent to verified detail coverage.
  // Never claim complete coverage in this shadow run.
  const catalogue={version:1,generatedAt:r.generatedAt,startDate,endDate,complete:false,
    coverage:r.coverage,events:r.events};
  return {catalogue,cache:{version:1,details:r.neutralDetails,attempts:r.neutralAttempts,
    festivals:festivalCache,official:officialCache,firstSeen:r.neutralFirstSeen}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const config=await read("data/config.json"),index=await read("data/podiuminfo-day-cache.json");
  let previous={};
  try{previous=await read(CACHE);}catch(e){if(e.code!=="ENOENT")throw e;}
  const startDate=new Date().toISOString().slice(0,10),endDate=concertSearchEnd(startDate,config.discovery);
  const countries=[...new Set([...config.location.searchCountries,...(config.location.highScoreSearchCountries||[]),...(config.location.allowUnknownCountry?[null]:[])])];
  const fetchers=network();
  // Read before the refresh: the previously stored index is the baseline.
  const seedSnapshots=validFirstSeen(previous.firstSeen,Date.now())?[]:await dayIndexSnapshots({stored:index,git:gitIn(ROOT)});
  const refreshed=await refreshPodiumDayIndex({entries:index.entries,startDate,endDate,fetcher:fetchers.indexFetcher});
  const now=Date.now();
  const r=await buildDailyCatalogue({entries:refreshed.entries,previous,startDate,endDate,countries,now,fetchers,seedSnapshots});
  r.catalogue.coverage.indexRefresh=refreshed.stats;
  r.catalogue.coverage.network=fetchers.stats;
  await save("data/podiuminfo-day-cache.json",{...index,entries:refreshed.entries});
  await save(CACHE,r.cache);await save(OUTPUT,r.catalogue);
  console.log("NEUTRAL_DAILY "+JSON.stringify({window:{startDate,endDate},complete:false,
    eventCount:r.catalogue.events.length,coverage:r.catalogue.coverage,network:fetchers.stats}));
}
