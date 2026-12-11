// Private operator command. Never run from public CI or with private input
// on a shared machine. Database URL is inherited by psql, not an argv value.
import {execFileSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {exactMusicBrainzArtist,exactDeezerArtist,listenBrainzEdges,deezerEdges,isMbid} from "../../js/listening-data/similarity-engine.js";
import {normalizeSimilarityEntry} from "../../js/listening-data/similarity-cache.js";
const sources=["deezer","listenbrainz"],DAY=86400000;
export async function refreshSimilarity({seeds,cache,lookup,save,now=Date.now()}){
 const stats=Object.fromEntries(sources.map(s=>[s,{reused:0,saved:0,empty:0,failed:0,ambiguous:0,notFound:0}]));
 const old=new Map(cache.map(e=>[JSON.stringify([e.seedKey,e.source]),e]));
 for(const seed of seeds)for(const source of sources){
  const k=JSON.stringify([seed.key,source]),previous=old.get(k),p=stats[source];
  if(previous&&Date.parse(previous.fetchedAt)<=now&&now-Date.parse(previous.fetchedAt)<30*DAY){p.reused++;continue;}
  let r;
  try{r=await lookup(seed.name,source,previous?.seedId);}
  catch{p.failed++;continue;}
  if(r?.state!=="ok"){
   if(r?.state==="ambiguous")p.ambiguous++;
   else if(r?.state==="not_found")p.notFound++;
   else p.failed++;
   continue;
  }
  let entry;
  try{entry=normalizeSimilarityEntry({seed:seed.name,source,seedId:r.seedId,state:"ok",fetchedAt:new Date(now).toISOString(),edges:r.edges},now);}
  catch{p.failed++;continue;}
  // SQL checks that the active build still matches the seed selection.
  if(!await save(seed,entry))throw Error("build_changed_or_write_rejected");
  p.saved++;if(!entry.edges.length)p.empty++;
 }
 return {seedCount:seeds.length,providers:stats};
}
export function createProviderLookup({fetchFn=fetch,wait=sleep}={}){
 const hosts=new Set(["musicbrainz.org","api.listenbrainz.org","api.deezer.com"]),blocked=new Set();
 let last=0;
 async function get(url){
  if(url.protocol!=="https:"||!hosts.has(url.hostname)||url.username||url.password||url.port||blocked.has(url.hostname))throw Error("provider_unavailable");
  const delay=last+1100-Date.now();if(delay>0)await wait(delay);last=Date.now();
  let r;
  try{r=await fetchFn(url,{redirect:"error",signal:AbortSignal.timeout(15000),headers:{"User-Agent":"ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)","Accept":"application/json"}});}
  catch{blocked.add(url.hostname);throw Error("provider_transport");}
  if(!r.ok){if([401,403,429,503].includes(r.status))blocked.add(url.hostname);await r.body?.cancel();throw Error("provider_http");}
  const chunks=[];let size=0;
  for await(const chunk of r.body){size+=chunk.byteLength;if(size>2000000)throw Error("provider_response_too_large");chunks.push(Buffer.from(chunk));}
  let body;try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw Error("provider_json");}
  if(body?.error)throw Error("provider_error");return body;
 }
 return async(name,source,previousId)=>{
  const mb=source==="listenbrainz";
  if(!sources.includes(source))throw Error("invalid_provider");
  let id=mb?(isMbid(previousId)?previousId:null):(/^[1-9]\d*$/.test(previousId||"")&&Number.isSafeInteger(Number(previousId))?Number(previousId):null);
  if(!id){
   const search=new URL(mb?"https://musicbrainz.org/ws/2/artist/":"https://api.deezer.com/search/artist");
   if(mb){search.searchParams.set("query",'artist:"'+name.replace(/["\\]/g,"")+'"');search.searchParams.set("fmt","json");}
   else search.searchParams.set("q",name);
   search.searchParams.set("limit","100");
   const body=await get(search),identity=mb?exactMusicBrainzArtist(body,name):exactDeezerArtist(body,name);
   if(identity.state!=="ok")return {state:identity.state};
   id=identity.id;
  }
  const url=new URL(mb?"https://api.listenbrainz.org/1/lb-radio/artist/"+id:"https://api.deezer.com/artist/"+id+"/related");
  if(mb)for(const [k,v]of Object.entries({mode:"easy",max_similar_artists:"25",max_recordings_per_artist:"1",pop_begin:"0",pop_end:"100"}))url.searchParams.set(k,v);
  else url.searchParams.set("limit","25");
  const body=await get(url),edges=mb?listenBrainzEdges(body,id,name,25):deezerEdges(body,id,name,25);
  return {state:"ok",seedId:String(id),edges};
 };
}
// Use the exact active-build daily counted aggregates, rather than raw
// observation counts or a truncated public snapshot. One owner or fail.
const selectionSql="with owners as (select owner_id,active_build_id from lde.owner_state where active_build_id is not null), "+
"counts as (select a.id,a.norm_key,a.display_name,sum(d.plays_counted) total,coalesce(sum(d.plays_counted) filter(where d.day_utc >= (now() at time zone 'UTC')::date-89 and d.day_utc <= (now() at time zone 'UTC')::date),0) recent "+
"from owners o join lde.agg_daily_artist d on d.build_id=o.active_build_id join lde.artists a on a.id=d.artist_id and a.owner_id=o.owner_id where (select count(*) from owners)=1 group by a.id,a.norm_key,a.display_name having sum(d.plays_counted)>0), "+
"selected as ((select * from counts order by total desc,id limit 100) union (select * from counts where recent>0 order by recent desc,id limit 40)) "+
"select jsonb_build_object('ownerCount',(select count(*) from owners),'owner',(select owner_id from owners limit 1),'build',(select active_build_id::text from owners limit 1),'at',now(),'seeds',coalesce((select jsonb_agg(jsonb_build_object('id',id::text,'key',norm_key,'name',display_name) order by total desc,id) from selected),'[]'::jsonb),'cache',coalesce((select jsonb_agg(jsonb_build_object('seedKey',c.seed_key,'seedId',c.seed_source_id,'source',c.source,'fetchedAt',c.fetched_at)) from lde.similarity_cache c join owners o on o.owner_id=c.owner_id where (select count(*) from owners)=1),'[]'::jsonb));";
const hex=v=>Buffer.from(JSON.stringify(v),"utf8").toString("hex");
function sql(query){
 try{
  return JSON.parse(execFileSync("psql",["-X","-q","-At","-w","-v","ON_ERROR_STOP=1"],{input:query,encoding:"utf8",stdio:["pipe","pipe","pipe"],timeout:30000,maxBuffer:16000000,
   env:{...process.env,PGDATABASE:process.env.LDE_DATABASE_URL,PGCONNECT_TIMEOUT:"15"}}).trim());
 }catch{throw Error("private_database_unavailable_or_schema_not_installed");}
}
async function main(){
 if(process.argv.slice(2).join(" ")!=="--allow-provider-queries")throw Error("explicit_provider_query_consent_required");
 if(!/^postgres(?:ql)?:\/\//.test(process.env.LDE_DATABASE_URL||""))throw Error("private_database_url_required");
 const v=sql(selectionSql);
 if(v.ownerCount!==1||!v.owner||!v.build||!v.seeds.length)throw Error("single_active_owner_with_daily_projection_required");
 const save=(seed,e)=>{
  const h=hex({owner:v.owner,build:v.build,id:seed.id,key:seed.key,...e});
  return sql("with x as (select convert_from(decode('"+h+"','hex'),'UTF8')::jsonb j), "+
   "written as (insert into lde.similarity_cache(owner_id,seed_key,seed_display,source,seed_source_id,fetched_at,edges) "+
   "select o.owner_id,a.norm_key,a.display_name,x.j->>'source',x.j->>'seedId',(x.j->>'fetchedAt')::timestamptz,x.j->'edges' from x "+
   "join lde.owner_state o on o.owner_id=(x.j->>'owner')::uuid and o.active_build_id=(x.j->>'build')::bigint "+
   "join lde.artists a on a.owner_id=o.owner_id and a.id=(x.j->>'id')::bigint and a.norm_key=x.j->>'key' and a.display_name=x.j->>'seed' "+
   "on conflict(owner_id,seed_key,source) do update set seed_display=excluded.seed_display,seed_source_id=excluded.seed_source_id,fetched_at=excluded.fetched_at,edges=excluded.edges "+
   "where lde.similarity_cache.fetched_at<excluded.fetched_at returning 1) select to_jsonb(exists(select 1 from written));");
 };
 const report=await refreshSimilarity({seeds:v.seeds,cache:v.cache,lookup:createProviderLookup(),save,now:Date.parse(v.at)});
 process.stdout.write("SIMILARITY_REFRESH "+JSON.stringify(report)+"\n");
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{
 // Only fixed codes; no provider response, SQL, query URL, names or keys.
 const allowed=new Set(["explicit_provider_query_consent_required","private_database_url_required","private_database_unavailable_or_schema_not_installed","single_active_owner_with_daily_projection_required","build_changed_or_write_rejected"]);
 process.stderr.write((allowed.has(e?.message)?e.message:"private_refresh_failed")+"\n");process.exitCode=1;
});
