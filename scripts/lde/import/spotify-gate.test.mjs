import test from "node:test";
import assert from "node:assert/strict";
import { parseExport } from "../../../js/lde/spotify-extended-parser.js";
import { livePlan, guardedSpotify } from "./spotify-gate.mjs";

const parsed = await parseExport([{ name:"synthetic.json", data:[0,1,2].map(n=>({
  ts:new Date(Date.UTC(2022,1,1,n)).toISOString(), ms_played:120000,
  master_metadata_track_name:"Fixture",master_metadata_album_artist_name:"Synthetic",
  offline:false,incognito_mode:false
})) }],{chunkSize:2});
const cap = {status:"ok",database_bytes:100*1048576,active_build_mb:12,warn_mb:300,stop_mb:350,
  deep:{ready:true, legacySpotify:false, music:60000, listens:60000, status:null}};
test("live estimate counts staged raw bytes once and reserves all derived work",()=>{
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
  assert.throws(()=>livePlan(parsed,{...cap,database_bytes:349*1048576,stop_mb:500}),/projected_stop/);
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
