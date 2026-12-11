// Run only on an owner's trusted private machine, never CI or GitHub Actions.
// The database connection stays in the child process environment, not argv.
// Only artist names/IDs are sent to the explicitly consented providers.
import {spawnSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {normalizeArtistKey} from "../../../js/listening-data/provider.js";
import {normalizeSimilarityEntry} from "../../../js/listening-data/similarity-cache.js";
import {refreshPrivateSimilarity} from "./refresh.mjs";
const enc=s=>"convert_from(decode('"+Buffer.from(String(s),"utf8").toString("base64")+"','base64'),'UTF8')";
const env=process.env;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if(env.CI||env.GITHUB_ACTIONS)throw Error("private_worker_forbidden_in_ci");
if(!process.argv.includes("--refresh")||!process.argv.includes("--allow-provider-queries"))throw Error("explicit_refresh_and_provider_consent_required");
if(!/^postgres(?:ql)?:\/\//.test(env.LDE_DATABASE_URL||"")||!uuid.test(env.LDE_SIMILARITY_OWNER_ID||""))throw Error("private_database_and_owner_required");
const owner=enc(env.LDE_SIMILARITY_OWNER_ID)+"::uuid";
const safeEnv={...env,PGDATABASE:env.LDE_DATABASE_URL,PGCONNECT_TIMEOUT:"10",PGSSLMODE:"require",PGOPTIONS:"-c statement_timeout=30000"};
delete safeEnv.LDE_DATABASE_URL;
function query(sql){
 const p=spawnSync("psql",["-X","-q","-At","-w","-v","ON_ERROR_STOP=1"],{env:safeEnv,input:sql,encoding:"utf8",stdio:["pipe","pipe","pipe"],timeout:45000,maxBuffer:16*1024*1024});
 if(p.status!==0||p.error)throw Error("private_database_error");
 try{return JSON.parse(p.stdout.trim());}catch{throw Error("private_database_invalid_response");}
}
const preflight=query("select json_build_object('owner',exists(select 1 from lde.owner_state where owner_id="+owner+" and active_build_id is not null),'cache',to_regclass('lde.similarity_cache') is not null);");
if(!preflight.owner||!preflight.cache)throw Error("private_store_not_ready");
const store={
 async seeds(){
  // Active build only; daily counted plays, not raw observations or source totals.
  const rows=query("with totals as (select a.display_name,sum(g.plays_counted) total,sum(case when g.day_utc >= (now() at time zone 'UTC')::date-89 and g.day_utc <= (now() at time zone 'UTC')::date then g.plays_counted else 0 end) recent from lde.owner_state s join lde.agg_daily_artist g on g.build_id=s.active_build_id join lde.artists a on a.id=g.artist_id and a.owner_id=s.owner_id where s.owner_id="+owner+" group by a.display_name having sum(g.plays_counted)>0), top_all as (select display_name from totals order by total desc,display_name limit 100), top_recent as (select display_name from totals where recent>0 order by recent desc,display_name limit 40) select coalesce(json_agg(display_name),'[]') from (select display_name from top_all union select display_name from top_recent) x;");
  return rows;
 },
 async entries(){return query("select coalesce(json_agg(json_build_object('seed',seed_display,'seedId',seed_source_id,'source',source,'state','ok','fetchedAt',fetched_at,'edges',edges)),'[]') from lde.similarity_cache where owner_id="+owner+";");},
 async save(raw){
  const e=normalizeSimilarityEntry(raw),values=[owner,enc(normalizeArtistKey(e.seed)),enc(e.seed),enc(e.source),enc(e.seedId),enc(e.fetchedAt)+"::timestamptz",enc(JSON.stringify(e.edges))+"::jsonb"];
  return query("with changed as (insert into lde.similarity_cache(owner_id,seed_key,seed_display,source,seed_source_id,fetched_at,edges) values ("+values.join(",")+") on conflict(owner_id,seed_key,source) do update set seed_display=excluded.seed_display,seed_source_id=excluded.seed_source_id,fetched_at=excluded.fetched_at,edges=excluded.edges where lde.similarity_cache.fetched_at <= excluded.fetched_at-interval '30 days' returning 1) select to_json(exists(select 1 from changed));");
 }
};
const allowed=new Set(["musicbrainz.org","api.listenbrainz.org","api.deezer.com"]),blocked=new Set();let last=0,requests=0;
async function get(url){
 if(url.protocol!=="https:"||!allowed.has(url.hostname)||url.username||url.password||url.port)throw Error("unsafe_provider_url");
 if(blocked.has(url.hostname)||requests>=560)throw Error("provider_stopped");
 const wait=last+1100-Date.now();if(wait>0)await sleep(wait);last=Date.now();requests++;
 const r=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(15000),headers:{"User-Agent":"ListeningMirror/1.0 (https://github.com/mr-tanq/concerts)","Accept":"application/json"}});
 if(!r.ok){if([401,403,429,503].includes(r.status))blocked.add(url.hostname);await r.body?.cancel();throw Error("provider_http");}
 const chunks=[];let size=0;
 for await(const b of r.body){size+=b.byteLength;if(size>2000000)throw Error("provider_response_too_large");chunks.push(Buffer.from(b));}
 const body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
 if(body?.error)throw Error("provider_error");
 return body;
}
try{
 const report=await refreshPrivateSimilarity({store,get,allowProviderQueries:true});
 console.log(JSON.stringify({...report,requests}));
}catch{console.error("similarity_refresh_failed");process.exitCode=1;}
