-- Compare-only integration of reviewed canonical history with the existing
-- LDE.6d staged projection engine. Isolated PostgreSQL rehearsal ONLY.
-- No deployment migration, RPC, scheduler, public grants or activation.
-- Load after the two review prototypes; never install in production.
begin;
create function lde._canonical_projection_rehearsal(
  p_owner uuid,p_snapshot text,p_play_revision bigint,p_identity_revision bigint,p_timezone text
) returns jsonb language plpgsql security invoker
set search_path=pg_catalog,pg_temp as $$
declare
  base lde.builds; candidate lde.builds; pr lde.proj_runs; result jsonb;
  expected jsonb; totals jsonb; cap jsonb; out_doc jsonb;
  n bigint; evidence_count bigint; distinct_evidence bigint;
  peak_bytes numeric; steps integer:=0;
begin
  if p_owner is null or p_timezone is null or length(p_timezone)>64
    or not exists(select 1 from pg_timezone_names where name=p_timezone)
    then raise exception 'lde_canonical_invalid_input'; end if;
  perform lde._lock(p_owner);
  -- The reused projection starter can delete unfinished runs. Explicitly
  -- refuse them and refuse concurrent scheduled processing before calling it.
  if exists(select 1 from lde.auto_config where owner_id=p_owner and enabled)
    or exists(select 1 from lde.auto_state where owner_id=p_owner and phase<>'idle')
    or exists(select 1 from lde.builds where owner_id=p_owner and status='building')
    or exists(select 1 from lde.proj_runs where owner_id=p_owner and status<>'complete')
    then raise exception 'lde_canonical_rehearsal_busy'; end if;
  select b.* into base from lde.builds b join lde.owner_state s on s.active_build_id=b.id
    where b.owner_id=p_owner and s.owner_id=p_owner and not s.needs_rebuild
      and b.status='active' and b.matcher_version='m0' and b.qualifier_version='q1';
  if not found then raise exception 'lde_canonical_stale_snapshot'; end if;
  perform lde._require_capacity();
  expected:=lde._canonical_review_summary(p_owner,p_snapshot,p_play_revision,p_identity_revision);
  if (expected->>'stale_play_approvals')::bigint<>0
    then raise exception 'lde_canonical_stale_ledger'; end if;
  n:=(expected->>'listens')::bigint;
  -- Whole-build rehearsal is deliberately restricted to small synthetic
  -- fixtures. Production materialization must be resumable and bounded.
  if n>10000 then raise exception 'lde_canonical_rehearsal_limit'; end if;
  cap:=lde._capacity();
  peak_bytes:=(cap->>'database_bytes')::bigint
    + greatest(lde._build_bytes(base.id),n*400)*1.25
    + ceil(n*lde._proj_bytes_per_listen()*1.25)+3*1048576;
  if peak_bytes>=(cap->>'stop_mb')::numeric*1048576
    then raise exception 'lde_capacity_projected_stop'; end if;
  -- Mark the candidate failed from birth: public build activation/step
  -- reject this status. It exists only during this single transaction.
  -- No active pointer is changed, and all candidate objects are removed
  -- before returning. Any exception rolls back every rehearsal write.
  insert into lde.builds(owner_id,matcher_version,qualifier_version,input_fingerprint,
    batch_ids,windows,windows_done,status,metrics)
  values(p_owner,'m1-rehearsal','q1',
    sha256(convert_to(jsonb_build_array(p_snapshot,p_play_revision,p_identity_revision,expected->>'digest')::text,'UTF8')),
    base.batch_ids,base.windows,0,'failed',jsonb_build_object('listens',n,'rehearsal',true))
  returning * into candidate;
  perform lde._build_partitions(candidate.id);
  -- One evaluation of the canonical rows for both primary and corroborating
  -- evidence. Copy m0 duplicate-suspect evidence independently below.
  with rows as materialized (
    select * from lde._canonical_review_rows(p_owner,p_snapshot,p_play_revision,p_identity_revision)
  ), inserted as (
    insert into lde.listens(build_id,id,recording_id,ts_start,ts_end,start_uncert_s,
      ms_played,qualification,source_mask,flags)
    select candidate.id,r.primary_id,r.recording_id,r.ts_start,r.ts_end,r.start_uncert_s,
      r.ms_played,r.qualification,r.source_mask,r.flags from rows r
    returning id
  )
  insert into lde.listen_evidence(build_id,observation_id,listen_id,role,match_rule,delta_ms)
  select candidate.id,e.obs,r.primary_id,2,1,
    abs(extract(epoch from (o.start_est-p.start_est))*1000)::integer
  from rows r join inserted i on i.id=r.primary_id
  cross join lateral unnest(r.evidence_ids) e(obs)
  join lde.observations o on o.id=e.obs and o.owner_id=p_owner
  join lde.observations p on p.id=r.primary_id and p.owner_id=p_owner
  where e.obs<>r.primary_id;

  insert into lde.listen_evidence(build_id,observation_id,listen_id,role,match_rule,delta_ms)
  select candidate.id,e.observation_id,e.listen_id,e.role,e.match_rule,e.delta_ms
  from lde.listen_evidence e join lde.listens l on l.build_id=candidate.id and l.id=e.listen_id
  where e.build_id=base.id and e.role=3;
  insert into lde.agg_daily_artist(build_id,day_utc,artist_id,plays_counted,
    plays_indeterminate,plays_not_qualified,plays_excluded,ms_played)
  select candidate.id,(coalesce(l.ts_start,l.ts_end) at time zone 'UTC')::date,r.artist_id,
    count(*) filter(where l.qualification in ('qualified','source_asserted') and l.flags & 34=0),
    count(*) filter(where l.qualification='indeterminate' and l.flags & 34=0),
    count(*) filter(where l.qualification='not_qualified' and l.flags & 34=0),
    count(*) filter(where l.flags & 34<>0),sum(l.ms_played) filter(where l.flags & 34=0)
  from lde.listens l join lde.recordings r on r.id=l.recording_id and r.owner_id=p_owner
  where l.build_id=candidate.id group by 2,3;
  select count(*),count(distinct obs) into evidence_count,distinct_evidence
  from (
    select id as obs from lde.listens where build_id=candidate.id
    union all
    select observation_id from lde.listen_evidence where build_id=candidate.id and role=2
  ) represented;
  if evidence_count<>distinct_evidence or evidence_count<>(expected->>'evidence')::bigint
    or (select count(*) from lde.listens where build_id=candidate.id)<>n
    or exists(
      (select id from lde.listens where build_id=base.id)
      except
      (select id from lde.listens where build_id=candidate.id
       union all select observation_id from lde.listen_evidence where build_id=candidate.id and role=2)
    ) then raise exception 'lde_canonical_rehearsal_evidence'; end if;

  -- Run exactly the existing projection steps, including weekly validation,
  -- Wrapped and concert affinity. Never invoke activation or the auto worker.
  pr:=lde._auto_proj_start(p_owner,candidate,p_timezone);
  loop
    result:=lde._auto_proj_step(pr.id);
    steps:=steps+1;
    if result ? 'failed' or result ? 'missing' or steps>cardinality(pr.plan)+1
      then raise exception 'lde_canonical_rehearsal_projection'; end if;
    exit when result->>'done'='true';
  end loop;
  select * into pr from lde.proj_runs where id=pr.id;
  totals:=pr.metrics->'totals';
  if pr.status<>'complete' or (totals->>'listens')::bigint<>n
    or (totals->>'plays')::bigint<>(expected->>'plays')::bigint
    or (totals->>'listening_ms_measured')::bigint<>(expected->>'measured_ms')::bigint
    or (select coalesce(sum(w.total),0) from lde.proj_week w where w.run_id=pr.id)<>(expected->>'plays')::bigint
    or (select coalesce(sum((w.doc->>'plays')::bigint),0) from lde.mart_wrapped w where w.run_id=pr.id)<>(expected->>'plays')::bigint
    then raise exception 'lde_canonical_rehearsal_totals'; end if;
  out_doc:=jsonb_build_object('mode','compare-only','activation',false,'totals',totals,
    'evidence',evidence_count,'reviewed_pairs',expected->'reviewed_pairs',
    'canonical_digest',expected->'digest','projection_hash',pr.metrics->'projection_hash',
    'steps',steps,'weekly_plays',(select coalesce(sum(w.total),0) from lde.proj_week w where w.run_id=pr.id),
    'wrapped_plays',(select coalesce(sum((w.doc->>'plays')::bigint),0) from lde.mart_wrapped w where w.run_id=pr.id),
    'affinity_plays',(select coalesce(sum(a.plays),0) from lde.proj_affinity a where a.run_id=pr.id));
  -- Cleanup before return; no new run may become visible to application
  -- readers. Remove only rehearsal audit rows (the reused engine writes them).
  delete from lde.audit where owner_id=p_owner and object_id=pr.id
    and action in ('projection_start','projection_complete');
  perform lde._drop_proj_run(pr.id);
  perform lde._drop_build_partitions(candidate.id);
  delete from lde.builds where id=candidate.id and owner_id=p_owner;
  if not exists(select 1 from lde.owner_state where owner_id=p_owner and active_build_id=base.id)
    then raise exception 'lde_canonical_rehearsal_pointer'; end if;
  return out_doc;
end $$;
revoke all on function lde._canonical_projection_rehearsal(uuid,text,bigint,bigint,text)
  from public,anon,authenticated,service_role;
commit;
