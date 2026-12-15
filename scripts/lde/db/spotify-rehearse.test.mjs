import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {Cluster,lit,skipUnlessPostgres} from "./pg-harness.mjs";
import {owner,row} from "./vault-helpers.mjs";
import {backup} from "../backup/lde-backup.mjs";
import {budget,rehearse} from "../spotify-rehearse.mjs";
import {sampleCases,score} from "../reconciliation/spotify-sample.mjs";

test("reserve baseline compaction, spills and operator growth without credit for GC",()=>{
  const MiB=1048576;
  const r=budget({restored:100*MiB,peak:300*MiB,current:130*MiB,growth:10*MiB,spill:MiB});
  assert.equal(r.projected,371*MiB);
  assert.equal(r.status,"stop");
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
  const c=new Cluster(); t.after(()=>c.stop());
  const directory=mkdtempSync(join(tmpdir(),"rehearse-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const archive=join(directory,"private.ldebak");
  const db=c.createDb("original"), id=randomUUID(), o=lit(id), api=owner(c,db,id);
  c.bootstrap(db,{upTo:"20261214090000_lm2_artist_tracks_around.sql"});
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
  backup({out:archive});
  const opts={directory,archive,current:100,growth:10,owner:id};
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
  assert.equal(events.at(-1).approval,false);
  assert.doesNotMatch(JSON.stringify(events),/Synthetic|SENSITIVE|2024-01|ldebak/);
  assert.deepEqual(api.summary().active_build,old.active_build);
});
