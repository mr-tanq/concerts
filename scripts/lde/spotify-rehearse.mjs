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
import { saveEvidence } from "./import/spotify-evidence.mjs";
import { attestBackup, livePlan } from "./import/spotify-gate.mjs";
import { spotifyPreflight } from "./import/spotify-preflight.mjs";
import { collect, insideGitWorktree } from "./spotify-import.mjs";
import { THRESHOLDS } from "../../js/lde/capacity-estimate.js";
import { parseExport } from "../../js/lde/spotify-extended-parser.js";
import { importParsed } from "../../js/lde/import-client.js";
import { psqlTransport } from "./import/psql-transport.mjs";
import {profileSQL,metadataProfile} from "./import/storage-profile.mjs";
import { calibration, review } from "./reconciliation/spotify-sample.mjs";

const MiB=1048576;
class LocalStop extends Error {
  constructor(code) { super(code); this.code=code; }
}
const requireState=(ok,code)=>{ if (!ok) throw new LocalStop(code); };

// Never copy exception messages, arbitrary error codes, SQL or stderr to the terminal.
export function diagnostic(e) {
  if (e instanceof LocalStop) return e.code;
  if (["missing_role","missing_schema","missing_function","foreign_key","access_denied",
    "storage_full","missing_extension","client_failed"].includes(e?.category)) return e.category;
  const msg=String(e?.stderr || e?.message || "");
  if (e?.code==="ETIMEDOUT" || /server did not start in time/i.test(msg)) return "timeout";
  if (e?.code==="ENOENT" || /not runnable/.test(msg)) return "missing_file_or_tool";
  if (e?.code==="ENOSPC" || /no space left/i.test(msg)) return "storage_full";
  if (e?.code==="EACCES" || /permission denied/i.test(msg)) return "access_denied";
  if (/cannot read this backup|unsupported version/.test(msg)) return "archive_client_too_old";
  if (/decryption failed|passphrase/i.test(msg)) return "archive_unlock_failed";
  if (/file hash|not an LDE backup/.test(msg)) return "archive_integrity";
  if (/row counts differ/.test(msg)) return "restore_count_mismatch";
  if (/could not load library|could not access file/i.test(msg)) return "extension_library";
  if (/cluster shutdown failed/.test(msg)) return "shutdown_failed";
  if (["lde_backup_required","lde_deep_not_ready","lde_capacity_stop","lde_capacity_projected_stop"].includes(e?.code)) return e.code;
  return "stage_failed";
}

export function prepareShim(c,db,major,progress) {
  const sql=s=>c.sql(s,{db});
  progress("extension_pgcrypto");
  requireState(sql("select count(*) from pg_available_extensions where name='pgcrypto'")==="1","pgcrypto_unavailable");
  sql("create schema extensions; create extension pgcrypto with schema extensions");
  requireState(sql("select extensions.crypt('probe',extensions.gen_salt('bf')) is not null")==="t","crypto_probe_failed");
  progress("extension_uuid");
  const uuid=sql("select count(*) from pg_available_extensions where name='uuid-ossp'")==="1";
  if (uuid) sql('create extension "uuid-ossp" with schema extensions');
  else {
    requireState(major===18,"uuid_ossp_unavailable");
    progress("diagnostic_uuid_v4");
    sql(`create function extensions.uuid_generate_v4() returns uuid language sql volatile
      as 'select pg_catalog.gen_random_uuid()'`);
  }
  requireState(sql("select extensions.uuid_generate_v4() is not null")==="t","uuid_probe_failed");
  progress("supabase_shim");
  // The shim normally creates both extensions. They were handled above.
  const shim=readFileSync(new URL("../../supabase/tests/supabase_shim.sql",import.meta.url),"utf8");
  sql(shim.replace(/^create extension if not exists "uuid-ossp" with schema extensions;$/m,""));
  // Hosted grant targets are absent from schema-only role definitions.
  // Local placeholders cannot log in, inherit privileges or bypass RLS.
  sql(`create role dashboard_user nologin noinherit;
    create role supabase_admin nologin noinherit;
    create role authenticator nologin noinherit;
    create role supabase_auth_admin nologin noinherit;
    create role supabase_storage_admin nologin noinherit;`);
}
function privatePath(file) {
  requireState(!insideGitWorktree(file) && !insideGitWorktree(realpathSync(file)), "private_path_required");
  return realpathSync(file);
}

export function budget({restored, peak, spill, current, growth}) {
  requireState([restored,peak,current,growth].every(x=>Number.isSafeInteger(x)&&x>0)
    && growth>=30*MiB && peak>=restored && Number.isSafeInteger(spill) && spill>=0,"invalid_budget");
  // Do not credit dump/restore compaction, or assume a future GC saving.
  const baseline=Math.max(current,restored);
  const delta=peak-restored;
  const reserve=Math.ceil(delta*0.15);
  const projected=baseline+delta+growth+spill+reserve;
  return {baseline,delta,growth,spill,reserve,projected,headroom:THRESHOLDS.stopMb*MiB-projected,
    status:projected>=THRESHOLDS.criticalMb*MiB?"critical":projected>=THRESHOLDS.stopMb*MiB?"stop":projected>=THRESHOLDS.warnMb*MiB?"warn":"ok"};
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
  const progress=stage=>emit({stage});
  progress("inputs");
  requireState(!process.env.LDE_DATABASE_URL && !process.env.LDE_SUPABASE_URL &&
    !process.env.LDE_ACCESS_TOKEN && !process.env.LDE_SUPABASE_API_KEY,"unset_connection_variables");
  requireState(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(owner),"owner_required");
  requireState(Number.isFinite(current)&&current>0 && Number.isFinite(growth)&&growth>=30,"invalid_budget");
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
    progress("archive_verify");
    attestBackup(archive);
    progress("cluster_init");
    c=new Cluster({bin:serverBin,progress});
    progress("database_create");
    const db=c.createDb("rehearsal"), o=lit(owner);
    const sql=s=>c.sql(s,{db});
    const number=s=>Number(sql(s));
    requireState(sql("show listen_addresses")==="","socket_required");
    const postgresMajor=number("select current_setting('server_version_num')::int/10000");
    const sourceMajor=parseInt(JSON.parse(readFileSync(archive+".manifest.json","utf8")).serverVersion,10);
    requireState([16,17,18].includes(postgresMajor),"unsupported_server");
    const comparable=postgresMajor===17 && sourceMajor===17;
    emit({sourceMajor,postgresMajor,comparable});
    prepareShim(c,db,postgresMajor,progress);
    progress("auth_owner");
    sql(`insert into auth.users(id) values(${o})`);
    process.env.LDE_DATABASE_URL=`postgresql:///${db}?host=${encodeURIComponent(c.dir)}&port=${c.port}&user=postgres`;
    restore({input:archive,confirmDatabase:db,progress});
    progress("restored_baseline");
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
      requireState(bytes<THRESHOLDS.stopMb*MiB,"capacity_stop");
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
    const profile=()=>JSON.parse(sql(profileSQL));
    measure("restored");
    emit({storage:"restored",relations:profile()});
    const initial=identities();
    emit({initial});
    requireState(sql(`select lde._reviewed_matcher(${o})`)==="m1-reviewed","reviewed_baseline_required");
    requireState(!number(`select count(*) from lde.import_batches where owner_id=${o}
      and (status in ('staging','rolling_back') or (source_kind='spotify_extended' and status='committed'))`),"clean_baseline_required");
    progress("local_migration");
    const ambient=sql("select position('ambient_android' in pg_get_functiondef('public.lde_device_upload(uuid,text,jsonb)'::regprocedure))>0")==="t";
    const needsDeep=sql("select to_regprocedure('lde._deep_enabled(uuid)') is null")==="t";
    requireState(ambient||needsDeep,"migration_order");
    if(!ambient) c.loadFile("supabase/migrations/20261215090000_lde4c_ambient_ingest.sql",db);
    if(needsDeep)
      c.loadFile("supabase/migrations/20261215090001_lde_deep_listening.sql",db);
    requireState(sql(`select body like '%ambient_android%' and body like '%lde._canonical%'
      from (select pg_get_functiondef('public.lde_listening_history(text,integer,date,date,text[],text)'::regprocedure) body) h`)==="t",
      "migration_order");
    progress("configure");
    sql(`select lde._auto_configure(${o},true,${timezone?lit(timezone):"null"},0,0,0,'ENABLE AUTOMATIC PROCESSING');
      select lde._deep_configure(${o},true,'CHANGE DEEP LISTENING'); analyze;`);
    const api=psqlTransport(c,db,owner);
    const costs={};
    function drain(phase) {
      const start=size();
      progress("build_"+phase);
      const phases={}, storage={};
      for(let i=0;i<5000;i++){
        const u=JSON.parse(sql(`select lde._auto_work(${o})`));
        const [stage,n,spill,scratch]=sql(`select phase,pg_database_size(current_database()),
          (select temp_bytes from pg_stat_database where datname=current_database()),
          exists(select from lde.proj_runs where owner_id=${o} and status='building' and plan[steps_done+1]='c')
          from lde.auto_state where owner_id=${o}`).split("|");
        observeSpill(Number(spill));
        const bytes=Number(n);
        requireState(Number.isSafeInteger(bytes),"state_missing");
        peak=Math.max(peak,bytes);
        const key=u.action==="step"?stage:u.action||"settled";
        phases[key]=Math.max(phases[key]||0,bytes);
        if(scratch==="t") storage.beforeScratchDrop=profile();
        if(["projection_started","projection_complete","swapped","cleanup_done"].includes(key)) storage[key]=profile();
        if(i%10===0 || u.action==="failure") emit({build:phase,unit:i+1,bytes,peak});
        if(u.action==="failure" || bytes>=THRESHOLDS.stopMb*MiB) {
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
          costs[phase]={build:Math.max(result.buildBytes,(phases.projection_started||0)-start),
            stage:Math.max(0,...Object.values(phases).map(n=>n-start)),served:Math.max(0,bytes-start)};
          emit({phase,phases,peak,result,storage,settled:profile()});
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
      from lde.owner_state s join lde._canonical l on l.build_id=s.active_build_id
      left join lde.listen_evidence e on e.build_id=l.build_id and e.listen_id=l.id
      where s.owner_id=${o} and l.id<=${cutoff}`);
    const original=originalHash();
    lastTemp=temp();
    progress("capacity_plan");
    const cap=await api.call("lde_capacity_status",{});
    const currentBytes=Math.ceil(current*MiB);
    // Never use a smaller restored baseline to gain live admission.
    cap.database_bytes=Math.max(currentBytes,cap.database_bytes+Math.max(0,currentBytes-restored));
    requireState(cap.deep?.packed && cap.deep.snapshot && cap.deep.serverMajor===postgresMajor,"packed_baseline_required");
    let generic;
    try { generic=livePlan(parsed,cap); }
    catch(e) { if(e.code!=="lde_capacity_projected_stop") throw e; generic={stop:true,...e.detail}; }
    emit({preliminary:generic});
    // A measurement on a disposable restore cannot grant live admission.
    // Use real owner RPCs and unchanged server guards, never a remote URL.
    const preImport=size(),prefixes={0:0};
    let chunks=0,received=0;
    progress("import");
    const local={call:async(fn,args)=>{
      const result=await api.call(fn,args);
      if(fn==="lde_import_put_chunk") {
        measure("chunk");
        received+=args.p_rows.length;
        prefixes[received]=Math.max(0,size()-preImport);
        emit({chunks:++chunks,total:parsed.chunks.length}); }
      return result;
    }};
    const upload=await importParsed(parsed,local,{capacityEvery:1});
    requireState(upload.status==="committed"&&!upload.already,"import_incomplete");
    measure("import");
    emit({afterImport:identities(),relations:profile(),metadata:metadataProfile(sql)});
    lastTemp=temp(); // offline profiling only
    const first=drain("first");
    progress("calibration");
    const sample=calibration(sql,o,videoKeys);
    lastTemp=temp(); // offline sample extraction is not part of the serving pipeline
    emit({strata:sample.counts,reviewCases:sample.cases.length});
    progress("device_probe");
    await deviceUpdate(c,db,api);
    const next=drain("subsequent");
    requireState(next.listens===first.listens+60,"probe_mismatch");
    progress("rollback");
    let done=false;
    for(let i=0;i<=Math.ceil(parsed.rows.length/20000)&&!done;i++){
      done=(await api.call("lde_import_rollback",{p_batch:upload.batch,p_max_rows:20000})).done;
      measure("rollback");
      emit({page:i+1,done});
    }
    requireState(done,"rollback_incomplete");
    emit({storage:"undo",relations:profile()});
    const reverted=drain("reverted");
    progress("rollback_integrity");
    requireState(identities().observations===initial.observations+60 && reverted.listens===before.listens+60 &&
      reverted.reviewed===before.reviewed && reverted.links===0 && originalHash()===original &&
      reverted.measuredMs===before.measuredMs+60*190000,"rollback_mismatch");
    const measured=budget({restored,peak,current:currentBytes,growth:Math.ceil(growth*MiB),spill:maxSpill});
    const evidence={major:postgresMajor,snapshot:cap.deep.snapshot,music:cap.deep.music,listens:cap.deep.listens,
      baseline:cap.database_bytes,measured:measured.projected,prefixes,importBytes:Math.max(...Object.values(prefixes)),
      nextBpl:Math.max(...[first,next].map(r=>r.listens>=1000?Math.ceil(r.buildBytes/r.listens):200)),
      buildBytes:Math.max(costs.first.build,costs.subsequent.build),
      stageBytes:Math.max(costs.first.stage,costs.subsequent.stage),servedBytes:costs.first.served};
    if(comparable){
      try { generic=livePlan(parsed,cap,evidence); }
      catch(e){ if(e.code!=="lde_capacity_projected_stop") throw e; generic={stop:true,...e.detail}; }
    }
    emit({generic});
    const blocked=!comparable||!!generic.stop||["stop","critical"].includes(measured.status);
    progress("cleanup");
    c.stop();
    c=null;
    if(!blocked){
      progress("private_evidence");
      attestBackup(archive);
      saveEvidence(archive,owner,parsed.manifestHash,{...evidence,blocked});
    }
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
  let stage="arguments";
  try {
    process.umask(0o077);
    const [archive,directory,mb,reserve,flag,...extra]=process.argv.slice(2);
    requireState(!process.env.CI && !extra.length && (!flag||flag==="--review"),"local_only");
    const {sample,blocked}=await rehearse({archive,directory,current:Number(mb),growth:Number(reserve),
      owner:process.env.LDE_OWNER_ID,timezone:process.env.LDE_TIMEZONE},v=>{
        if(v.stage) stage=v.stage;
        console.log(JSON.stringify(v));
      });
    stage="review";
    if(flag) console.log(JSON.stringify(await review(sample.cases)));
    if (blocked) process.exitCode=2;
  } catch(e) {
    console.error(JSON.stringify({stage,error:diagnostic(e),blocked:true,approval:false}));
    process.exitCode=1;
  }
}
