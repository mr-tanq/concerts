import test from "node:test";
import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {Cluster,skipUnlessPostgres,lit} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
import {parseExport} from "../../../js/lde/spotify-extended-parser.js";
import {psqlTransport} from "../import/psql-transport.mjs";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {backup} from "../backup/lde-backup.mjs";
import {attestBackup,guardedSpotify} from "../import/spotify-gate.mjs";

test("Deep Listening: gated resume, approved triples, uncertainty, swap and LIFO undo",
 {skip:skipUnlessPostgres()}, async t=>{
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("deep"); c.bootstrap(db);
  const a=randomUUID(), b=randomUUID(), o=lit(a), api=owner(c,db,a);
  const q=s=>c.sql(s,{db});
  q(`insert into auth.users(id) values(${o}),(${lit(b)})`);
  const base=Date.parse("2023-12-31T23:59:59Z");
  const iso=seconds=>new Date(base+seconds*1000).toISOString();
  const lf=(track,n)=>row(track+n,{track,ts:iso(n),ts_basis:"start",ms_played:null,
    reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null});
  const rows=[lf("Boundary",0),lf("Triple",600),lf("Pair",1200),lf("Ambiguous",1800),
    lf("Ambiguous",1801),lf("Offline",2400),lf("Seek",3000),lf("Pause",3600),lf("Unknown",4200)];
  api.importAll(rows,{source:"lastfm_export"});
  api.call("lde_device_ingest_set","true",lit("ENABLE COMPANION HISTORY UPLOADS"));
  const pc=api.call("lde_device_pairing_code",lit("Synthetic phone")), token=randomBytes(32);
  const dev=c.as("anon",`select public.lde_device_pair(${lit(pc.code)},${lit(createHash("sha256").update(token).digest("hex"))});`,{db,json:true});
  function device(seq,track,n){
    const play={id:randomUUID(),seq,source:"spotify_android",artist:"Synthetic Artist",track,
      album:"Synthetic Album",media_id:"spotify:track:synthetic"+seq,duration_ms:200000,played_ms:190000,
      start_ms:base+n*1000,end_ms:base+n*1000+190000,utc_offset_min:0,end_reason:"TRACK_CHANGE",flags:0};
    const result=c.as("anon",`select public.lde_device_upload(${lit(dev.device_id)}::uuid,${lit(token.toString("hex"))},${lit(JSON.stringify([play]))}::jsonb);`,{db,json:true});
    assert.equal(result.accepted,1);
  }
  device(1,"Triple",600);
  const drain=()=>{
    q("call lde.auto_tick(20000)");
    assert.equal(q("select phase,coalesce(last_error,'') from lde.auto_state"),"idle|");
  };
  api.call("lde_auto_configure","p_enabled=>true","p_timezone=>'UTC'","p_quiet_minutes=>0",
    "p_min_interval_minutes=>0","p_confirm=>'ENABLE AUTOMATIC PROCESSING'");
  drain();
  const id=()=>q("select id from lde.builds where status='active'");
  const proposal=JSON.parse(q(`select lde._reviewed_pair_list(${o})`)).pairs[0];
  q(`select lde._reviewed_pair_approve(${o},${id()},${proposal.companion_id},${proposal.lastfm_id},'APPROVE REVIEWED LISTEN PAIR');
    select lde._reviewed_matcher_enable(${o},true,'CHANGE REVIEWED MATCHER');
    select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING')`);
  drain();
  const before=id();
  assert.equal(q(`select count(*) from lde._canonical where build_id=${before}`),"9");
  const sp=(track,n,extra={})=>({ts:iso(n+191),ms_played:191000,master_metadata_album_artist_name:"Synthetic Artist",
    master_metadata_track_name:track,master_metadata_album_album_name:"Synthetic Album",
    reason_start:"trackdone",reason_end:"trackdone",offline:false,skipped:false,...extra});
  const parsed=await parseExport([{name:"Streaming_History_Audio_0.json",data:[
    sp("Boundary",1),sp("Ambiguous",1800),
    sp("Audio podcast",5400,{episode_name:"Spoken"})]},
    {name:"Streaming_History_Video_sensitive.json",data:[
    sp("Triple",600),sp("Pair",1201),sp("Video podcast",5700,{episode_name:"Spoken video"}),
    sp("Offline",2400,{offline:true}),sp("Seek",3000,{reason_end:"fwdbtn"}),
    sp("Pause",3610),sp("Unknown",4200,{ms_played:null,ts:iso(4200)}),
    sp("Repeat",4800),sp("Repeat",5100)]}],{chunkSize:3});
  assert.deepEqual(parsed.report.content,{music:10,podcast:2});
  assert.doesNotMatch(JSON.stringify(parsed.manifest),/sensitive/);
  const dir=mkdtempSync(join(tmpdir(),"deep-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const archive=join(dir,"vault.ldebak");
  process.env.LDE_DATABASE_URL=`postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
  process.env.LDE_BACKUP_PASSPHRASE=randomUUID();
  backup({out:archive});
  const transport=psqlTransport(c,db,a), opts={backupAt:attestBackup(archive),reviewed:true};
  const run=extra=>guardedSpotify(parsed,transport,{...opts,...extra});
  await assert.rejects(run({backupAt:0}),/backup_required/);
  await assert.rejects(guardedSpotify(parsed,psqlTransport(c,db,b),opts),/not_ready/);
  assert.equal(q("select has_table_privilege('authenticated','lde.reviewed_matcher_config','update')"),"f");
  assert.equal(q("select has_function_privilege('anon','public.lde_capacity_status()','execute')"),"f");
  const partial=await run({maxChunks:1});
  assert.equal(partial.status,"staging");
  assert.equal(owner(c,db,b).call("lde_capacity_status").deep.batch,null);
  assert.equal(id(),before);
  assert.match(c.sqlError(`select lde._deep_configure(${o},false,'CHANGE DEEP LISTENING')`,{db}),/batch_in_progress/);
  const uploaded=await run();
  assert.equal(uploaded.sent,3);
  assert.equal((await run()).already,true);
  assert.equal(id(),before);
  assert.match(api.callError("lde_build_start",lit("replace")),/requires_blue_green/);
  const building=api.call("lde_build_start",lit("blue_green"));
  assert.equal(building.mode,"blue_green");
  assert.match(api.callError("lde_build_activate",building.build_id),/incomplete/);
  // Stop immediately before swapping. A malformed evidence record must
  // abort activation, leaving the old build and projection untouched.
  q(`do $$ begin for i in 1..100 loop
    exit when (select phase='swapping' from lde.auto_state);
    perform lde._auto_work(${o});
  end loop; end $$`);
  assert.equal(q("select phase from lde.auto_state"),"swapping");
  assert.equal(id(),before);
  // Tamper without changing cardinality. The array representation must
  // preserve the logical primary key even without a per-listen index.
  const keyCheck=c.sqlError(`begin;
    update lde.listen_blocks set items[2]=items[1]
      where build_id=${building.build_id} and cardinality(items)>1;
    set local role authenticated;
    select set_config('request.jwt.claims',${lit(JSON.stringify({sub:a,role:"authenticated"}))},true);
    select public.lde_build_activate(${building.build_id});
    rollback;`,{db});
  assert.match(keyCheck||"",/invariant_failed/);
  assert.equal(id(),before);
  const damaged=q(`select min(observation_id) from lde.listen_evidence where build_id=${building.build_id} and match_rule=2`);
  q(`update lde.listen_evidence set match_rule=9 where build_id=${building.build_id} and observation_id=${damaged}`);
  assert.match(api.callError("lde_build_activate",building.build_id),/invariant_failed/);
  assert.equal(id(),before);
  q(`update lde.listen_evidence set match_rule=2 where build_id=${building.build_id} and observation_id=${damaged}`);
  drain();
  const current=id();
  const stats=api.call("lde_stats",lit("all"));
  assert.equal(stats.meta.spotify_links,2);
  const runId=stats.meta.projection_run_id;
  // A repeated key just after flushing a block must abort the whole write.
  assert.match(c.sqlError(`select lde._store_entities(p,1900::smallint,array(
    select row(2,least(i,513),1,0,0,0,1,1,1,null,null,1)::lde.entity_agg
    from generate_series(1,514) i order by i)) from lde.proj_runs p where p.id=${runId}`,{db}),/lde_duplicate_entity/);
  assert.equal(q(`select count(*) from lde.proj_blocks where run_id=${runId} and year=1900`),"0");
  assert.match(c.sqlError(`select lde._store_entities(p,0::smallint,
    array[row(2,17,1,0,0,0,1,1,1,null,null,1)::lde.entity_agg],2)
    from lde.proj_runs p where p.id=${runId}`,{db}),/lde_duplicate_entity/);
  assert.equal(q(`select count(*) from lde._entities e join lde.recordings r on e.entity_id=r.id
    where e.run_id=${runId} and e.kind=2 and e.year=0 and r.title='Repeat'
      and e.qualified=2 and e.ms_measured=382000`),"1");
  assert.equal(q(`select count(distinct kind) from lde._entities where run_id=${runId}
    and year=0 and kind in (1,3) and ms_measured>=382000`),"2");
  assert.equal(q(`select count(*) from lde.mart_wrapped where run_id=${runId} and year=2024 and doc::text like '%Repeat%'`),"1");
  assert.equal(q(`select count(*) from lde.proj_affinity where run_id=${runId} and plays>=2`),"1");
  assert.equal(stats.meta.reviewed_pairs,1);
  assert.equal(q("select has_table_privilege('authenticated','lde.proj_packed','select')"),"f");
  assert.equal(q("select has_function_privilege('authenticated','lde._deep_configure(uuid,boolean,text)','execute')"),"f");
  assert.notEqual(current,before);
  assert.equal(q(`select metrics->>'reviewed_pairs',metrics->>'spotify_links',metrics->>'listens' from lde.builds where id=${current}`),"1|2|17");
  assert.equal(q(`select count(*),count(distinct listen_id) from lde.listen_evidence where role=2 and build_id=${current}`),"3|2");
  assert.equal(q(`select ms_played,bit_count(source_mask::integer::bit(16)) from lde._canonical where id=${proposal.companion_id} and build_id=${current}`),"191000|3");
  assert.equal(q(`select count(*) from lde.review_items where build_id=${current} and kind='spotify_ambiguous'`),"7");
  assert.equal(q(`select count(*) from lde._canonical l join lde.recordings r on r.id=l.recording_id
    where l.build_id=${current} and r.title='Unknown' and l.ms_played is null`),"2");
  device(2,"Later",6000);
  await assert.rejects(run({rollback:uploaded.batch+1}),/rollback_mismatch/);
  assert.equal((await run({rollback:uploaded.batch})).done,true);
  drain();
  assert.equal(q("select count(*) from lde.observations where source_kind='companion'"),"2");
  assert.equal(q("select metrics->>'reviewed_pairs',metrics->>'listens' from lde.builds where status='active'"),"1|10");
  assert.equal(api.call("lde_auto_status").inputs_changed,false);
});

test("strict-v2 vetoes a repeat boundary even across UTC months and preserves independent evidence",
 {skip:skipUnlessPostgres()},t=>{
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("anchors"); c.bootstrap(db);
  const a=randomUUID(),o=lit(a),api=owner(c,db,a),sql=s=>c.sql(s,{db});
  sql(`insert into auth.users(id) values(${o})`);
  const ts=s=>new Date(Date.parse("2024-06-01T00:00:00Z")+s*1000).toISOString();
  const lf=track=>row("lf"+track,{track,ts:ts(0),ts_basis:"start",ms_played:null,
    reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null});
  api.importAll(["Boundary","Start","End","Offline","Partial"].map(lf),{source:"lastfm_export"});
  const sp=(track,end,extra={})=>row(track+end,{track,ts:ts(end),...extra});
  api.importAll([sp("Boundary",0),sp("Boundary",200),sp("Start",201),sp("End",0),
    sp("Offline",200,{offline:true}),sp("Partial",200,{skipped:true})]);
  sql(`select lde._reviewed_matcher_enable(${o},true,'CHANGE REVIEWED MATCHER');
    select lde._auto_configure(${o},true,'UTC',0,0,0,'ENABLE AUTOMATIC PROCESSING');
    select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING');
    call lde.auto_tick(20000);`);
  assert.equal(sql("select phase from lde.auto_state"),"idle");
  assert.equal(sql("select count(*) from lde._canonical"),"10");
  assert.equal(sql("select count(*) from lde.observations"),"11");
  assert.equal(sql(`select r.title from lde.listen_evidence e join lde._canonical l
    on l.build_id=e.build_id and l.id=e.listen_id join lde.recordings r on r.id=l.recording_id
    where e.match_rule=2`),"Start");
  assert.equal(sql("select count(*) from lde.listens"),"0");
  assert.equal(sql("select sum(cardinality(items)) from lde.listen_blocks"),"10");
  for(const name of ["listen_blocks","proj_blocks","_canonical","_entities"])
    assert.equal(sql(`select has_table_privilege('authenticated','lde.${name}','select')`),"f");
  assert.equal(api.call("lde_stats",lit("all")).meta.spotify_matcher,"strict-v2");
});

test("packing changes neither owner reads nor projection hashes across two format switches",
 {skip:skipUnlessPostgres()},t=>{
  const c=new Cluster(); t.after(()=>c.stop());
  const db=c.createDb("formats"); c.bootstrap(db);
  const a=randomUUID(),o=lit(a),api=owner(c,db,a),sql=s=>c.sql(s,{db});
  sql(`insert into auth.users(id) values(${o})`);
  const plays=Array.from({length:1030},(_,i)=>row("block"+i,{
    track:"Synthetic "+i,album:"Group "+i%7,ts:new Date(Date.UTC(2024,0,1)+i*300000).toISOString(),
    ms_played:i%7?187001:null,skipped:i%11===0,offline:i%13===0
  }));
  api.importAll(plays);
  sql(`select lde._reviewed_matcher_enable(${o},true,'CHANGE REVIEWED MATCHER');
    select lde._auto_configure(${o},true,'UTC',0,0,0,'ENABLE AUTOMATIC PROCESSING');
    call lde.auto_tick(20000);`);
  const snapshot=()=>({
    listens:api.call("lde_export_page",lit("listens"),0,1000).rows,
    tail:api.call("lde_export_page",lit("listens"),1000,1000).rows,
    top:api.call("lde_top",lit("track"),lit("all"),50).items,
    projection:api.call("lde_stats",lit("all")).meta.projection_hash,
    weekly:api.call("lde_weekly_artist_series",0,10).entities,
    wrapped:api.call("lde_wrapped",2024).wrapped,
    history:api.call("lde_listening_history").items.map(x=>x.id)
  });
  const expected=snapshot();
  assert.equal(expected.listens.length+expected.tail.length,1030);
  assert.ok(expected.projection && expected.top.length && expected.weekly && expected.wrapped);
  for(const enabled of [true,false]){
    sql(`select lde._deep_configure(${o},${enabled},'CHANGE DEEP LISTENING');
      call lde.auto_tick(20000);`);
    assert.equal(sql("select phase from lde.auto_state"),"idle");
    assert.equal(sql("select count(*)>0 from lde.listen_blocks"),enabled?"t":"f");
    assert.equal(sql("select count(*)>0 from lde.proj_blocks"),enabled?"t":"f");
    assert.deepEqual(snapshot(),expected);
  }
});
