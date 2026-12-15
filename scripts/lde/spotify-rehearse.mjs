// Private preflight. There is deliberately no connection or upload option.
// Restore only a trusted owner's own encrypted archive. All operations run
// inside a fresh, Unix-socket-only cluster removed before interactive review.
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Cluster, lit } from "./db/pg-harness.mjs";
import { restore } from "./backup/lde-backup.mjs";
import { attestBackup, livePlan } from "./import/spotify-gate.mjs";
import { spotifyPreflight } from "./import/spotify-preflight.mjs";
import { collect, insideGitWorktree } from "./spotify-import.mjs";
import { parseExport } from "../../js/lde/spotify-extended-parser.js";
import { importParsed } from "../../js/lde/import-client.js";
import { psqlTransport } from "./import/psql-transport.mjs";
import { calibration, review } from "./reconciliation/spotify-sample.mjs";

const MiB=1048576;
const requireState=(ok,code)=>{ if (!ok) throw Object.assign(new Error(code),{code}); };
function privatePath(file) {
  requireState(!insideGitWorktree(file) && !insideGitWorktree(realpathSync(file)), "private_path_required");
  return realpathSync(file);
}

export function budget({restored, peak, spill, current, growth}) {
  requireState([restored,peak,current,growth].every(x=>Number.isSafeInteger(x)&&x>0)
    && peak>=restored && Number.isSafeInteger(spill) && spill>=0,"invalid_budget");
  // Do not credit dump/restore compaction, or assume a future GC saving.
  const baseline=Math.max(current,restored);
  const delta=peak-restored;
  const reserve=Math.ceil(delta*0.15);
  const projected=baseline+delta+growth+spill+reserve;
  return {baseline,delta,growth,spill,reserve,projected,headroom:350*MiB-projected,
    status:projected>=350*MiB?"stop":projected>=300*MiB?"warn":"ok"};
}

async function deviceUpdate(c,db,api) {
  await api.call("lde_device_ingest_set",{p_enabled:true,p_confirm:"ENABLE COMPANION HISTORY UPLOADS"});
  const pair=await api.call("lde_device_pairing_code",{p_label:"Synthetic rehearsal"});
  const token=randomBytes(32);
  const anon=s=>c.as("anon",s,{db,json:true});
  const device=anon(`select public.lde_device_pair(${lit(pair.code)},${lit(createHash("sha256").update(token).digest("hex"))});`);
  const start=Date.now()-day;
  const plays=Array.from({length:60},(_,i)=>({
    id:randomUUID(),seq:i+1,source:"spotify_android",artist:"Synthetic rehearsal "+i,
    track:"Probe "+i,album:"Synthetic",media_id:"spotify:track:synthetic"+i,
    duration_ms:200000,played_ms:190000,start_ms:start+i*240000,end_ms:start+i*240000+190000,
    utc_offset_min:0,end_reason:"TRACK_CHANGE",flags:0
  }));
  const r=anon(`select public.lde_device_upload(${lit(device.device_id)}::uuid,${lit(token.toString("hex"))},${lit(JSON.stringify(plays))}::jsonb);`);
  requireState(r.accepted===60,"probe_failed");
}
const day=86400000;

export async function rehearse({archive,directory,current,growth,owner,timezone},emit=()=>{}) {
  requireState(!process.env.LDE_DATABASE_URL && !process.env.LDE_SUPABASE_URL &&
    !process.env.LDE_ACCESS_TOKEN && !process.env.LDE_SUPABASE_API_KEY,"unset_connection_variables");
  requireState(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(owner),"owner_required");
  requireState(Number.isFinite(current)&&current>0 && Number.isFinite(growth)&&growth>0,"invalid_budget");
  const files=collect([privatePath(directory)]);
  files.forEach(privatePath);
  privatePath(archive+".manifest.json");
  privatePath(archive);
  requireState(files.length>0,"no_export");
  const videoKeys=new Set();
  const parsed=await parseExport(files.map(f=>({name:basename(f),text:readFileSync(f,"utf8")})),
    {onVideoMusicKey:k=>videoKeys.add(k)});
  const profile=spotifyPreflight(parsed);
  emit({files:files.length,counts:profile.counts,warnings:profile.warnings,music:profile.music,videoContainerMusic:videoKeys.size});
  requireState(!profile.warnings.some(w=>w!=="duplicate_files"),"review_input");
  const root=realpathSync(tmpdir());
  requireState(!insideGitWorktree(root+"/scratch"),"private_path_required");
  const old={...process.env};
  let c;
  try {
    for(const k of Object.keys(process.env)) if(k.startsWith("PG") && k!=="PG_BIN") delete process.env[k];
    process.env.LDE_PG_TMP=root;
    process.env.LDE_BACKUP_TMP=root;
    const serverBin=process.env.PG_BIN;
    requireState(!process.env.LDE_RESTORE_BIN || serverBin,"server_bin_required");
    if (process.env.LDE_RESTORE_BIN) process.env.PG_BIN=process.env.LDE_RESTORE_BIN;
    attestBackup(archive);
    c=new Cluster({bin:serverBin});
    const db=c.createDb("rehearsal"), o=lit(owner);
    const sql=s=>c.sql(s,{db});
    const number=s=>Number(sql(s));
    requireState(sql("show listen_addresses")==="","socket_required");
    const postgresMajor=number("select current_setting('server_version_num')::int/10000");
    emit({postgresMajor,comparable:postgresMajor===17});
    c.loadFile("supabase/tests/supabase_shim.sql",db);
    sql(`insert into auth.users(id) values(${o})`);
    process.env.LDE_DATABASE_URL=`postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
    restore({input:archive,confirmDatabase:db});
    delete process.env.LDE_DATABASE_URL;
    const size=()=>number("select pg_database_size(current_database())");
    const restored=size();
    const temp=()=>number("select temp_bytes from pg_stat_database where datname=current_database()");
    let lastTemp=temp(), maxSpill=0, totalSpill=0;
    function observeSpill(value) {
      requireState(Number.isSafeInteger(value)&&value>=lastTemp,"temp_counter_reset");
      maxSpill=Math.max(maxSpill,value-lastTemp);
      totalSpill+=value-lastTemp;
      lastTemp=value;
    }
    let peak=restored;
    function measure(phase) {
      const bytes=size();
      observeSpill(temp());
      peak=Math.max(peak,bytes);
      emit({phase,bytes,peak});
      requireState(bytes<350*MiB,"capacity_stop");
    }
    function identities() {
      return JSON.parse(sql(`select json_build_object(
        'artists',(select count(*) from lde.artists where owner_id=${o}),
        'recordings',(select count(*) from lde.recordings where owner_id=${o}),
        'sourceTracks',(select count(*) from lde.source_tracks where owner_id=${o}),
        'observations',(select count(*) from lde.observations where owner_id=${o}),
        'identityBytes',pg_total_relation_size('lde.artists')+pg_total_relation_size('lde.recordings')+pg_total_relation_size('lde.source_tracks'),
        'observationBytes',pg_total_relation_size('lde.observations'))`));
    }
    measure("restored");
    const initial=identities();
    emit({initial});
    requireState(sql(`select lde._reviewed_matcher(${o})`)==="m1-reviewed","reviewed_baseline_required");
    requireState(!number(`select count(*) from lde.import_batches where owner_id=${o}
      and (status in ('staging','rolling_back') or (source_kind='spotify_extended' and status='committed'))`),"clean_baseline_required");
    if(sql("select to_regprocedure('lde._deep_enabled(uuid)') is null")==="t")
      c.loadFile("supabase/migrations/20261215090000_lde_deep_listening.sql",db);
    sql(`select lde._auto_configure(${o},true,${timezone?lit(timezone):"null"},0,0,0,'ENABLE AUTOMATIC PROCESSING');
      select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING'); analyze;`);
    const api=psqlTransport(c,db,owner);
    function drain(phase) {
      const phases={};
      for(let i=0;i<5000;i++){
        const u=JSON.parse(sql(`select lde._auto_work(${o})`));
        const [stage,n,spill]=sql(`select phase,pg_database_size(current_database()),
          (select temp_bytes from pg_stat_database where datname=current_database())
          from lde.auto_state where owner_id=${o}`).split("|");
        observeSpill(Number(spill));
        const bytes=Number(n);
        requireState(Number.isSafeInteger(bytes),"state_missing");
        peak=Math.max(peak,bytes);
        const key=u.action==="step"?stage:u.action||"settled";
        phases[key]=Math.max(phases[key]||0,bytes);
        if(u.action==="failure" || bytes>=350*MiB) {
          emit({phase,phases,peak});
          requireState(false,"processing_stopped");
        }
        if(!u.did) {
          requireState(stage==="idle"&&!sql(`select lde._auto_due(${o})`),"processing_incomplete");
          const result=JSON.parse(sql(`select json_build_object('listens',metrics->'listens','links',metrics->'spotify_links',
            'review',metrics->'spotify_review','reviewed',metrics->'reviewed_pairs','buildBytes',lde._build_bytes(id),
            'measuredMs',(select p.metrics#>'{totals,listening_ms_measured}' from lde.proj_runs p
              where p.build_id=b.id and p.status='complete' limit 1),
            'projectionBytes',(select lde._proj_bytes(p.id) from lde.proj_runs p where p.build_id=b.id and p.status='complete' limit 1))
            from lde.builds b where owner_id=${o} and status='active'`));
          requireState(result?.projectionBytes>0,"projection_missing");
          emit({phase,phases,peak,result});
          return result;
        }
      }
      requireState(false,"unit_limit");
    }
    const before=drain("baseline");
    // Monotone observation IDs separate the original history from the
    // rehearsal's later device upload. Never serialize this digest to logs.
    const cutoff=sql(`select max(id) from lde.observations where owner_id=${o}`);
    requireState(/^[0-9]+$/.test(cutoff),"baseline_empty");
    const originalHash=()=>sql(`select encode(sha256(convert_to(string_agg(
      json_build_array(l.id,l.recording_id,l.ts_start,l.ts_end,l.ms_played,l.qualification,
        l.source_mask,l.flags,e.observation_id,e.role,e.match_rule,e.delta_ms)::text,
      ',' order by l.id,e.observation_id),'UTF8')),'hex')
      from lde.owner_state s join lde.listens l on l.build_id=s.active_build_id
      left join lde.listen_evidence e on e.build_id=l.build_id and e.listen_id=l.id
      where s.owner_id=${o} and l.id<=${cutoff}`);
    const original=originalHash();
    lastTemp=temp();
    const cap=await api.call("lde_capacity_status",{});
    const currentBytes=Math.ceil(current*MiB);
    cap.database_bytes+=Math.max(0,currentBytes-restored);
    let generic;
    try { generic=livePlan(parsed,cap); }
    catch(e) { if(e.code!=="lde_capacity_projected_stop") throw e; generic={stop:true,...e.detail}; }
    emit({generic});
    // A measurement on a disposable restore cannot grant live admission.
    // Use real owner RPCs and unchanged server guards, never a remote URL.
    const local={call:async(fn,args)=>{
      const result=await api.call(fn,args);
      if(fn==="lde_import_put_chunk") measure("chunk");
      return result;
    }};
    const upload=await importParsed(parsed,local,{capacityEvery:1});
    requireState(upload.status==="committed"&&!upload.already,"import_incomplete");
    measure("import");
    emit({afterImport:identities()});
    const first=drain("first");
    const sample=calibration(sql,o,videoKeys);
    lastTemp=temp(); // offline sample extraction is not part of the serving pipeline
    emit({strata:sample.counts,reviewCases:sample.cases.length});
    await deviceUpdate(c,db,api);
    const next=drain("subsequent");
    requireState(next.listens===first.listens+60,"probe_mismatch");
    let done=false;
    for(let i=0;i<=Math.ceil(parsed.rows.length/20000)&&!done;i++){
      done=(await api.call("lde_import_rollback",{p_batch:upload.batch,p_max_rows:20000})).done;
      measure("rollback");
    }
    requireState(done,"rollback_incomplete");
    const reverted=drain("reverted");
    requireState(identities().observations===initial.observations+60 && reverted.listens===before.listens+60 &&
      reverted.reviewed===before.reviewed && reverted.links===0 && originalHash()===original &&
      reverted.measuredMs===before.measuredMs+60*190000,"rollback_mismatch");
    const measured=budget({restored,peak,current:currentBytes,growth:Math.ceil(growth*MiB),spill:maxSpill});
    const blocked=postgresMajor!==17||!!generic.stop||measured.status==="stop";
    emit({measured,totalSpill,blocked,approval:false});
    return {sample,measured,generic,blocked};
  } finally {
    try { c?.stop(); } finally {
      for (const k of Object.keys(process.env)) if(!(k in old)) delete process.env[k];
      Object.assign(process.env,old);
    }
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    process.umask(0o077);
    const [archive,directory,mb,reserve,flag,...extra]=process.argv.slice(2);
    requireState(!process.env.CI && !extra.length && (!flag||flag==="--review"),"local_only");
    const {sample,blocked}=await rehearse({archive,directory,current:Number(mb),growth:Number(reserve),
      owner:process.env.LDE_OWNER_ID,timezone:process.env.LDE_TIMEZONE},v=>console.log(JSON.stringify(v)));
    if(flag) console.log(JSON.stringify(await review(sample.cases)));
    if (blocked) process.exitCode=2;
  } catch(e) {
    console.error("Private rehearsal stopped",/^[a-z_]+$/.test(e.code||"")?e.code:"verify_local_inputs");
    process.exitCode=1;
  }
}
