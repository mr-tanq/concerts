import test from "node:test";
import assert from "node:assert/strict";
import { parseExport } from "../../../js/lde/spotify-extended-parser.js";
import { livePlan, guardedSpotify } from "./spotify-gate.mjs";

const parsed = await parseExport([{ name:"synthetic.json", data:[0,1,2].map(n=>({
  ts:new Date(Date.UTC(2022,1,1,n)).toISOString(), ms_played:120000,
  master_metadata_track_name:"Fixture",master_metadata_album_artist_name:"Synthetic",
  offline:false,incognito_mode:false
})) }],{chunkSize:2});
const cap = {status:"ok",database_bytes:100*1048576,active_build_mb:12,warn_mb:300,stop_mb:400,
  deep:{ready:true, legacySpotify:false, music:60000, listens:60000, status:null}};
test("live estimate counts staged raw bytes once and reserves all derived work",()=>{
  const limit=400*1048576;
  const added=livePlan(parsed,cap).peak-cap.database_bytes;
  const near={...cap,database_bytes:limit-added-1};
  assert.equal(livePlan(parsed,near).warn,true);
  assert.throws(()=>livePlan(parsed,{...near,stop_mb:350}),/projected_stop/);
  assert.throws(()=>livePlan(parsed,{...near,database_bytes:limit-added}),/projected_stop/);
  const partial={...cap,deep:{...cap.deep,status:"staging",manifest:parsed.manifestHash,
    received:2,inserted:2,chunks:{0:parsed.chunks[0].hash}}};
  assert.equal(livePlan(parsed,partial).remaining,1);
  assert.equal(livePlan(parsed,cap).remaining,3);
  assert.ok(livePlan(parsed,partial).peak < livePlan(parsed,cap).peak);
  assert.throws(()=>livePlan(parsed,{...partial,deep:{...partial.deep,received:1}}),/conflict/);
  assert.throws(()=>livePlan(parsed,{...partial,deep:{...partial.deep,chunks:{0:"wrong"}}}),/conflict/);
  assert.throws(()=>livePlan(parsed,{...partial,deep:{...partial.deep,manifest:"different"}}),/conflict/);
  assert.throws(()=>livePlan(parsed,{...cap,deep:{...cap.deep,ready:false}}),/not_ready/);
  assert.throws(()=>livePlan(parsed,{...cap,deep:{...cap.deep,legacySpotify:true}}),/not_ready/);
  assert.throws(()=>livePlan(parsed,{...cap,stop_mb:100}),/projected_stop/);
  assert.throws(()=>livePlan(parsed,{...cap,database_bytes:399*1048576,stop_mb:500}),/projected_stop/);
  assert.throws(()=>livePlan(parsed,{...cap,database_bytes:null}),/not_ready/);
});
test("no upload before backup, review, live warning and bounded invocation checks",async()=>{
  const calls=[];
  const t={async call(fn){calls.push(fn);return {...cap,warn_mb:90,status:"warn"};}};
  const opts={backupAt:Date.now(),reviewed:true};
  await assert.rejects(guardedSpotify(parsed,t,{...opts,reviewed:false}),/review_required/);
  await assert.rejects(guardedSpotify(parsed,t,{...opts,maxChunks:26}),/review_required/);
  await assert.rejects(guardedSpotify(parsed,t,{...opts,backupAt:0}),/backup_required/);
  assert.deepEqual(calls,[]);
  await assert.rejects(guardedSpotify(parsed,t,opts),/warning_review_required/);
  assert.deepEqual(calls,["lde_capacity_status"]);
});

test("legacy fallback and packed phases independently bound overlap and partial staging",()=>{
  const MiB=1048576;
  const live={...cap,database_bytes:135*MiB,active_build_mb:6,
    deep:{...cap.deep,music:147000,listens:147000}};
  const row=i=>({content:"music",artist:"Artist "+Math.ceil(i/6),track:"Track "+i,
    album:"Album "+i%3000,uri:"spotify:track:"+String(i).padStart(22,"0")});
  const catalog=Array.from({length:48000},(_,i)=>row(i+1));
  const file={manifestHash:"fixture",report:{files:{},records:{}},
    chunks:Array.from({length:228},(_,no)=>({no,hash:"chunk"+no,
      rows:Array.from({length:1000},(_,i)=>catalog[(1000*no+i)%catalog.length])}))};
  function stopped(input,state){
    let result;
    assert.throws(()=>livePlan(input,state),e=>{
      result=e.detail;
      return e.code==="lde_capacity_projected_stop";
    });
    assert.equal(result.peak,Math.max(result.first,result.next));
    return result;
  }
  const base=stopped(file,live);
  const packed={...live,deep:{...live.deep,serverMajor:17,packed:true,buildBpl:200,projectionBpl:100,snapshot:"fixture"}};
  const verified={major:17,snapshot:"fixture",music:147000,listens:147000,baseline:135*MiB,measured:371*MiB,
    nextBpl:60,servedBytes:23*MiB,stageBytes:36*MiB,buildBytes:16*MiB,prefixes:{0:0},importBytes:90*MiB};
  const plan=livePlan(file,packed,verified);
  assert.equal(plan.first,377915536);
  assert.equal(plan.next,405675960);
  assert.equal(plan.components.staging,375000*220);
  assert.ok(plan.warn);
  assert.throws(()=>livePlan(file,packed,{...verified,snapshot:"changed"}),/rehearsal_mismatch/);
  assert.throws(()=>livePlan(file,packed,{...verified,major:18}),/rehearsal_mismatch/);
  for(const costs of [{nextBpl:300},{stageBytes:100*MiB},{servedBytes:90*MiB},{buildBytes:80*MiB},{measured:400*MiB}])
    assert.throws(()=>livePlan(file,packed,{...verified,...costs}),/projected_stop/);
  assert.throws(()=>livePlan(file,{...packed,database_bytes:136*MiB},{...verified,measured:399*MiB}),/projected_stop/);
  const half={...packed,database_bytes:190*MiB,deep:{...packed.deep,status:"staging",
    received:114000,inserted:114000,manifest:file.manifestHash,
    chunks:Object.fromEntries(file.chunks.slice(0,114).map(c=>[c.no,c.hash]))}};
  const prefix={...verified,prefixes:{114000:55*MiB}};
  assert.equal(livePlan(file,half,prefix).components.raw,114000*300);
  assert.throws(()=>livePlan(file,{...half,deep:{...half.deep,inserted:113999}},prefix),/projected_stop/);
  assert.equal(base.first,365540536);
  assert.equal(base.next,440175960);
  assert.equal(Object.values(base.components).reduce((a,b)=>a+b),base.next);
  assert.equal(base.components.served,228000*220);
  assert.equal(base.components.staging,375000*300);
  // No credit for full overlap or predicted deduplication. At commit the
  // received bytes are already on disk and all derived rows remain due.
  const staged={...live,database_bytes:240*MiB,deep:{...live.deep,status:"staging",
    received:228000,inserted:228000,manifest:file.manifestHash,
    chunks:Object.fromEntries(file.chunks.map(c=>[c.no,c.hash]))}};
  const resume={...staged,deep:{...staged.deep,packed:true,serverMajor:17,buildBpl:200,projectionBpl:100,snapshot:"fixture"}};
  assert.throws(()=>livePlan(file,resume,verified),/rehearsal_mismatch/);
  const resumed=livePlan(file,resume,{...verified,prefixes:{228000:90*MiB}});
  assert.equal(resumed.measured,386*MiB);
  assert.equal(resumed.components.raw,0);
  assert.equal(stopped(file,staged).next,240*MiB+Math.ceil((228000*220+375000*300)*1.15));
  // Disjoint high-cardinality identities and long identifiers must grow
  // the estimate even at constant observation count.
  const unique={...file,chunks:file.chunks.map(({no,...chunk})=>({...chunk,no,
    rows:chunk.rows.map((_,i)=>row(1+1000*no+i))}))};
  assert.ok(stopped(unique,packed).peak>plan.peak);
  const stress=stopped(unique,live);
  assert.ok(stress.first>base.first && stress.next>base.next);
  unique.chunks[0].rows[0].uri+="x".repeat(256);
  assert.ok(stopped(unique,live).peak>stress.peak);
});
