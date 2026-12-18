// Private caller-owned cache and exact provider-evidence index. No I/O.
import {normalizeArtistKey} from "./provider.js";
const key=n=>normalizeArtistKey(typeof n==="string"?n:"");
const providers=new Set(["deezer","listenbrainz"]);
const ttl=30*86400000;
function validId(source,id){
 return source==="deezer"?typeof id==="string"&&/^[1-9]\d*$/.test(id):
  source==="listenbrainz"&&typeof id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
export function normalizeSimilarityEntry(entry,now=Date.now()){
 if(!entry||!providers.has(entry.source)||!key(entry.seed)||!validId(entry.source,entry.seedId)||
  entry.state!=="ok"||!Array.isArray(entry.edges)||entry.edges.length>100)throw Error("invalid_similarity_entry");
 const fetched=Date.parse(entry.fetchedAt);
 if(!Number.isFinite(fetched)||fetched>now)throw Error("invalid_similarity_timestamp");
 const edges=new Map();
 for(const e of entry.edges){
  if(e?.source!==entry.source||!validId(entry.source,e.sourceArtistId)||!key(e.artist))throw Error("invalid_similarity_edge");
  if(key(e.artist)===key(entry.seed)||e.sourceArtistId===entry.seedId)continue;
  const previous=edges.get(e.sourceArtistId);
  if(previous&&key(previous.artist)!==key(e.artist))throw Error("conflicting_similarity_identity");
  edges.set(e.sourceArtistId,{artist:e.artist,source:entry.source,sourceArtistId:e.sourceArtistId});
 }
 return {seed:entry.seed,seedId:entry.seedId,source:entry.source,state:"ok",fetchedAt:new Date(fetched).toISOString(),edges:[...edges.values()]};
}
const cacheKey=e=>JSON.stringify([key(e.seed),e.source]);
// Status only: the ranking below still applies its own identity checks.
// An empty, expired or malformed cache is not proof of no related artists.
export function similarityCacheAvailability(entries,now=Date.now()){
 if(!Array.isArray(entries)||!entries.length)return "unavailable";
 let fresh=0;
 for(const raw of entries){
  try{const e=normalizeSimilarityEntry(raw,now);if(now-Date.parse(e.fetchedAt)<ttl)fresh++;}
  catch{}
 }
 return fresh===0?"unavailable":fresh<entries.length?"partial":"ok";
}
// Replacement only on a complete successful provider response, including
// a verified empty response. An outage/ambiguous name cannot erase evidence.
export function updateSimilarityCache(entries,attempt,now=Date.now()){
 const rows=new Map();
 for(const e of entries){const v=normalizeSimilarityEntry(e,now);rows.set(cacheKey(v),v);}
 if(attempt?.state==="ok"){
  const next=normalizeSimilarityEntry(attempt,now),old=rows.get(cacheKey(next));
  if(!old||Date.parse(next.fetchedAt)>Date.parse(old.fetchedAt))rows.set(cacheKey(next),next);
 }
 return [...rows.values()];
}
export function freshSimilarityIndex(entries,listeningIndex,now=Date.now()){
 const result=new Map(),latest=new Map(),ambiguous=new Set();
 for(const raw of entries){
  let e;try{e=normalizeSimilarityEntry(raw,now);}catch{continue;}
  const k=cacheKey(e),old=latest.get(k);
  if(old&&Date.parse(old.fetchedAt)===Date.parse(e.fetchedAt)&&JSON.stringify(old)!==JSON.stringify(e))ambiguous.add(k);
  if(!old||Date.parse(e.fetchedAt)>Date.parse(old.fetchedAt)){latest.set(k,e);ambiguous.delete(k);}
 }
 for(const [k,e] of latest){
  if(ambiguous.has(k)||now-Date.parse(e.fetchedAt)>=ttl)continue;
  const seed=listeningIndex.get(key(e.seed).replace(/[-\u2010-\u2015]/g," ").replace(/\s+/g," ").trim());
  if(!seed)continue;
  for(const edge of e.edges){
   const target=key(edge.artist);
   if(!result.has(target))result.set(target,[]);
   result.get(target).push({artist:edge.artist,seed:seed.name,source:e.source,sourceArtistId:edge.sourceArtistId,
      frequency:seed.frequency,recency:seed.recency});
  }
 }
 return result;
}
