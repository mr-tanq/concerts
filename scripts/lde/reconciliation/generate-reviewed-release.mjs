// Produce exact SQL from pinned existing migrations. Deployment filename
// must be created with "supabase migration new", not guessed.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
const read=p=>readFileSync(new URL(p,import.meta.url),"utf8");
const vault=()=>read("../../../supabase/migrations/20261206100000_lde1b_listening_vault.sql");
const auto=()=>read("../../../supabase/migrations/20261211090000_lde6d_auto_processing.sql");
function fn(sql,name){
  const prefix="create function "+name+"(";
  const start=sql.indexOf(prefix);
  if(start<0||sql.indexOf(prefix,start+1)>=0)throw Error("release source changed: "+name);
  const end=sql.indexOf("\n$$;",start);
  const plEnd=sql.indexOf("\nend $$;",start);
  const stop=plEnd>=0&&(end<0||plEnd<end)?plEnd+8:end+4;
  if(stop<=start)throw Error("release function delimiter: "+name);
  return sql.slice(start,stop).replace("create function ","create or replace function ");
}
function replace(s,a,b){
  if(s.split(a).length!==2)throw Error("release anchor changed: "+a.slice(0,100));
  return s.replace(a,()=>b);
}
export function reviewedReleaseSql(){
  const v=vault(),a=auto();
  let fp=fn(v,"lde._fingerprint");
  fp=replace(fp,"sha256(convert_to(jsonb_build_object(","sha256(convert_to((jsonb_build_object(");
  fp=replace(fp,"    'settings', (select settings from lde.owner_state where owner_id = o))::text, 'UTF8'))",
    "    'settings', (select settings from lde.owner_state where owner_id = o)) ||\n    case when matcher='m1-reviewed' then jsonb_build_object('reviewed_pairs',\n      (select coalesce(jsonb_agg(id order by id),'[]') from lde.reviewed_play_pairs where owner_id=o and revoked_at is null))\n      else '{}'::jsonb end)::text, 'UTF8'))");
  let start=fn(v,"public.lde_build_start");
  start=replace(start,"  fp bytea;","  fp bytea;\n  matcher text;");
  start=replace(start,"  fp := lde._fingerprint(o, 'm0', 'q1');","  matcher := lde._reviewed_matcher(o);\n  fp := lde._fingerprint(o, matcher, 'q1');\n  if matcher='m1-reviewed' and p_mode='replace' then raise exception 'lde_reviewed_requires_blue_green'; end if;");
  start=replace(start,"cur.matcher_version = 'm0'","cur.matcher_version = matcher");
  start=replace(start,"  mode := p_mode;","  mode := case when matcher='m1-reviewed' or active.matcher_version='m1-reviewed' then 'blue_green' else p_mode end;");
  start=replace(start,"values (o, 'm0', 'q1', fp, batches, wins)","values (o, matcher, 'q1', fp, batches, wins)");

  let step=fn(v,"public.lde_build_step");
  step=replace(step,"  wc jsonb;","  wc jsonb;\n  reviewed jsonb := '[]'::jsonb;");
  step=replace(step,"  n := cardinality(rws);","  if b.matcher_version='m1-reviewed' then\n    if lde._reviewed_matcher(o)<>b.matcher_version or lde._fingerprint(o,b.matcher_version,b.qualifier_version)<>b.input_fingerprint\n      then raise exception 'lde_build_input_changed'; end if;\n    select coalesce(jsonb_agg(to_jsonb(p) order by p.companion_id,p.lastfm_id),'[]'::jsonb)\n      into reviewed from lde._reviewed_window_pairs(o,b.batch_ids,rws) p;\n    select coalesce(array_agg(row(t.obs_id,t.src,t.rk,t.recording_id,t.artist_id,t.ts_start,t.ts_end,t.uncert,t.ms,t.q,\n      (t.src_bit | case when p.companion_id is not null then\n        1 << (array_position(enum_range(null::lde.source_kind),'lastfm_export'::lde.source_kind)-1)\n        else 0 end)::smallint,t.flags,t.role,t.prev_id,t.delta_ms)::lde.step_row),'{}')\n      into rws from unnest(rws) t\n      left join jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer)\n        on p.companion_id=t.obs_id\n      where not exists(select 1 from jsonb_to_recordset(reviewed) as x(companion_id bigint,lastfm_id bigint,delta_ms integer)\n        where x.lastfm_id=t.obs_id);\n    insert into lde.listen_evidence(build_id,observation_id,listen_id,role,match_rule,delta_ms)\n      select b.id,p.lastfm_id,p.companion_id,2,1,p.delta_ms\n      from jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer);\n  end if;\n  n := cardinality(rws);");
  step=replace(step,"  update lde.builds set windows_done = windows_done + 1,","  if b.matcher_version='m1-reviewed' then\n    select encode(sha256(convert_to(wh || ':' || coalesce(string_agg(\n      encode(c.record_key,'hex')||':'||encode(l.record_key,'hex'),',' order by c.record_key,l.record_key),''),'UTF8')),'hex')\n      into wh from jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer)\n      join lde.observations c on c.id=p.companion_id and c.owner_id=o\n      join lde.observations l on l.id=p.lastfm_id and l.owner_id=o;\n    wc:=wc||jsonb_build_object('reviewed_pairs',jsonb_array_length(reviewed));\n  end if;\n  update lde.builds set windows_done = windows_done + 1,");
  let activate=fn(v,"public.lde_build_activate");
  activate=replace(activate,"  eligible bigint; ev bigint; li bigint; per_obs bigint;","  eligible bigint; ev bigint; li bigint; per_obs bigint; cross_pairs bigint;");
  activate=replace(activate,"  if lde._fingerprint(o, b.matcher_version, b.qualifier_version) <> b.input_fingerprint then",
    "  if lde._reviewed_matcher(o)<>b.matcher_version or lde._fingerprint(o, b.matcher_version, b.qualifier_version) <> b.input_fingerprint then");
  activate=replace(activate,"  if li <> eligible or ev <> per_obs or li <> coalesce((b.metrics -> 'counts' ->> 'listens')::bigint, 0) then","  select count(*) into cross_pairs from lde.listen_evidence where build_id=b.id and role=2;\n  if b.matcher_version='m1-reviewed' or exists(select 1 from lde.owner_state s join lde.builds ab on ab.id=s.active_build_id where s.owner_id=o and ab.matcher_version='m1-reviewed') then\n    if not exists(select 1 from lde.proj_runs p where p.owner_id=o and p.build_id=b.id and p.status='complete'\n      and p.version=lde._auto_proj_version()) then raise exception 'lde_reviewed_projection_required'; end if;\n    if exists(\n      select 1 from lde.listen_evidence e\n      left join lde.listens l on l.build_id=b.id and l.id=e.listen_id\n      left join lde.observations x on x.id=e.observation_id and x.owner_id=o\n      left join lde.observations c on c.id=e.listen_id and c.owner_id=o\n      where e.build_id=b.id and e.role=2 and (l.id is null or x.id is null or c.id is null\n        or x.source_kind<>'lastfm_export' or c.source_kind<>'companion'\n        or exists(select 1 from lde.listens z where z.build_id=b.id and z.id=e.observation_id))\n    ) then raise exception 'lde_build_invariant_failed'; end if;\n  end if;\n  if (b.matcher_version='m0' and cross_pairs<>0)\n    or cross_pairs<>coalesce((b.metrics->'counts'->>'reviewed_pairs')::bigint,0)\n    or li+cross_pairs <> eligible or ev <> per_obs+cross_pairs or li <> coalesce((b.metrics -> 'counts' ->> 'listens')::bigint, 0) then");
  activate=replace(activate,"  select active_build_id into prev from lde.owner_state where owner_id = o;","  if b.matcher_version='m1-reviewed' then\n    m:=m||jsonb_build_object('reviewed_pairs',cross_pairs,'unapplied_reviewed_pairs',\n      (select count(*) from lde.reviewed_play_pairs where owner_id=o and revoked_at is null)-cross_pairs);\n  end if;\n  select active_build_id into prev from lde.owner_state where owner_id = o;");
  const due=replace(fn(a,"lde._auto_due"),"lde._fingerprint(o, 'm0', 'q1')","lde._fingerprint(o, lde._reviewed_matcher(o), 'q1')");
  const status=replace(fn(a,"public.lde_auto_status"),"lde._fingerprint(o, 'm0', 'q1')","lde._fingerprint(o, lde._reviewed_matcher(o), 'q1')");
  let meta=fn(read("../../../supabase/migrations/20261208120000_lde5_projections.sql"),"lde._proj_meta");
  meta=replace(meta,"'Discovery dates are the first counted play in the imported history, not the true first listen.'))","'Discovery dates are the first counted play in the imported history, not the true first listen.')) || case when b.matcher_version='m1-reviewed' then jsonb_build_object('reviewed_pairs', coalesce((b.metrics->>'reviewed_pairs')::bigint,0),'unapplied_reviewed_pairs',coalesce((b.metrics->>'unapplied_reviewed_pairs')::bigint,0)) else '{}'::jsonb end");
  meta=replace(meta,"      'Cross-source reconciliation (LDE.3c) has not run: a play recorded by more than one source is counted once per source. Periods with more than one source are flagged.',","      case when b.matcher_version='m1-reviewed' then 'Reviewed Last.fm/Companion pairs count once; other potential overlaps remain separate. Daily source counts use the primary observation.' else 'Cross-source reconciliation (LDE.3c) has not run: a play recorded by more than one source is counted once per source. Periods with more than one source are flagged.' end,");
  return read("./reviewed-release-base.sql")+"\n"+[fp,start,step,activate,due,status,meta].join("\n\n")+"\ncommit;\n";
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
  process.stdout.write(reviewedReleaseSql());
