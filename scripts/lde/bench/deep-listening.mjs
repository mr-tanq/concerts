// Local PostgreSQL 17 only. Deterministic, artificial observations.
// Use --legacy to compare m1 without Spotify consolidation or cache savings.
import assert from "node:assert/strict";
import {Cluster,lit} from "../db/pg-harness.mjs";
import {O} from "../db/scale-history.mjs";

const c=new Cluster(), db=c.createDb("deep_scale"), o=lit(O);
const sql=s=>c.sql(s,{db});
const disjoint=process.argv.includes("--disjoint");
const legacy=process.argv.includes("--legacy");
function measure(phase) {
  const bytes=Number(sql("select pg_database_size(current_database())"));
  console.log(phase,bytes,(bytes/1048576).toFixed(2));
}
function load(source,key,n,offset=0){
  const spotify=source==="spotify_extended", lf=source==="lastfm_export";
  // First 96k scrobbles overlap natural Spotify plays. Last.fm then
  // continues on distinct dates. Companion has its own recent catalog.
  const instant=spotify?"'2013-01-01'::timestamptz+i*interval '32 minutes'":
    lf?"case when i<=96000 then '2013-01-01'::timestamptz+i*interval '32 minutes' else '2019-01-01'::timestamptz+i*interval '21 minutes' end":
    "'2026-09-01'::timestamptz+i*interval '45 minutes'";
  sql(`
    insert into lde.import_batches(owner_id,source_kind,parser_version,manifest_sha256,manifest,options,
      rows_expected,chunks_expected,rows_received,rows_inserted,status,committed_at)
    values(${o},'${source}','synthetic',sha256('${key}'::bytea),'{}','{}',${n},1,${n},${n},'committed',now());
    insert into lde.source_tracks(owner_id,source_kind,key_hash,artist_raw,track_raw,album_raw,provider_uri,recording_id)
      select ${o},'${source}',decode(md5('${source}'||r.id),'hex'),a.display_name,r.title,'Synthetic Album '||r.id%3000,
        ${spotify?"'spotify:track:'||left(md5(r.id::text),22)":"null"},r.id
      from lde.recordings r join lde.artists a on a.id=r.artist_id
      where r.id<=${lf?36000:spotify?48000:3000} on conflict do nothing;
    with g as (select i,${instant}${disjoint&&spotify?" + interval '10 minutes'":""} t,180000+(i%90)*1000 ms,
      ${lf?"1+i%36000":spotify?"case when i<=96000 then 1+i%36000 else 1+i%48000 end":"1+i%3000"} rid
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
function processAll(label){
  // Sample after every committed unit, including before cleanup.
  sql(`create or replace procedure public.deep_run() language plpgsql as $$
    declare u jsonb;
    begin
      for i in 1..2000 loop
        u:=lde._auto_work(${o});
        exit when not (u->>'did')::boolean;
        insert into public.samples select i,case when u->>'action'='step' then phase else u->>'action' end,pg_database_size(current_database()) from lde.auto_state;
        commit;
        exit when u->>'action'='failure';
      end loop;
    end $$;
    truncate public.samples;
    call public.deep_run();`);
  console.log(label,sql("select action,round(max(bytes)/1048576.0,2) from public.samples group by action order by min(i)"));
  const state=sql("select phase,coalesce(last_error,'') from lde.auto_state");
  console.log(state,sql("select metrics->>'listens',metrics->>'spotify_links' from lde.builds where status='active'"));
  assert.equal(state,"idle|");
  measure(label+" post-commit");
  assert.equal(sql(`select lde._auto_due(${o})`),"");
}
try{
  assert.equal(sql("select current_setting('server_version_num')::int/10000"),"17");
  c.bootstrap(db);
  sql(`create table public.samples(i int,action text,bytes bigint);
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
  processAll("baseline");
  load("spotify_extended","spotify",228000);
  processAll("first");
  load("companion","update",60,3000);
  processAll("next");
  assert.equal(Number(sql("select count(*) from lde.observations")),375060);
  if(!legacy) assert.equal(sql("select metrics->>'spotify_links' from lde.builds where status='active'"),disjoint?"0":"96000");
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
    assert.equal(sql("select count(*) from lde.observations"),"147060");
    assert.equal(sql("select metrics->>'listens' from lde.builds where status='active'"),"147060");
  }
}finally{c.stop()}
