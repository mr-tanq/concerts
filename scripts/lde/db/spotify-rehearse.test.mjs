import test from "node:test";
import assert from "node:assert/strict";
import {guardedSpotify} from "../import/spotify-gate.mjs";
import {psqlTransport} from "../import/psql-transport.mjs";
import {readEvidence} from "../import/spotify-evidence.mjs";
import {parseExport} from "../../../js/lde/spotify-extended-parser.js";
import {readFileSync,existsSync,mkdtempSync,readdirSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {Cluster,lit,skipUnlessPostgres,listMigrations} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
import {backup} from "../backup/lde-backup.mjs";
import {budget,diagnostic,prepareShim,rehearse} from "../spotify-rehearse.mjs";
import {sampleCases,score} from "../reconciliation/spotify-sample.mjs";

test("Ambient precedes Deep Listening with unique migration versions",()=>{
  const versions=listMigrations().map(path=>path.split("/").pop().slice(0,14));
  assert.equal(new Set(versions).size,versions.length);
  assert.ok(versions.includes("20261215090000"));
  assert.equal(versions.indexOf("20261215090001"),versions.indexOf("20261215090000")+1);
});
test("reserve baseline compaction, spills and operator growth without credit for GC",()=>{
  const MiB=1048576;
  const r=budget({restored:100*MiB,peak:300*MiB,current:110*MiB,growth:30*MiB,spill:MiB});
  assert.equal(r.projected,371*MiB);
  assert.equal(r.status,"warn");
  assert.equal(r.headroom,29*MiB);
  const check=(mb,growth=30)=>budget({restored:100*MiB,peak:100*MiB,current:(mb-growth)*MiB,growth:growth*MiB,spill:0});
  assert.throws(()=>check(371,29),/invalid_budget/);
  for(const [mb,status] of [[299,"ok"],[300,"warn"],[399,"warn"],[400,"stop"],[424,"stop"],[425,"critical"]])
    assert.equal(check(mb).status,status);
  assert.throws(()=>budget({growth:0}),/invalid_budget/);
});
test("bounded samples cover both errors, triples and ambiguous repetitions",()=>{
  const rows=[];
  for(let rec=0;rec<500;rec++) {
    rows.push({rec,id:"s",src:"spotify_extended",key:"video",t:0,keeper:rec%2?"c":null,offline:rec%2===0},
      {rec,id:"c",src:"companion",t:1},{rec,id:"l",src:"lastfm_export",t:2,keeper:"c"},
      {rec,id:"r",src:"spotify_extended",t:300000});
  }
  const {cases,counts}=sampleCases(rows,new Set(["video"]));
  assert.equal(counts.triple,250);
  assert.equal(counts.negative,500);
  assert.equal(counts.offline,250);
  assert.equal(counts.video,500);
  assert.ok(cases.length<=96);
  for(const item of cases) item.label=item.linked?"n":"y";
  const result=score(cases);
  assert.ok(result.triple.falseMerge>0 && result.negative.missed>0);
});
test("restore m1 into another temporary cluster, measure owner RPCs and preserve later device activity",
  {skip:skipUnlessPostgres()},async t=>{
  const c=new Cluster({bin:process.env.LDE_REHEARSAL_SOURCE_BIN}); t.after(()=>c.stop());
  const directory=mkdtempSync(join(tmpdir(),"rehearse-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const archive=join(directory,"private.ldebak");
  const db=c.createDb("original"), id=randomUUID(), o=lit(id), api=owner(c,db,id);
  c.bootstrap(db,{upTo:process.env.LDE_XV_CLIENT_BIN
    ?"20261215090000_lde4c_ambient_ingest.sql":"20261214090000_lm2_artist_tracks_around.sql"});
  c.sql(`insert into auth.users(id) values(${o})`,{db});
  api.importAll([row("lf",{ts_basis:"start",ts:"2024-01-01T10:00:00Z",ms_played:null,
    reason_start:null,reason_end:null,skipped:null,shuffle:null,offline:null,private_session:null,platform:null})],
    {source:"lastfm_export"});
  c.sql(`select lde._reviewed_matcher_enable(${o},true,'CHANGE REVIEWED MATCHER');
    select lde._auto_configure(${o},true,'UTC',0,0,0,'ENABLE AUTOMATIC PROCESSING');
    call lde.auto_tick(20000);`,{db});
  const old=api.summary();
  const file=join(directory,"Streaming_History_Video_SENSITIVE.json");
  const music={ts:"2024-01-01T10:03:00Z",ms_played:180000,reason_start:"trackdone",reason_end:"trackdone",
    master_metadata_track_name:"Synthetic Track",master_metadata_album_artist_name:"Synthetic Artist",offline:false,skipped:false};
  writeFileSync(file,JSON.stringify([music,{...music,episode_name:"Synthetic podcast"}]));
  process.env.LDE_DATABASE_URL=`postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
  process.env.LDE_BACKUP_PASSPHRASE=randomUUID();
  c.sql("create role dashboard_user nologin; grant usage on schema lde to dashboard_user",{db});
  const serverBin=process.env.PG_BIN;
  if(process.env.LDE_XV_CLIENT_BIN){
    process.env.LDE_RESTORE_BIN=process.env.LDE_XV_CLIENT_BIN;
    process.env.PG_BIN=process.env.LDE_XV_CLIENT_BIN;
  }
  const manifest=backup({out:archive});
  if(process.env.LDE_XV_CLIENT_BIN){
    process.env.PG_BIN=serverBin;
    assert.equal(manifest.pgDumpMajor,18);
  }
  const opts={directory,archive,current:100,growth:30,owner:id};
  await assert.rejects(rehearse(opts),/unset_connection/);
  delete process.env.LDE_DATABASE_URL;
  const events=[];
  const result=await rehearse(opts,e=>events.push(e));
  assert.equal(result.sample.counts.lastfm,1);
  assert.equal(result.sample.counts.video,1);
  assert.equal(result.measured.status,"ok");
  assert.equal(events.find(x=>x.phase==="first").result.links,1);
  assert.equal(events.find(x=>x.phase==="reverted").result.listens,61);
  assert.equal(events.find(x=>x.phase==="first").result.measuredMs,180000);
  const major=events.find(e=>e.postgresMajor).postgresMajor;
  if(process.env.LDE_REHEARSAL_SOURCE_BIN) {
    assert.equal(c.sql("show server_version_num").slice(0,2),"17");
    assert.equal(major,18);
  }
  const receipt=archive+".pg17.json";
  assert.equal(existsSync(receipt),major===17);
  if(major===17){
    const parsed=await parseExport([{name:"Streaming_History_Video_SENSITIVE.json",text:readFileSync(file,"utf8")}]);
    const {manifestHash}=parsed;
    const proof=readEvidence(archive,id,manifestHash);
    assert.equal(proof.measured,result.measured.projected);
    assert.equal(proof.prefixes[0],0);
    assert.ok(proof.buildBytes>0 && proof.stageBytes>0);
    assert.throws(()=>readEvidence(archive,randomUUID(),manifestHash),/rehearsal_required/);
    assert.throws(()=>readEvidence(archive,id,"other"),/rehearsal_required/);
    // A second disposable database follows the deployment order and
    // exercises the signed bounds on begin and on the staged commit.
    c.sql("create database candidate template original");
    const target={db:"candidate"};
    if(!process.env.LDE_XV_CLIENT_BIN) c.loadFile("supabase/migrations/20261215090000_lde4c_ambient_ingest.sql",target.db);
    c.loadFile("supabase/migrations/20261215090001_lde_deep_listening.sql",target.db);
    c.sql(`select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING'); call lde.auto_tick(20000);`,target);
    const transport=psqlTransport(c,target.db,id);
    const options={backupAt:Date.parse(manifest.createdAt),reviewed:true,evidence:proof};
    await assert.rejects(guardedSpotify(parsed,transport,{...options,evidence:{...proof,snapshot:"different"}}),
      /rehearsal_mismatch/);
    assert.deepEqual(transport.calls,["lde_capacity_status"]);
    const upload=await guardedSpotify(parsed,transport,options);
    assert.equal(upload.status,"committed");
    assert.equal(upload.inserted,2);
    const record=JSON.parse(readFileSync(receipt,"utf8"));
    record.data.measured=1;
    writeFileSync(receipt,JSON.stringify(record));
    assert.throws(()=>readEvidence(archive,id,manifestHash),/rehearsal_required/);
  }
  assert.equal(result.blocked,major!==17);
  assert.equal(events.at(-1).blocked,major!==17);
  assert.equal(events.at(-1).approval,false);
  for(const stage of ["initdb","server_start","extension_pgcrypto","extension_uuid","supabase_shim",
    "restore_toc","restore_transaction","restore_counts","import","build_first","build_subsequent",
    "rollback","build_reverted","rollback_integrity"]) assert.ok(events.some(e=>e.stage===stage),stage);
  assert.ok(events.some(e=>e.chunks===1) && events.some(e=>e.unit===1) && events.some(e=>e.page===1));
  assert.doesNotMatch(JSON.stringify(events),/Synthetic|SENSITIVE|2024-01|ldebak/);
  assert.deepEqual(api.summary().active_build,old.active_build);

  // Unknown grants must fail closed without printing the grantee.
  c.sql("create role sensitive_test_name nologin; grant usage on schema lde to sensitive_test_name",{db});
  process.env.LDE_DATABASE_URL=`postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
  const other=join(directory,"other.ldebak");
  backup({out:other});
  delete process.env.LDE_DATABASE_URL;
  const stages=[];
  await assert.rejects(rehearse({...opts,archive:other},e=>stages.push(e)),e=>diagnostic(e)==="missing_role");
  assert.equal(stages.at(-1).stage,"restore_transaction");
  assert.doesNotMatch(JSON.stringify(stages),/sensitive_test_name/);
});

test("no arbitrary code, SQL, file or exception message in diagnostics",()=>{
  assert.equal(diagnostic({code:"private_artist",stderr:"select private_artist"}),"stage_failed");
  assert.equal(diagnostic(new Error("pg_restore 17 cannot read this backup (private)")),"archive_client_too_old");
  assert.equal(diagnostic({category:"foreign_key",message:"private"}),"foreign_key");
  assert.equal(diagnostic({category:"private"}),"stage_failed");
});

test("timeout and failed startup remove partial clusters",()=>{
  const root=mkdtempSync(join(tmpdir(),"partial-"));
  const old=process.env.LDE_PG_TMP;
  try {
    process.env.LDE_PG_TMP=root;
    const script=(tool,body)=>writeFileSync(join(root,tool),"#!/bin/sh\n"+body,{mode:0o700});
    script("initdb",'mkdir "$2"; touch "$2/postmaster.pid"; exec sleep 30');
    assert.throws(()=>new Cluster({bin:root,initTimeoutMs:100}),e=>diagnostic(e)==="timeout");
    script("initdb","exit 0");
    script("pg_ctl","exit 1");
    assert.throws(()=>new Cluster({bin:root}));
    assert.deepEqual(readdirSync(root).sort(),["initdb","pg_ctl"]);
  } finally {
    if(old===undefined) delete process.env.LDE_PG_TMP;
    else process.env.LDE_PG_TMP=old;
    rmSync(root,{recursive:true,force:true});
  }
});

test("only diagnostic PG18 can substitute a missing uuid-ossp v4 function",
  {skip:skipUnlessPostgres()},t=>{
  const c=new Cluster(); t.after(()=>c.stop());
  const shim={sql:(s,opts)=>s.includes("name='uuid-ossp'")?"0":c.sql(s,opts)};
  assert.throws(()=>prepareShim(shim,c.createDb("required"),17,()=>{}),/uuid_ossp_unavailable/);
  const db=c.createDb("optional");
  const stages=[];
  prepareShim(shim,db,18,s=>stages.push(s));
  assert.ok(stages.includes("diagnostic_uuid_v4"));
  assert.equal(c.sql("select substr(extensions.uuid_generate_v4()::text,15,1)",{db}),"4");
  assert.throws(()=>prepareShim({sql:()=>"0"},db,18,()=>{}),/pgcrypto_unavailable/);
});

test("endpoint sampling covers long plays, overlapping strata and unverified labels once",()=>{
  const rows=[
    {rec:"1",id:"a",src:"spotify_extended",t:0,end:780000,ms:780000,key:"v",offline:true},
    {rec:"1",id:"b",src:"lastfm_export",t:780000},
    {rec:"1",id:"c",src:"spotify_extended",t:780000,end:981000,ms:201000,key:"r"},
    {rec:"2",id:"d",src:"spotify_extended",t:0,end:15000,ms:15000,key:"p",skipped:true},
    {rec:"2",id:"e",src:"lastfm_export",t:15000}
  ];
  const {cases,counts}=sampleCases(rows,new Set(["v"]));
  assert.equal(counts.endOnly,2);
  assert.equal(counts.competingAnchors,1);
  assert.equal(cases.length,3);
  assert.equal(cases.find(x=>x.id==="a").plays[1].deltaEndMs,0);
  for(const x of cases) x.label=x.id==="a"?"y":x.id==="c"?"n":"?";
  const result=score(cases);
  assert.equal(result.uniqueReviewed,3);
  assert.deepEqual(result.unique,{correct:1,falseMerge:0,missed:1,uncertain:1});
  assert.ok(result.memberships>3 && result.overlappingCases>0);
});
