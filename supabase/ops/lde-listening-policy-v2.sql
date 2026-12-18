-- Private, reviewed deployment after the Deep Listening release. Never
-- apply automatically to production. Installation is inert: q1 remains
-- selected until an operator explicitly enables q2-spotify30.
-- No data rewrite, new per-play storage, altered matcher or capacity limit.
begin;

alter table lde.reviewed_matcher_config
  add column spotify_30s boolean not null default false;

create function lde._qualifier_version(o uuid) returns text
language sql stable set search_path=pg_catalog,pg_temp as $$
  select case when lde._deep_enabled(o) and exists (
    select from lde.reviewed_matcher_config c where c.owner_id=o and c.spotify_30s
  ) then 'q2-spotify30' else 'q1' end
$$;
revoke all on function lde._qualifier_version(uuid) from public,anon,authenticated,service_role;

create function lde._spotify_30s_configure(o uuid, enabled_v2 boolean, confirmation text)
returns void language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if enabled_v2 is null or confirmation is distinct from 'CHANGE SPOTIFY 30S POLICY' then
    raise exception 'lde_confirmation_required';
  end if;
  perform lde._lock(o);
  if exists(select from lde.import_batches where owner_id=o and status in ('staging','rolling_back'))
    or exists(select from lde.auto_state where owner_id=o and phase<>'idle')
    or exists(select from lde.builds where owner_id=o and status='building')
    or exists(select from lde.proj_runs where owner_id=o and status='building') then
    raise exception 'lde_batch_in_progress';
  end if;
  if enabled_v2 and not lde._deep_enabled(o) then raise exception 'lde_deep_not_ready'; end if;
  if enabled_v2 then
    perform lde._require_capacity();
    if not exists(select from lde.auto_config c join lde.auto_state a using(owner_id)
      join lde.owner_state s on s.owner_id=c.owner_id
      join lde.builds b on b.id=s.active_build_id and b.owner_id=c.owner_id
      join lde.proj_runs p on p.build_id=b.id and p.owner_id=c.owner_id
      where c.owner_id=o and c.enabled and not a.halted and b.status='active'
        and p.status='complete' and p.version=lde._auto_proj_version() and p.timezone=c.timezone) then
      raise exception 'lde_deep_not_ready';
    end if;
  end if;
  update lde.reviewed_matcher_config set spotify_30s=enabled_v2 where owner_id=o
    and spotify_30s is distinct from enabled_v2;
  if found then
    update lde.owner_state set needs_rebuild=true where owner_id=o;
    perform lde._audit(o,'spotify_30s_config',null,jsonb_build_object('enabled',enabled_v2));
  end if;
end $$;
revoke all on function lde._spotify_30s_configure(uuid,boolean,text) from public,anon,authenticated,service_role;

-- Explicit, pure final qualification. q1 still drives candidate selection,
-- including the strict-v1/v2 Spotify matcher and reviewed Companion pairs.
create function lde._spotify_30s_qualification(ms integer) returns lde.qualification
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select case when ms is null then 'indeterminate' when ms>=30000 then 'qualified'
    else 'not_qualified' end::lde.qualification
$$;
revoke all on function lde._spotify_30s_qualification(integer) from public,anon,authenticated,service_role;

-- Existing release contains controlled definition binding. Here we likewise
-- patch only exact, fixed signatures and anchors; refuse on baseline drift.
-- No owner/RLS/grant/security-definer changes. q1 fingerprints are unchanged.
do $bind$
declare target regprocedure; def text; changed text; owner_arg text; expected integer;
  old_text text := '''q1''';
begin
  for target,owner_arg,expected in select * from (values
    ('public.lde_build_start(text)'::regprocedure,'o',3),
    ('lde._auto_due(uuid)'::regprocedure,'o',1),
    ('public.lde_auto_status()'::regprocedure,'o',1),
    ('public.lde_capacity_status()'::regprocedure,'o',2),
    ('lde._reviewed_pair_list(uuid)'::regprocedure,'p_owner',2),
    ('lde._reviewed_pair_approve_batch(uuid,bigint,jsonb,text)'::regprocedure,'p_owner',2)
  ) as t(signature,arg,n) loop
    def:=pg_get_functiondef(target);
    if (length(def)-length(replace(def,old_text,'')))/length(old_text)<>expected then
      raise exception 'lde_policy_baseline_mismatch %',target;
    end if;
    changed:=replace(def,old_text,'lde._qualifier_version('||owner_arg||')');
    execute changed;
  end loop;

  -- Check the selected version rather than recomputing a valid OLD
  -- fingerprint under changed operator policy.
  foreach target in array array['public.lde_build_step(bigint)'::regprocedure,
    'public.lde_build_activate(bigint)'::regprocedure] loop
    def:=pg_get_functiondef(target);
    old_text:='lde._reviewed_matcher(o)<>b.matcher_version or ';
    if (length(def)-length(replace(def,old_text,'')))/length(old_text)<>1 then
      raise exception 'lde_policy_baseline_mismatch %',target;
    end if;
    changed:=replace(def,old_text,old_text||'lde._qualifier_version(o)<>b.qualifier_version or ');
    if target='public.lde_build_step(bigint)'::regprocedure then
      old_text:='  n := cardinality(rws);';
      if (length(changed)-length(replace(changed,old_text,'')))/length(old_text)<>1 then
        raise exception 'lde_policy_baseline_mismatch %',target;
      end if;
      -- AFTER evidence matching, BEFORE persistence, hash and counts.
      -- Only standalone Spotify music; merged primaries retain qualification.
      changed:=replace(changed,old_text,$apply$
  if b.qualifier_version='q2-spotify30' then
    select coalesce(array_agg(row(t.obs_id,t.src,t.rk,t.recording_id,t.artist_id,
      t.ts_start,t.ts_end,t.uncert,t.ms,
      case when t.src='spotify_extended' then lde._spotify_30s_qualification(t.ms) else t.q end,
      t.src_bit,t.flags,t.role,t.prev_id,t.delta_ms)::lde.step_row),'{}')
      into rws from unnest(rws) t;
  end if;
  n := cardinality(rws);$apply$);
    end if;
    execute changed;
  end loop;
end $bind$;

-- Raw history still shows source-recorded skips, privacy flags and evidence,
-- but its provisional duration classification follows the served version.
create function lde._history_qualification(v text, src lde.source_kind, music boolean,
  ms integer, duration integer, reason integer) returns lde.qualification
language sql immutable set search_path=pg_catalog,pg_temp as $$
  select case when v='q2-spotify30' and src='spotify_extended' and music
    then lde._spotify_30s_qualification(ms)
    else lde._history_q1(src,ms,duration,reason::smallint) end
$$;
revoke all on function lde._history_qualification(text,lde.source_kind,boolean,integer,integer,integer)
  from public,anon,authenticated,service_role;

do $history$
declare target regprocedure:='public.lde_listening_history(text,integer,date,date,text[],text)'::regprocedure;
  def text:=pg_get_functiondef(target);
  anchor text:='lde._history_q1(x.source_kind, x.ms_played, st.duration_ms, x.reason_end)';
begin
  if (length(def)-length(replace(def,anchor,'')))/length(anchor)<>2 then
    raise exception 'lde_policy_baseline_mismatch %',target;
  end if;
  execute replace(def,anchor,
    'lde._history_qualification(ab.qualifier_version,x.source_kind,x.content=''music'',x.ms_played,st.duration_ms,x.reason_end)');
end $history$;

-- Partial listening-time estimate, NEVER written to individual plays or
-- measured totals. Use exact recording aggregates already staged by p2.
-- Only when all observations of a recording qualify/are source-asserted,
-- at least three measured samples exist, and Spotify/Companion contributed.
-- No fuzzy aliases, assumed length, population-average fallback or new scan
-- of the raw observation history. Other unmeasured plays remain unknown.
create function lde._duration_estimate(p_run bigint) returns jsonb
language sql stable set search_path=pg_catalog,pg_temp as $$
  with supported as (
    select qualified::bigint+source_asserted-listens_ms_known as missing,
           ms_measured::numeric/nullif(listens_ms_known,0) as mean_ms
    from lde._entities
    where run_id=p_run and year=0 and kind=2
      and indeterminate=0 and not_qualified=0
      and listens_ms_known>=3 and ms_measured>0
      and qualified::bigint+source_asserted>listens_ms_known
      and source_mask & 5<>0
  )
  select jsonb_build_object('method','exact-recording-mean-v1',
    'estimated_plays',coalesce(sum(missing),0),
    'estimated_additional_ms',coalesce(round(sum(missing*mean_ms)),0))
  from supported
$$;
revoke all on function lde._duration_estimate(bigint) from public,anon,authenticated,service_role;

do $estimate$
declare target regprocedure; def text; changed text; anchor text;
begin
  target:='lde._proj_step_alltime(lde.proj_runs,smallint)'::regprocedure;
  def:=pg_get_functiondef(target);
  anchor:='  return jsonb_build_object(''hash'', lde._proj_entity_hash(pr.id, 0::smallint, p_kind));';
  if (length(def)-length(replace(def,anchor,'')))/length(anchor)<>1 then
    raise exception 'lde_policy_baseline_mismatch %',target;
  end if;
  changed:=replace(def,anchor,$cache$
  if p_kind=2 and exists(select from lde.builds b where b.id=pr.build_id
      and b.qualifier_version='q2-spotify30') then
    update lde.proj_runs set metrics=metrics||jsonb_build_object(
      'duration_estimate',lde._duration_estimate(pr.id)) where id=pr.id;
  end if;
$cache$||anchor);
  execute changed;

  target:='lde._proj_meta(lde.proj_runs)'::regprocedure;
  def:=pg_get_functiondef(target);
  anchor:='    ''projection_run_id'', pr.id,';
  if (length(def)-length(replace(def,anchor,'')))/length(anchor)<>1 then
    raise exception 'lde_policy_baseline_mismatch %',target;
  end if;
  changed:=replace(def,anchor,anchor||E'\n    ''duration_estimate'', pr.metrics->''duration_estimate'',');
  anchor:='measured ms_played only; listens without a measured duration are counted as unmeasured and never estimated';
  if (length(changed)-length(replace(changed,anchor,'')))/length(anchor)<>1 then
    raise exception 'lde_policy_baseline_mismatch %',target;
  end if;
  execute replace(changed,anchor,
    'measured ms_played only; unmeasured listens remain unmeasured; any partial estimate is separate from measured totals');
end $estimate$;
commit;
