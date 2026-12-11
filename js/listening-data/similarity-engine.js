// Similarity engine: pure private seed selection and provider evidence.
import {fullListeningIndex} from "./vault-concert-ranking.js";
import {normalizeArtistKey} from "./provider.js";
const key=n=>normalizeArtistKey(typeof n==="string"?n:"");
const day=86400000;
export function selectSimilaritySeeds(series,today,{allTime=100,recent=40}={}){
  if(![allTime,recent].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=100))throw Error("invalid_seed_limit");
  const {index}=fullListeningIndex(series,today,{lookbackDays:90,minPlaycount:1});
  const rows=[...index.values()];
  const byName=(a,b)=>a.name.localeCompare(b.name);
  const overall=rows.slice().sort((a,b)=>b.plays-a.plays||byName(a,b)).slice(0,allTime);
  const rotation=rows.filter(a=>a.recent>0).sort((a,b)=>b.recent-a.recent||byName(a,b)).slice(0,recent);
  return [...new Map([...overall,...rotation].map(a=>[key(a.name),{name:a.name}])).values()];
}
export const isMbid=id=>typeof id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
export function exactMusicBrainzArtist(body,name){
  if(!Array.isArray(body?.artists))throw Error("invalid_musicbrainz_response");
  const matches=body.artists.filter(a=>isMbid(a.id)&&key(a.name)===key(name));
  const distinct=[...new Map(matches.map(a=>[a.id,a])).values()];
  if(distinct.length!==1)return {state:distinct.length?"ambiguous":"not_found"};
  return {state:"ok",id:distinct[0].id,name:distinct[0].name};
}
export function exactDeezerArtist(body,name){
  if(!Array.isArray(body?.data))throw Error("invalid_deezer_response");
  const distinct=[...new Map(body.data.filter(a=>Number.isSafeInteger(a.id)&&a.id>0&&key(a.name)===key(name)).map(a=>[a.id,a])).values()];
  return distinct.length===1?{state:"ok",id:distinct[0].id,name:distinct[0].name}:{state:distinct.length?"ambiguous":"not_found"};
}
export function listenBrainzEdges(body,seedId,seedName,limit=15){
  if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).some(k=>!isMbid(k)))throw Error("invalid_listenbrainz_response");
  const rows=[];
  for(const [id,recordings]of Object.entries(body)){
    if(id===seedId)continue;
    if(!Array.isArray(recordings))throw Error("invalid_listenbrainz_response");
    const names=[...new Set(recordings.filter(r=>r?.similar_artist_mbid===id&&key(r.similar_artist_name)).map(r=>r.similar_artist_name))];
    if(names.length!==1||key(names[0])===key(seedName))continue;
    // The radio response supplies related artists, not a calibrated
    // similarity score. Do not rank using recording popularity.
    rows.push({artist:names[0],source:"listenbrainz",sourceArtistId:id,strength:null});
  }
  return rows.sort((a,b)=>a.artist.localeCompare(b.artist)||a.sourceArtistId.localeCompare(b.sourceArtistId)).slice(0,limit);
}
export function deezerEdges(body,seedId,seedName,limit=15){
  if(!Array.isArray(body?.data))throw Error("invalid_deezer_response");
  const found=new Map();
  for(const a of body.data){
    if(!Number.isSafeInteger(a?.id)||a.id<=0||a.id===seedId||!key(a.name)||key(a.name)===key(seedName))continue;
    if(!found.has(a.id))found.set(a.id,{artist:a.name,source:"deezer",sourceArtistId:String(a.id),strength:null});
  }
  return [...found.values()].slice(0,limit);
}
// Successful empty results may be cached; failures never overwrite a good
// response or become negative results. Cache objects stay with the private caller.
export function reusableSimilarity(entry,now=Date.now()){
  const t=Date.parse(entry?.fetchedAt);
  return entry?.state==="ok"&&Array.isArray(entry.edges)&&Number.isFinite(t)&&t<=now&&now-t<30*day;
}
