// Private worker, deliberately not wired to public Actions.
// A caller must explicitly supply the store, provider transport and consent.
import {normalizeArtistKey} from "../../../js/listening-data/provider.js";
import {normalizeSimilarityEntry} from "../../../js/listening-data/similarity-cache.js";
import {exactDeezerArtist,exactMusicBrainzArtist,deezerEdges,listenBrainzEdges,isMbid} from "../../../js/listening-data/similarity-engine.js";
const sources=["deezer","listenbrainz"], ttl=30*86400000;
const key=s=>normalizeArtistKey(s);
export function planRefresh(seeds,entries,now=Date.now()){
 const cached=new Map();
 for(const row of entries){
  let e;try{e=normalizeSimilarityEntry(row,now);}catch{continue;}
  const k=JSON.stringify([key(e.seed),e.source]),old=cached.get(k);
  if(!old||Date.parse(e.fetchedAt)>Date.parse(old.fetchedAt))cached.set(k,e);
 }
 const due=[];
 for(const seed of [...new Map(seeds.filter(s=>typeof s==="string"&&key(s)).map(s=>[key(s),s])).values()].slice(0,140)){
  for(const source of sources){
   const old=cached.get(JSON.stringify([key(seed),source]));
   if(!old||now-Date.parse(old.fetchedAt)>=ttl)due.push({seed,source,old});
  }
 }
 return due.sort((a,b)=>(Date.parse(a.old?.fetchedAt)||0)-(Date.parse(b.old?.fetchedAt)||0));
}
export async function fetchEvidence({seed,source,old},get,{now=Date.now,reviewedId=null}={}){
 const mb=source==="listenbrainz";
 if(!sources.includes(source))throw Error("unknown_provider");
 let id=reviewedId||old?.seedId;
 if(id&&!(mb?isMbid(id):/^[1-9]\d*$/.test(String(id))))throw Error("invalid_reviewed_id");
 if(!id){
  const url=new URL(mb?"https://musicbrainz.org/ws/2/artist/":"https://api.deezer.com/search/artist");
  if(mb){
   url.searchParams.set("query",'artist:"'+seed.replace(/["\\]/g,"")+'"');
   url.searchParams.set("fmt","json");
  }else url.searchParams.set("q",seed);
  url.searchParams.set("limit","100");
  const body=await get(url);
  const identity=mb?exactMusicBrainzArtist(body,seed):exactDeezerArtist(body,seed);
  if(identity.state!=="ok")return {state:identity.state};
  id=identity.id;
 }
 const url=new URL(mb?"https://api.listenbrainz.org/1/lb-radio/artist/"+id:"https://api.deezer.com/artist/"+id+"/related");
 if(mb)for(const [k,v] of Object.entries({mode:"easy",max_similar_artists:"25",max_recordings_per_artist:"1",pop_begin:"0",pop_end:"100"}))url.searchParams.set(k,v);
 else url.searchParams.set("limit","25");
 const started=now();
 const body=await get(url);
 const edges=mb?listenBrainzEdges(body,id,seed,25):deezerEdges(body,Number(id),seed,25);
 return normalizeSimilarityEntry({seed,source,seedId:String(id),state:"ok",fetchedAt:new Date(started).toISOString(),edges},now());
}
export async function refreshPrivateSimilarity({store,get,allowProviderQueries=false,maxJobs=280,now=Date.now,deadlineMs=15*60000}){
 if(allowProviderQueries!==true)throw Error("provider_consent_required");
 if(!Number.isSafeInteger(maxJobs)||maxJobs<1||maxJobs>280)throw Error("invalid_job_budget");
 const start=now(),seeds=await store.seeds(),entries=await store.entries(),due=planRefresh(seeds,entries,start);
 const report={seeds:seeds.length,due:due.length,processed:0,saved:0,empty:0,ambiguous:0,missing:0,failed:0,deferred:0};
 for(const job of due.slice(0,maxJobs)){
  if(now()-start>=deadlineMs)break;
  report.processed++;
  let evidence;
  try{evidence=await fetchEvidence(job,get,{now,reviewedId:await store.reviewedId?.(job.seed,job.source)});}
  catch{report.failed++;continue;}
  if(evidence.state==="ambiguous"){report.ambiguous++;continue;}
  if(evidence.state==="not_found"){report.missing++;continue;}
  // Store failure is fatal; do not make further external requests when
  // persistence is unavailable. The adapter returns whether a row changed.
  if(await store.save(evidence)){report.saved++;if(!evidence.edges.length)report.empty++;}
 }
 report.deferred=report.due-report.processed;
 return report;
}
