// Local PostgreSQL 17 or diagnostic 18 only. Deterministic, artificial observations.
// Use --legacy to compare m1 without Spotify consolidation or cache savings.
import {readFileSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {livePlan} from "../import/spotify-gate.mjs";
import {budget} from "../spotify-rehearse.mjs";
import {profileSQL,metadataProfile} from "../import/storage-profile.mjs";
import assert from "node:assert/strict";
import {Cluster,lit} from "../db/pg-harness.mjs";
import {O} from "../db/scale-history.mjs";

const c=new Cluster(), db=c.createDb("deep_scale"), o=lit(O);
const sql=s=>c.sql(s,{db});
const disjoint=process.argv.includes("--disjoint");
const before=process.argv.includes("--before");
const ambiguous=process.argv.includes("--ambiguous");
const major=Number(sql("select current_setting('server_version_num')::int/10000"));
const MiB=1048576;
// Synthetic 185c7a6 control, identical on PG17 and PG18.
const control={
  baseline:"6f26a6e85c4139396d39fcb9701f0b3785539f788741201d74624950d02a4cdb",
  first:"c57ac28f04374a97bf24c32f4812711d2638ebd862c08dbc51617886b3e32885",
  next:"926f585363ace16cc4589e15b334ed62f3f6fde8c89085af82c0c6e6c4a711ae",
  rollback:"e025b5b79254a8c5da693ab8cd4261aa1015b7771ace80e794083a22078ae14f",
};
let baseline,peak=0,spill=0;
const legacy=process.argv.includes("--legacy");
function measure(phase) {
  const bytes=Number(sql("select pg_database_size(current_database())"));
  peak=Math.max(peak,bytes);
  if(phase==="baseline post-commit") baseline=bytes;
  console.log(phase,bytes,(bytes/1048576).toFixed(2));
}
function load(source,key,n,offset=0){
  const spotify=source==="spotify_extended", lf=source==="lastfm_export";
  // First 96k scrobbles overlap natural Spotify plays. Last.fm then
  // continues on distinct dates. Companion has its own recent catalog.
  const instant=spotify?"'2013-01-01'::timestamptz+i*interval '32 minutes'":
    lf?"case when i<=96000 then '2013-01-01'::timestamptz+i*interval '32 minutes' else '2019-01-01'::timestamptz+i*interval '21 minutes' end":
    "'2026-09-01'::timestamptz+i*interval '45 minutes'";
  // Label 1,000 adjacent repeat boundaries. Each scrobble is the END
  // of the preceding Spotify observation, not the next identical track.
  const instantSQL=ambiguous&&spotify?
    `case when i between 96001 and 97000 then '2013-01-01'::timestamptz+(i-96000)*interval '32 minutes'-(180000+i%90*1000)*interval '1 millisecond' else ${instant} end`:instant;
  sql(`
    insert into lde.import_batches(owner_id,source_kind,parser_version,manifest_sha256,manifest,options,
      rows_expected,chunks_expected,rows_received,rows_inserted,status,committed_at)
    values(${o},'${source}','synthetic',sha256('${key}'::bytea),'{}','{}',${n},1,${n},${n},'committed',now());
    insert into lde.source_tracks(owner_id,source_kind,key_hash,artist_raw,track_raw,album_raw,provider_uri,recording_id)
      select ${o},'${source}',decode(md5('${source}'||r.id),'hex'),a.display_name,r.title,'Synthetic Album '||r.id%3000,
        ${spotify?"'spotify:track:'||left(md5(r.id::text),22)":"null"},r.id
      from lde.recordings r join lde.artists a on a.id=r.artist_id
      where r.id<=${lf?36000:spotify?48000:3000} on conflict do nothing;
    with g as (select i,${instantSQL}${disjoint&&spotify?" + interval '10 minutes'":""} t,180000+(i%90)*1000 ms,
      ${lf?"1+i%36000":spotify?`case when i between 96001 and ${ambiguous?97000:96000} then 1+(i-96000)%36000 when i<=96000 then 1+i%36000 else 1+i%48000 end`:"1+i%3000"} rid
      from generate_series(${offset+1},${offset+n}) i)
    insert into lde.observations(owner_id,batch_id,source_kind,record_key,source_track_id,content,
      ts_raw,ts_basis,start_est,ms_played,reason_start,reason_end,skipped,offline,private_session)
      select ${o},(select max(id) from lde.import_batches),'${source}',decode(md5('${key}'||i),'hex'),st.id,'music',
        ${spotify?"t+ms*interval '1 millisecond','end'":"t,'start'"},t,${lf?"null":"ms"},1,1,false,false,false
      from g join lde.source_tracks st on st.source_kind='${source}' and st.recording_id=g.rid;
    ${!lf&&!spotify?`insert into lde.companion_observations
      select id,${o},null,id,1,start_est+ms_played*interval '1 millisecond',0,0,0
      from lde.observations where batch_id=(select max(id) from lde.import_batches);`:""}
    vacuum analyze;`);
  measure(key);
}
// Run separately from capacity sampling. Only disposable synthetic copies.
// Mix 128 tenants in the same time range to stress narrower keys and BRIN.
function indexStudy(){
  for(const mixed of [false,true]){
    sql(`create unlogged table public.probe as
      select case when ${mixed} then md5((id%128)::text)::uuid else owner_id end owner_id,
        case when ${mixed} then batch_id*128+id%128 else batch_id end batch_id,
        t_sort,content,source_kind,record_key,id,repeat('x',62) padding
      from lde.observations order by id;
      analyze public.probe;`);
    const owner=mixed?"md5('0')::uuid":o;
    for(const [name,index,predicate] of [
      ["time","(owner_id,t_sort)","t_sort>='2015-03-01' and t_sort<'2015-04-01'"],
      ["timeOnly","(t_sort)","t_sort>='2015-03-01' and t_sort<'2015-04-01'"],
      ["music","(owner_id,t_sort) where content='music'","t_sort>='2015-03-01' and t_sort<'2015-04-01'"],
      ["batch","(owner_id,batch_id)","batch_id="+(mixed?384:3)],
      ["batchOnly","(batch_id)","batch_id="+(mixed?384:3)],
      ["range","using brin(batch_id) with(pages_per_range=16)","batch_id="+(mixed?384:3)]
    ]){
      sql(`create index candidate on public.probe ${index}`);
      const bytes=Number(sql("select pg_relation_size('public.candidate')"));
      const query=`explain (analyze,buffers,format json) select id from public.probe
        where owner_id=${owner} and content='music' and ${predicate} limit 20000`;
      const runs=Array.from({length:3},()=>JSON.parse(sql(query))[0]).sort((a,b)=>a["Execution Time"]-b["Execution Time"]);
      const p=runs[1].Plan;
      console.log("candidate",mixed,name,bytes,p.Plans[0]["Node Type"],p["Actual Rows"],
        p["Shared Hit Blocks"]+p["Shared Read Blocks"],runs[1]["Execution Time"]);
      sql("drop index public.candidate");
    }
    sql("drop table public.probe");
  }
}
function processAll(label){
  const start=Number(sql("select pg_database_size(current_database())"));
  // Sample after every committed unit, including before cleanup.
  // pg_stat_database can defer publishing until CALL returns. Bound spill
  // by summing every temporary file per unit in this synthetic cluster.
  sql(`set log_temp_files=0;
    set log_min_error_statement=panic;
    create or replace procedure public.deep_run() language plpgsql as $$
    declare u jsonb; snap json; started timestamptz; tag text;

    begin
      for i in 1..2000 loop
        select coalesce(left(plan[steps_done+1],1),'?') into tag from lde.proj_runs where status='building';
        raise log 'synthetic-unit % %',i,coalesce(tag,(select phase from lde.auto_state));
        started:=clock_timestamp();
        u:=lde._auto_work(${o});
        exit when not (u->>'did')::boolean;
        insert into public.samples select i,case when u->>'action'='step' then phase else u->>'action' end,pg_database_size(current_database()),coalesce(tag,u->>'action'),extract(epoch from clock_timestamp()-started)*1000 from lde.auto_state;
        if exists(select from lde.proj_runs where status='building' and plan[steps_done+1]='c') then
          insert into public.scratch select pg_total_relation_size(to_regclass('lde.proj_packed_r'||id))
            from lde.proj_runs where status='building';
        end if;
        if u->>'action'='projection_complete' then
          select (${profileSQL}) into snap;
          insert into public.profiles values(snap);
        end if;
        commit;
        exit when u->>'action'='failure';
      end loop;
    end $$;
    truncate public.samples,public.profiles,public.scratch;
    call public.deep_run();`);
  console.log(label,sql("select action,round(max(bytes)/1048576.0,2) from public.samples group by action order by min(i)"));
  peak=Math.max(peak,Number(sql("select max(bytes) from public.samples")));
  console.log("timings",label,sql("select tag,round(sum(ms)),round(max(ms)) from public.samples group by tag order by tag"));
  const hash=sql("select metrics->>'projection_hash' from lde.proj_runs where status='complete'");
  console.log("hashes",label,hash);
  if(!legacy&&!ambiguous&&!disjoint) assert.equal(hash,control[label],label);
  let unit=0,tag;
  const byTag={};
  const log=readFileSync(c.dir+"/log","utf8");
  assert.match(log,/synthetic-unit 1/);
  for(const line of log.split("\n")){
    const marker=/LOG: .*synthetic-unit [0-9]+ (\w+)/.exec(line);
    if(marker){unit=0;tag=marker[1];}
    const match=/temporary file: .*size (\d+)/.exec(line);
    if(match) unit+=Number(match[1]);
    if(tag) byTag[tag]=Math.max(byTag[tag]||0,unit);
    spill=Math.max(spill,unit);
  }
  console.log("spill profile",JSON.stringify(byTag));
  console.log("max unit spill",spill);
  console.log("scratch",label,sql("select max(bytes) from public.scratch"));
  console.log("profile",label,sql("select snap from public.profiles"));
  const state=sql("select phase,coalesce(last_error,'') from lde.auto_state");
  console.log(state,sql("select metrics->>'listens',metrics->>'spotify_links' from lde.builds where status='active'"));
  assert.equal(state,"idle|");
  measure(label+" post-commit");
  if(!legacy&&!before&&["first","next"].includes(label)){
    const build=Number(sql("select max(bytes) from public.samples where action='projection_started'"))-start;
    const staged=Number(sql("select max(bytes) from public.samples"))-start;
    const served=Number(sql("select pg_database_size(current_database())"))-start;
    console.log("incremental bytes",label,{build,staged,served});
    assert.ok(build>0 && build<375000*64);
    assert.ok(staged>=build && staged<375000*187);
    assert.ok(served<228000*220);
  }
  assert.equal(sql(`select lde._auto_due(${o})`),"");
}
try{
  assert.ok([17,18].includes(major));
  console.log({before,major,ambiguous,disjoint});
  if(before){
    c.bootstrap(db,{upTo:"20261214090000_lm2_artist_tracks_around.sql"});
    sql(execFileSync("git",["show","185c7a669a4152e4f9a288d467125c12a54bcb4c:supabase/migrations/20261215090000_lde_deep_listening.sql"],{encoding:"utf8"}));
  } else c.bootstrap(db);
  sql(`create table public.scratch(bytes bigint);create table public.profiles(snap json);create table public.samples(i int,action text,bytes bigint,tag text,ms numeric);
    insert into auth.users(id) values(${o});
    insert into lde.owner_state(owner_id) values(${o});
    insert into lde.reviewed_matcher_config(owner_id,enabled,deep_enabled) values(${o},true,${!legacy});
    select lde._auto_configure(${o},true,'Europe/Athens',0,0,0,'ENABLE AUTOMATIC PROCESSING');
    insert into lde.artists(owner_id,display_name,norm_key)
      select ${o},'Synthetic Artist '||i,'synthetic artist '||i from generate_series(1,8000)i;
    insert into lde.recordings(owner_id,artist_id,title,norm_key,work_key)
      select ${o},1+(i-1)/6,'Synthetic Recording '||i,'synthetic recording '||i,'synthetic recording '||i
      from generate_series(1,48000)i;`);
  measure("catalog");
  load("lastfm_export","lastfm",144000);
  load("companion","device",3000);
  if(process.argv.includes("--indexes")){
    load("spotify_extended","spotify",228000);
    indexStudy();
  } else runHistory();
}finally{c.stop()}

function runHistory(){
  processAll("baseline");
  const digest=()=>sql(`select md5(string_agg(md5(l::text),'' order by id))
    from (select id,recording_id,ts_start,ts_end,ms_played,qualification,source_mask,flags
    from lde._canonical where build_id=(select id from lde.builds where status='active') and id<=147000) l`);
  const original=digest();
  let generic;
  if(!legacy){
    const cap=c.as("authenticated","select public.lde_capacity_status();",{db,sub:O,json:true});
    cap.database_bytes=Math.max(135*MiB,cap.database_bytes);
    const rows=Array.from({length:228000},(_,i)=>{
      const r=1+(i+1)%(i<96000?36000:48000);
      return {content:"music",artist:"Synthetic Artist "+Math.ceil(r/6),track:"Synthetic Recording "+r,
        album:"Synthetic Album "+r%3000,uri:"spotify:track:"+String(r).padStart(22,"0")};
    });
    try{generic=livePlan({chunks:[{rows}],report:{files:{},records:{}}},cap);}
    catch(e){assert.equal(e.code,"lde_capacity_projected_stop");generic=e.detail;}
    console.log("generic",generic);
  }
  const startLoad=performance.now();
  load("spotify_extended","spotify",228000);
  console.log("load ms",Math.round(performance.now()-startLoad));
  console.log("indexes",sql("select indexrelname, pg_relation_size(indexrelid) from pg_stat_user_indexes where schemaname='lde' and relname='observations'"));
  for(const [name,where] of Object.entries({
    month:"t_sort>='2015-03-01' and t_sort<'2015-04-01'",
    track:"source_track_id=54000",
    batch:"batch_id=3 limit 1000",
    dedup:"source_kind='spotify_extended' and record_key=decode(md5('spotify1'),'hex')"
  })){
    const plan=JSON.parse(sql(`explain (analyze,buffers,format json) select id from lde.observations where owner_id=${o} and ${where}`))[0];
    const node=plan.Plan;
    console.log("plan",name,node["Node Type"],node.Plans?.[0]?.["Index Name"]||node["Index Name"],node["Actual Rows"],node["Shared Hit Blocks"]+node["Shared Read Blocks"],plan["Execution Time"]);
  }
  console.log("metadata",metadataProfile(sql));
  processAll("first");
  load("companion","update",60,3000);
  processAll("next");
  assert.equal(Number(sql("select count(*) from lde.observations")),375060);
  if(!legacy){
    const [tp,fp]=sql(`select count(*) filter(where observation_id=147000+listen_id and listen_id between ${ambiguous?1001:1} and 96000),
      count(*) filter(where observation_id<>147000+listen_id or listen_id not between ${ambiguous?1001:1} and 96000)
      from lde.listen_evidence where match_rule=2 and build_id=(select id from lde.builds where status='active')`).split("|").map(Number);
    console.log("truth",{tp,fp,fn:(disjoint?0:96000)-tp});
    assert.equal(tp,disjoint?0:ambiguous?95000:96000);
    assert.equal(fp,0);
  }
  if(!legacy){
    const batch=Number(sql("select id from lde.import_batches where source_kind='spotify_extended'"));
    let done=false;
    for(let i=0;i<13 && !done;i++){
      const start=performance.now();
      const response=c.as("authenticated",`select public.lde_import_rollback(${batch},20000);`,{db,sub:O,json:true});
      done=response.done;
      measure("undo "+(i+1));
      console.log("undo ms",Math.round(performance.now()-start));
    }
    assert.ok(done);
    processAll("rollback");
    assert.equal(digest(),original);
    assert.equal(sql("select count(*) from lde.observations"),"147060");
    // Sensitivity only. Do not mix measured spill into the independent gate.
    console.log("generic plus growth and observed spill",generic.peak+30*MiB+spill);
    console.log("measured",budget({restored:baseline,peak,current:135*MiB,growth:30*MiB,spill}),{approval:false});
    assert.equal(sql("select metrics->>'listens' from lde.builds where status='active'"),"147060");
  }
}
