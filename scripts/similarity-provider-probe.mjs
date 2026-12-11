// Bounded public provider smoke test; fixed public examples from the spec.
// No private data, credentials, persisted results or recommendation writes.
import {setTimeout as sleep} from "node:timers/promises";
import {exactMusicBrainzArtist,exactDeezerArtist,listenBrainzEdges,deezerEdges} from "../js/listening-data/similarity-engine.js";
import {normalizeArtistKey} from "../js/listening-data/provider.js";
const cases=[
  {seed:"Moonspell",targets:["Amorphis","Insomnium","Unto Others"]},
  {seed:"Sólstafir",targets:["Amorphis","Insomnium","Unto Others"]},
  {seed:"MONO",mbid:"ffe02aed-ef7e-4736-a186-c2f1dd55ce8d",targets:["Alcest"]},
  {seed:"Ólafur Arnalds",mbid:"6655955b-1c1e-4bcb-84e4-81bcd9efab30",targets:["Joep Beving"]}
];
const hosts=new Set(["musicbrainz.org","api.listenbrainz.org","api.deezer.com"]);
const blocked=new Set();let last=0;
async function get(url){
  if(url.protocol!=="https:"||!hosts.has(url.hostname)||url.username||url.password||url.port)throw Error("unsafe_url");
  if(blocked.has(url.hostname))throw Error("provider_stopped");
  const wait=last+1100-Date.now();if(wait>0)await sleep(wait);last=Date.now();
  let r;
  try{r=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(15000),headers:{"User-Agent":"ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)","Accept":"application/json"}});}
  catch{throw Error("network_or_timeout");}
  if(!r.ok){
    if([401,403,429,503].includes(r.status))blocked.add(url.hostname);
    await r.body?.cancel();throw Error("http_"+r.status);
  }
  const chunks=[];let size=0;
  for await(const chunk of r.body){size+=chunk.byteLength;if(size>2000000)throw Error("response_too_large");chunks.push(Buffer.from(chunk));}
  let body;try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw Error("invalid_json");}
  if(body?.error)throw Error("provider_error");
  return body;
}
async function provider(seed,kind,reviewedMbid){
  let stage="identity";
  try{
    const mb=kind==="listenbrainz",search=new URL(mb?"https://musicbrainz.org/ws/2/artist/":"https://api.deezer.com/search/artist");
    if(mb){search.searchParams.set("query",'artist:"'+seed.replace(/["\\]/g,"")+'"');search.searchParams.set("fmt","json");search.searchParams.set("limit","100");}
    else{search.searchParams.set("q",seed);search.searchParams.set("limit","100");}
    // The reviewed MBIDs are for these explicit public fixtures only.
    // Never auto-assign an ambiguous name from private listening history.
    const body=mb&&reviewedMbid?null:await get(search);
    const identity=mb&&reviewedMbid?{state:"ok",id:reviewedMbid,name:seed}:mb?exactMusicBrainzArtist(body,seed):exactDeezerArtist(body,seed);
    if(identity.state!=="ok")return {state:identity.state,stage,edges:[]};
    stage="similarity";
    const url=new URL(mb?"https://api.listenbrainz.org/1/lb-radio/artist/"+identity.id:"https://api.deezer.com/artist/"+identity.id+"/related");
    if(mb)for(const [k,v]of Object.entries({mode:"easy",max_similar_artists:"25",max_recordings_per_artist:"1",pop_begin:"0",pop_end:"100"}))url.searchParams.set(k,v);
    else url.searchParams.set("limit","25");
    const result=await get(url),edges=mb?listenBrainzEdges(result,identity.id,seed,25):deezerEdges(result,identity.id,seed,25);
    return {state:"ok",stage,edges};
  }catch(e){return {state:"failed",stage,error:e.message,edges:[]};}
}
const report=[];
for(const c of cases){
  const results={};
  for(const kind of ["listenbrainz","deezer"]){
    const r=await provider(c.seed,kind,c.mbid),found=new Set(r.edges.map(e=>normalizeArtistKey(e.artist)));
    results[kind]={state:r.state,stage:r.stage,error:r.error,count:r.edges.length,
      targets:Object.fromEntries(c.targets.map(t=>[t,found.has(normalizeArtistKey(t))]))};
  }
  report.push({publicExample:c.seed,providers:results});
}
console.log("SIMILARITY_PROVIDER_PROBE "+JSON.stringify(report));
