-- Deep Listening v1. Explicit private opt-in per owner, after calibration.
-- Previous migrations are immutable. The replacements below retain m1's
-- locking, reviewed pair selection, q1, fingerprint and staged swap.
begin;
-- Opt-in release policy. Keep any stricter database setting. PostgreSQL
-- LEAST ignores NULL when no local limit is configured.
create or replace function lde._capacity() returns jsonb
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  bytes bigint := pg_catalog.pg_database_size(pg_catalog.current_database());
  warn_mb numeric := coalesce(nullif(pg_catalog.current_setting('lde.capacity_warn_mb', true), '')::numeric, 300);
  stop_mb numeric := least(400, nullif(pg_catalog.current_setting('lde.capacity_stop_mb', true), '')::numeric);
  crit_mb numeric := coalesce(nullif(pg_catalog.current_setting('lde.capacity_critical_mb', true), '')::numeric, 425);
begin
  return jsonb_build_object(
    'status', case when bytes >= crit_mb * 1048576 then 'critical'
                   when bytes >= stop_mb * 1048576 then 'stop'
                   when bytes >= warn_mb * 1048576 then 'warn' else 'ok' end,
    'database_bytes', bytes,
    'database_mb', round(bytes / 1048576.0, 1),
    'warn_mb', warn_mb, 'stop_mb', stop_mb, 'critical_mb', crit_mb, 'plan_limit_mb', 500);
end $$;

-- Index the referencing side for orphan cleanup on the final rollback page.
create index observations_source_track on lde.observations(source_track_id);
alter table lde.reviewed_matcher_config add column deep_enabled boolean not null default false;
alter table lde.review_items drop constraint review_items_kind_check,
  add constraint review_items_kind_check check(kind in ('duplicate_suspect','spotify_ambiguous'));

create function lde._deep_enabled(o uuid) returns boolean
language sql stable set search_path=pg_catalog,pg_temp as $$
 select exists(select from lde.reviewed_matcher_config where owner_id=o and enabled and deep_enabled)
$$;
revoke all on function lde._deep_enabled(uuid) from public,anon,authenticated,service_role;

-- Only a private operator can opt in following review. Changing this flag
-- invalidates fingerprints even if the set of imported batches is identical.
create function lde._deep_configure(o uuid, enabled_v1 boolean, confirmation text)
returns void language plpgsql set search_path=pg_catalog,pg_temp as $$
begin
  if enabled_v1 is null or confirmation is distinct from 'CHANGE DEEP LISTENING' then
    raise exception 'lde_confirmation_required';
  end if;
  perform lde._lock(o);
  if exists(select from lde.import_batches where owner_id=o and status in ('staging','rolling_back'))
    or exists(select from lde.auto_state where owner_id=o and phase<>'idle') then
    raise exception 'lde_batch_in_progress';
  end if;
  if enabled_v1 then
    perform lde._require_capacity();
    if lde._reviewed_matcher(o)<>'m1-reviewed' then raise exception 'lde_deep_not_ready'; end if;
  end if;
  update lde.reviewed_matcher_config set deep_enabled=enabled_v1 where owner_id=o;
  update lde.owner_state set needs_rebuild=true where owner_id=o;
  perform lde._audit(o,'deep_config',null,jsonb_build_object('enabled',enabled_v1));
end $$;
revoke all on function lde._deep_configure(uuid,boolean,text) from public,anon,authenticated,service_role;

-- Called after reviewed pairs have been applied. Raw neighbors include
-- excluded, ineligible and adjacent-month observations so they can veto
-- assignments. Only the current UTC window can own a merged cluster.
create function lde._spotify_links(o uuid,b lde.builds,lo timestamptz,hi timestamptz,
  rws lde.step_row[],reviewed jsonb)
returns table(sp bigint, keeper bigint, delta integer, accepted boolean)
language sql stable set search_path=pg_catalog,pg_temp as $$
 with raw as materialized (
   select x.id,x.source_kind src,x.start_est,x.t_sort,x.offline,x.private_session,x.skipped,
     x.ts_basis,x.reason_start,x.reason_end,x.ms_played,st.recording_id,st.provider_uri,
     count(*) over (partition by st.recording_id order by x.t_sort
       range between interval '122 seconds' preceding and interval '122 seconds' following) neighbors
   from lde.observations x join lde.source_tracks st on st.id=x.source_track_id
     and st.owner_id=o and st.source_kind=x.source_kind
   where x.owner_id=o and x.batch_id=any(b.batch_ids) and x.content='music'
     and x.t_sort>=lo-interval '122 seconds' and x.t_sort<hi+interval '122 seconds'
 ), endpoint_conflicts as materialized (
   -- A scrobble can be the end of one play and the start of its repeat.
   -- Opposing anchors veto a link. Never accept on an endpoint alone.
   -- int4 milliseconds fit in 25 days, including the preceding month.
   select distinct x.id sp,f.id lf
   from raw f join lde.source_tracks st on st.recording_id=f.recording_id
     and st.owner_id=o and st.source_kind='spotify_extended'
   join lde.observations x on x.source_track_id=st.id and x.owner_id=o
     and x.source_kind='spotify_extended' and x.batch_id=any(b.batch_ids)
   where f.src='lastfm_export' and x.content='music' and x.ts_basis='end'
     and x.t_sort>=lo-interval '25 days' and x.t_sort<hi+interval '124 seconds'
     and x.ts_raw between f.t_sort-interval '2 seconds' and f.t_sort+interval '2 seconds'
 ), qualified as materialized (select * from unnest(rws)),
 pairs as (
   select s.id sp,k.id keeper,round(extract(epoch from s.t_sort-k.t_sort)*1000)::integer delta,
     coalesce(
       s.neighbors=case when p.lastfm_id is null then 2 else 3 end and k.neighbors=s.neighbors
       and ef.lf is null and es.sp is null
       and s.ts_basis='end' and s.start_est is not null and k.start_est is not null
       and abs(extract(epoch from s.start_est-k.start_est))<=2
       and s.offline is false and s.skipped is not true and s.private_session is false
       and s.reason_end=1 and s.reason_start in (1,7,8,14)
       and s.ms_played>=30000 and a.q='qualified' and a.flags & 47=0
       and k.offline is not true and k.private_session is not true and k.skipped is not true
       and z.flags & 47=0
       and (p.lastfm_id is null or abs(extract(epoch from s.start_est-l.start_est))<=2)
       and (case when k.src='lastfm_export' then z.q='source_asserted' and k.ms_played is null
            else z.q='qualified' and co.app=1 and co.flags=0
              and abs(k.ms_played::bigint-s.ms_played)<=2000
              and (k.provider_uri is null or s.provider_uri is null or k.provider_uri=s.provider_uri)
            end),false) ok
   from raw s join raw k on s.recording_id=k.recording_id
     and k.src in ('companion','lastfm_export')
     and k.t_sort between s.t_sort-interval '120 seconds' and s.t_sort+interval '120 seconds'
   join qualified a on a.obs_id=s.id
   left join qualified z on z.obs_id=k.id
   left join jsonb_to_recordset(reviewed) p(companion_id bigint,lastfm_id bigint) on p.companion_id=k.id
   left join raw l on l.id=p.lastfm_id
   left join (select distinct lf from endpoint_conflicts) ef
     on ef.lf=case when k.src='lastfm_export' then k.id else p.lastfm_id end
   left join (select distinct sp from endpoint_conflicts) es on es.sp=s.id
   left join lde.companion_observations co on co.observation_id=k.id and co.owner_id=o
   where s.src='spotify_extended' and not exists (
     select from jsonb_to_recordset(reviewed) v(lastfm_id bigint) where v.lastfm_id=k.id)
 )
 select sp,keeper,delta,ok and count(*) over(partition by sp)=1
   and count(*) over(partition by keeper)=1 from pairs
$$;
revoke all on function lde._spotify_links(uuid,lde.builds,timestamptz,timestamptz,lde.step_row[],jsonb)
 from public,anon,authenticated,service_role;
create or replace function lde._fingerprint(o uuid, matcher text, qualifier text) returns bytea
language sql stable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.sha256(convert_to((jsonb_build_object(
    'm', case when lde._deep_enabled(o) then matcher||'+spotify-v2-blocks' else matcher end, 'q', qualifier,
    'batches', (select coalesce(jsonb_agg(id order by id), '[]') from lde.import_batches where owner_id = o and status = 'committed'),
    'decisions', (select coalesce(jsonb_agg(id order by id), '[]') from lde.decisions where owner_id = o and revoked_at is null),
    'settings', (select settings from lde.owner_state where owner_id = o)) ||
    case when matcher='m1-reviewed' then jsonb_build_object('reviewed_pairs',
      (select coalesce(jsonb_agg(id order by id),'[]') from lde.reviewed_play_pairs where owner_id=o and revoked_at is null))
      else '{}'::jsonb end)::text, 'UTF8'))
$$;

-- Deep builds persist immutable window blocks. The build remains its own
-- complete snapshot, including after an input batch is rolled back.
create type lde.canonical_row as (
  id bigint, recording_id bigint, ts_start timestamptz, ts_end timestamptz,
  start_uncert_s integer, ms_played integer, qualification lde.qualification,
  source_mask smallint, flags smallint
);
create table lde.listen_blocks (
  build_id bigint not null references lde.builds(id) on delete cascade,
  utc_month date not null, block_no integer not null,
  items lde.canonical_row[] not null check(cardinality(items) between 1 and 512),
  primary key(build_id,utc_month,block_no)
) partition by list(build_id);
create table lde.proj_blocks (
  run_id bigint not null references lde.proj_runs(id) on delete cascade,
  year smallint not null, kind smallint not null check(kind in (1,2,3)), block_no integer not null,
  items lde.entity_agg[] not null check(cardinality(items) between 1 and 512),
  primary key(run_id,year,kind,block_no)
) partition by list(run_id);
alter table lde.listen_blocks enable row level security;
alter table lde.proj_blocks enable row level security;
create policy listen_blocks_owner on lde.listen_blocks for all to authenticated
  using(exists(select from lde.builds b where b.id=build_id and b.owner_id=(select auth.uid())));
create policy proj_blocks_owner on lde.proj_blocks for all to authenticated
  using(exists(select from lde.proj_runs r where r.id=run_id and r.owner_id=(select auth.uid())));

create view lde._canonical with (security_invoker=true) as
 select l.*,null::date as utc_month from lde.listens l
 union all
 select b.build_id,u.*,b.utc_month from lde.listen_blocks b cross join lateral unnest(b.items) u;
create view lde._entities with (security_invoker=true) as
 select * from lde.proj_entity
 union all
 select b.run_id,b.year,b.kind,u.entity_id,u.qualified,u.source_asserted,u.indeterminate,
   u.not_qualified,u.ms_measured,u.listens_ms_known,u.active_days,u.first_day,u.last_day,u.source_mask
 from lde.proj_blocks b cross join lateral unnest(b.items) u;
revoke all on lde.listen_blocks,lde.proj_blocks,lde._canonical,lde._entities
 from public,anon,authenticated,service_role;

-- Bind the existing reader bodies to the two private relations. Restrict
-- replacement to fixed, fully qualified signatures. Preserve ownership,
-- ACLs, execution context, volatility and all existing predicates.
do $bind$
declare target regprocedure; def text; changed text;
begin
  foreach target in array array[
    'lde._gc_identity(uuid)'::regprocedure,
    'public.lde_export_page(text,bigint,integer)'::regprocedure,
    'public.lde_artist_tracks_around(text[],date,integer)'::regprocedure,
    'public.lde_listening_history(text,integer,date,date,text[],text)'::regprocedure,
    'lde._proj_rows(uuid,bigint,text,timestamp,timestamp)'::regprocedure,
    'lde._proj_step_week(lde.proj_runs,integer)'::regprocedure,
    'lde._reviewed_pair_approve_batch(uuid,bigint,jsonb,text)'::regprocedure,
    'lde._reviewed_pair_list(uuid)'::regprocedure,
    'lde._auto_proj_start(uuid,lde.builds,text)'::regprocedure,
    'lde._proj_entity_hash(bigint,smallint,smallint)'::regprocedure,
    'lde._proj_step_finalize(lde.proj_runs)'::regprocedure,
    'lde._proj_step_week_verify(lde.proj_runs)'::regprocedure,
    'lde._proj_step_wrapped(lde.proj_runs,integer)'::regprocedure,
    'lde._proj_stored(bigint,smallint,smallint)'::regprocedure,
    'public.lde_discovery(integer)'::regprocedure,
    'public.lde_weekly_artist_series(integer,integer)'::regprocedure
  ] loop
    def:=pg_get_functiondef(target);
    changed:=replace(replace(def,'lde.listens ','lde._canonical '),'lde.proj_entity ','lde._entities ');
    -- Prune immutable month blocks before expanding them. Exact timestamp
    -- predicates and the original local timezone conversion still apply.
    if target='lde._proj_rows(uuid,bigint,text,timestamp,timestamp)'::regprocedure then
      changed:=replace(changed,'l.build_id = p_build and l.id = x.id',
        $range$l.build_id = p_build and l.id = x.id and (l.utc_month is null or
          l.utc_month between date_trunc('month',p_lo-interval '15 hours')::date and (p_hi+interval '15 hours')::date)$range$);
    elsif target='lde._proj_step_week(lde.proj_runs,integer)'::regprocedure then
      changed:=replace(changed,'l.build_id = pr.build_id and l.id = x.id',
        $range$l.build_id = pr.build_id and l.id = x.id and (l.utc_month is null or
          l.utc_month between date_trunc('month',v_lo at time zone 'UTC')::date and (v_hi at time zone 'UTC')::date)$range$);
    end if;
    if changed=def then raise exception 'lde_reader_baseline_mismatch %',target; end if;
    execute changed;
  end loop;
  -- When a packed generation is the measuring stick, reserve at least
  -- the original first-build allowance, including when switching back.
  def:=pg_get_functiondef('public.lde_build_start(text)'::regprocedure);
  changed:=replace(def,'est_bytes := ceil(n_music * bpl * 1.1);',
    $reserve$if active.id is not null and exists(select from lde.listen_blocks where build_id=active.id) then
      bpl:=greatest(bpl,lde._default_bytes_per_listen());
    end if;
    est_bytes := ceil(n_music * bpl * 1.1);$reserve$);
  if changed=def then raise exception 'lde_admission_baseline_mismatch'; end if;
  execute changed;
end $bind$;

create or replace function lde._build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text; part text; roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
  pred text := 'exists (select 1 from lde.builds b where b.id = build_id and b.owner_id = (select auth.uid()))';
begin
  foreach t in array array['listens', 'listen_evidence', 'agg_daily_artist', 'listen_blocks'] loop
    if t='listen_blocks' and not exists(select from lde.builds where id=bid and lde._deep_enabled(owner_id))
      then continue; end if;
    part := t || '_b' || bid;
    execute format('create table lde.%I partition of lde.%I for values in (%s)', part, t, bid);
    execute format('alter table lde.%I enable row level security', part);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (%s) with check (%s)', part || '_owner', part, pred, pred);
    execute format('revoke all on table lde.%I from public', part);
    if roles is not null then execute format('revoke all on table lde.%I from %s', part, roles); end if;
  end loop;
end $$;

create or replace function lde._drop_build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text; rid bigint;
begin
  for rid in select id from lde.proj_runs where build_id = bid order by id loop
    perform lde._drop_proj_run(rid);
  end loop;
  foreach t in array array['listen_evidence', 'agg_daily_artist', 'listen_blocks', 'listens'] loop
    execute format('drop table if exists lde.%I', t || '_b' || bid);
  end loop;
end $$;

create or replace function lde._build_bytes(bid bigint) returns bigint
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(pg_catalog.pg_total_relation_size(p.relid)), 0)::bigint
  from unnest(array['listens', 'listen_evidence', 'agg_daily_artist', 'listen_blocks']) as t(name),
       lateral pg_catalog.pg_partition_tree(pg_catalog.to_regclass('lde.' || t.name || '_b' || bid)) p
  where p.isleaf
$$;

create or replace function public.lde_build_step(p_build bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.builds;
  lo timestamptz; hi timestamptz;
  count_private boolean;
  n integer;
  wh text;
  wc jsonb;
  deep boolean := lde._deep_enabled(o);
  links jsonb;
  reviewed jsonb := '[]'::jsonb;
  rws lde.step_row[];   -- this window's listens; never a temp table (see header)
begin
  perform lde._lock(o);
  select * into b from lde.builds where id = p_build and owner_id = o for update;
  if not found then raise exception 'lde_build_not_found' using errcode = '22023'; end if;
  if b.status <> 'building' then raise exception 'lde_build_not_building' using errcode = '55000'; end if;
  if b.windows_done >= cardinality(b.windows) then
    return jsonb_build_object('build_id', b.id, 'done', true, 'windows_done', b.windows_done, 'windows_total', cardinality(b.windows));
  end if;
  -- Free retired builds before growing (keeps the peak at one build in
  -- replace mode). Each call does one bounded unit of either kind.
  if exists (select 1 from lde.builds where owner_id = o and status in ('retired', 'failed')) then
    perform public.lde_build_gc(20000);
    return jsonb_build_object('build_id', b.id, 'done', false, 'gc', true, 'windows_done', b.windows_done, 'windows_total', cardinality(b.windows));
  end if;
  -- Hard guard while growing: an admitted build (lde_build_start projected
  -- it below stop) still halts at the critical threshold. It stays
  -- 'building' and resumes once space is freed.
  if lde._capacity() ->> 'status' = 'critical' then
    raise exception 'lde_capacity_critical' using errcode = '53400';
  end if;
  if deep then perform lde._require_capacity(); end if;
  lo := (b.windows[b.windows_done + 1]::timestamp) at time zone 'UTC';
  hi := ((b.windows[b.windows_done + 1] + interval '1 month')::timestamp) at time zone 'UTC';
  select coalesce((settings ->> 'count_private_sessions')::boolean, false) into count_private from lde.owner_state where owner_id = o;

  with dec as (
    select kind, (payload ->> 'observation_id')::bigint as obs_id from lde.decisions
    where owner_id = o and revoked_at is null
  ), cand as (
    -- Rows from just before the window are read only as "previous" rows for
    -- duplicate detection at the window edge.
    select x.id, x.source_kind, x.record_key, x.t_sort, x.ts_raw, x.ts_basis, x.start_est, x.start_uncert_s, x.ms_played,
           x.reason_end, x.offline, x.private_session, st.duration_ms, st.recording_id, r.artist_id
    from lde.observations x
    join lde.source_tracks st on st.id = x.source_track_id
    join lde.recordings r on r.id = st.recording_id
    where x.owner_id = o and x.batch_id = any(b.batch_ids) and x.content = 'music'
      and x.t_sort >= lo - interval '30 seconds' and x.t_sort < hi
      and not exists (select 1 from dec where dec.kind = 'exclude_observation' and dec.obs_id = x.id)
  ), seq as (
    select c.*, lag(c.id) over w as prev_id, lag(c.t_sort) over w as prev_t, lag(c.ms_played) over w as prev_ms
    from cand c
    window w as (partition by c.source_kind, c.recording_id order by c.t_sort, c.record_key)
  ), cur as (
    select s.*,
      -- only meaningful (and int-safe) for nearby plays; years apart is normal
      case when s.t_sort - s.prev_t < interval '1 day' then (extract(epoch from (s.t_sort - s.prev_t)) * 1000)::int end as delta_ms,
      s.prev_id is not null and s.t_sort - s.prev_t < interval '30 seconds'
        and (s.prev_ms is null or (extract(epoch from (s.t_sort - s.prev_t)) * 1000) + 2000 < s.prev_ms) as dup
    from seq s where s.t_sort >= lo
  )
  select coalesce(array_agg(row(c.id, c.source_kind, c.record_key, c.recording_id, c.artist_id,
    c.start_est,
    case when c.ts_basis = 'end' then c.ts_raw end,
    c.start_uncert_s, c.ms_played,
    case
      when c.ms_played is null then case when c.source_kind = 'lastfm_export' then 'source_asserted' else 'indeterminate' end
      when c.duration_ms is not null then
        case when c.duration_ms >= 30000 and c.ms_played >= least(c.duration_ms / 2, 240000) then 'qualified' else 'not_qualified' end
      when c.ms_played >= 240000 then 'qualified'
      when c.ms_played < 30000 then 'not_qualified'
      when c.reason_end = 1 then 'qualified'          -- trackdone (natural end)
      else 'indeterminate'
    end::lde.qualification,
    (1 << (array_position(enum_range(null::lde.source_kind), c.source_kind) - 1))::smallint,
    (  case when dup and not exists (select 1 from dec where dec.kind = 'duplicate_dismiss' and dec.obs_id = c.id) then 1 else 0 end
     | case when dup and exists (select 1 from dec where dec.kind = 'duplicate_confirm' and dec.obs_id = c.id) then 2 else 0 end
     | case when coalesce(c.private_session, false) then 4 else 0 end
     | case when coalesce(c.offline, false) then 8 else 0 end
     | case when c.ts_basis = 'end' and c.start_est is not null then 16 else 0 end
     | case when coalesce(c.private_session, false) and not count_private then 32 else 0 end)::smallint,
    case when dup and not exists (select 1 from dec where dec.kind = 'duplicate_dismiss' and dec.obs_id = c.id) then 3 else 1 end,
    c.prev_id, c.delta_ms)::lde.step_row), '{}')
    into rws
  from cur c;
  if b.matcher_version='m1-reviewed' then
    if lde._reviewed_matcher(o)<>b.matcher_version or lde._fingerprint(o,b.matcher_version,b.qualifier_version)<>b.input_fingerprint
      then raise exception 'lde_build_input_changed'; end if;
    select coalesce(jsonb_agg(to_jsonb(p) order by p.companion_id,p.lastfm_id),'[]'::jsonb)
      into reviewed from lde._reviewed_window_pairs(o,b.batch_ids,rws) p;
    select coalesce(array_agg(row(t.obs_id,t.src,t.rk,t.recording_id,t.artist_id,t.ts_start,t.ts_end,t.uncert,t.ms,t.q,
      (t.src_bit | case when p.companion_id is not null then
        1 << (array_position(enum_range(null::lde.source_kind),'lastfm_export'::lde.source_kind)-1)
        else 0 end)::smallint,t.flags,t.role,t.prev_id,t.delta_ms)::lde.step_row),'{}')
      into rws from unnest(rws) t
      left join jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer)
        on p.companion_id=t.obs_id
      where not exists(select 1 from jsonb_to_recordset(reviewed) as x(companion_id bigint,lastfm_id bigint,delta_ms integer)
        where x.lastfm_id=t.obs_id);
    insert into lde.listen_evidence(build_id,observation_id,listen_id,role,match_rule,delta_ms)
      select b.id,p.lastfm_id,p.companion_id,2,1,p.delta_ms
      from jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer);
  end if;
  if deep then
    select coalesce(jsonb_agg(to_jsonb(p)),'[]') into links
      from lde._spotify_links(o,b,lo,hi,rws,reviewed) p;
    insert into lde.review_items(owner_id,build_id,kind,observation_ids,delta_ms)
      select o,b.id,'spotify_ambiguous',array[p.sp,p.keeper],p.delta
      from jsonb_to_recordset(links) p(sp bigint,keeper bigint,delta integer,accepted boolean)
      where not p.accepted;
    insert into lde.listen_evidence(build_id,observation_id,listen_id,role,match_rule,delta_ms)
      select b.id,p.sp,p.keeper,2,2,p.delta
      from jsonb_to_recordset(links) p(sp bigint,keeper bigint,delta integer,accepted boolean)
      where p.accepted;
    -- Keep the reliable start, source qualification and device zone. Use
    -- Spotify's measured milliseconds exactly once, including triples.
    with accepted as materialized (
      select * from jsonb_to_recordset(links) p(sp bigint,keeper bigint,accepted boolean) where p.accepted
    ), original as materialized (select * from unnest(rws))
    select coalesce(array_agg(row(t.obs_id,t.src,t.rk,t.recording_id,t.artist_id,t.ts_start,t.ts_end,
      t.uncert,coalesce(s.ms,t.ms),t.q,(t.src_bit | coalesce(s.src_bit,0))::smallint,
      t.flags,t.role,t.prev_id,t.delta_ms)::lde.step_row),'{}')
    into rws from original t left join accepted p on p.keeper=t.obs_id
      left join original s on s.obs_id=p.sp
      where not exists(select from accepted v where v.sp=t.obs_id);
  end if;
  n := cardinality(rws);

  if deep then
    insert into lde.listen_blocks
    select b.id,b.windows[b.windows_done+1],grp,array_agg(item order by obs_id)
    from (select ((row_number() over(order by t.obs_id)-1)/512)::integer grp,t.obs_id,
      row(t.obs_id,t.recording_id,t.ts_start,t.ts_end,t.uncert,t.ms,t.q,t.src_bit,t.flags)::lde.canonical_row item
      from unnest(rws) t) rows_in_window group by grp;
  else
    insert into lde.listens (build_id, id, recording_id, ts_start, ts_end, start_uncert_s, ms_played, qualification, source_mask, flags)
    select b.id, t.obs_id, t.recording_id, t.ts_start, t.ts_end, t.uncert, t.ms, t.q, t.src_bit, t.flags from unnest(rws) t
    order by t.obs_id;
  end if;
  insert into lde.listen_evidence (build_id, observation_id, listen_id, role, match_rule, delta_ms)
  select b.id, t.obs_id, t.obs_id, t.role, 0, t.delta_ms from unnest(rws) t where t.role <> 1;
  insert into lde.review_items (owner_id, build_id, kind, observation_ids, delta_ms)
  select o, b.id, 'duplicate_suspect', array[t.prev_id, t.obs_id], t.delta_ms from unnest(rws) t where t.flags & 1 = 1 and t.flags & 2 = 0;
  -- p2 derives its aggregates directly from canonical listens. Avoid
  -- materializing the unused legacy daily cache in deep builds only.
  if not deep then
  insert into lde.agg_daily_artist (build_id, day_utc, artist_id, plays_counted, plays_indeterminate, plays_not_qualified, plays_excluded, ms_played)
  select b.id, (coalesce(t.ts_start, t.ts_end) at time zone 'UTC')::date, t.artist_id,
         count(*) filter (where t.q in ('qualified', 'source_asserted') and t.flags & (2 | 32) = 0),
         count(*) filter (where t.q = 'indeterminate' and t.flags & (2 | 32) = 0),
         count(*) filter (where t.q = 'not_qualified' and t.flags & (2 | 32) = 0),
         count(*) filter (where t.flags & (2 | 32) <> 0),
         sum(t.ms) filter (where t.flags & (2 | 32) = 0)
  from unnest(rws) t group by 2, 3;
  end if;

  -- Compute hashes incrementally. Activation separately verifies the full snapshot.
  select encode(pg_catalog.sha256(convert_to(coalesce(string_agg(concat_ws('|',
           encode(t.rk, 'hex'), a.norm_key, r.norm_key, t.ts_start, t.ts_end, t.ms, t.q, t.flags, t.uncert),
           E'\n' order by t.src, t.rk), ''), 'UTF8')), 'hex'),
         jsonb_build_object(
           'listens', count(*),
           'qualified', count(*) filter (where t.q = 'qualified'),
           'not_qualified', count(*) filter (where t.q = 'not_qualified'),
           'indeterminate', count(*) filter (where t.q = 'indeterminate'),
           'source_asserted', count(*) filter (where t.q = 'source_asserted'),
           'duplicate_suspect', count(*) filter (where t.flags & 1 = 1),
           'duplicate_confirmed', count(*) filter (where t.flags & 2 = 2),
           'private_excluded', count(*) filter (where t.flags & 32 = 32),
           'offline', count(*) filter (where t.flags & 8 = 8),
           'start_estimated', count(*) filter (where t.flags & 16 = 16),
           'plays_counted', count(*) filter (where t.q in ('qualified', 'source_asserted') and t.flags & (2 | 32) = 0))
    into wh, wc
  from unnest(rws) t join lde.recordings r on r.id = t.recording_id join lde.artists a on a.id = r.artist_id;

  if b.matcher_version='m1-reviewed' then
    select encode(sha256(convert_to(wh || ':' || coalesce(string_agg(
      encode(c.record_key,'hex')||':'||encode(l.record_key,'hex'),',' order by c.record_key,l.record_key),''),'UTF8')),'hex')
      into wh from jsonb_to_recordset(reviewed) as p(companion_id bigint,lastfm_id bigint,delta_ms integer)
      join lde.observations c on c.id=p.companion_id and c.owner_id=o
      join lde.observations l on l.id=p.lastfm_id and l.owner_id=o;
    wc:=wc||jsonb_build_object('reviewed_pairs',jsonb_array_length(reviewed));
  end if;
  if deep then
    select encode(sha256(convert_to(wh||':spotify-v2:'||coalesce(string_agg(
      encode(s.record_key,'hex')||':'||encode(k.record_key,'hex'),',' order by s.record_key,k.record_key),''),'UTF8')),'hex'),
      wc||jsonb_build_object('spotify_links',count(*),'spotify_review',jsonb_array_length(links)-count(*))
    into wh,wc from jsonb_to_recordset(links) p(sp bigint,keeper bigint,accepted boolean)
      join lde.observations s on s.id=p.sp join lde.observations k on k.id=p.keeper where p.accepted;
  end if;
  if deep and b.windows_done+1=cardinality(b.windows) then
    execute format('analyze lde.%I,lde.%I','listen_blocks_b'||b.id,'listen_evidence_b'||b.id);
  end if;
  update lde.builds set windows_done = windows_done + 1,
    metrics = metrics
      || jsonb_build_object('window_hashes', coalesce(metrics -> 'window_hashes', '[]'::jsonb) || to_jsonb(wh))
      || jsonb_build_object('counts', (select jsonb_object_agg(k, coalesce((metrics -> 'counts' ->> k)::bigint, 0) + v::bigint)
                                       from jsonb_each_text(wc) as e(k, v)))
  where id = b.id;
  return jsonb_build_object('build_id', b.id, 'done', b.windows_done + 1 >= cardinality(b.windows),
                            'windows_done', b.windows_done + 1, 'windows_total', cardinality(b.windows), 'listens', n);
end $$;

create or replace function public.lde_build_activate(p_build bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.builds;
  eligible bigint; ev bigint; li bigint; per_obs bigint; cross_pairs bigint;
  m jsonb;
  prev bigint;
begin
  perform lde._lock(o);
  select * into b from lde.builds where id = p_build and owner_id = o for update;
  if not found then raise exception 'lde_build_not_found' using errcode = '22023'; end if;
  if b.status = 'active' then return jsonb_build_object('build_id', b.id, 'already', true); end if;
  if b.status <> 'building' then raise exception 'lde_build_not_building' using errcode = '55000'; end if;
  if b.windows_done < cardinality(b.windows) then raise exception 'lde_build_incomplete' using errcode = '55000'; end if;
  if lde._reviewed_matcher(o)<>b.matcher_version or lde._fingerprint(o, b.matcher_version, b.qualifier_version) <> b.input_fingerprint then
    update lde.builds set status = 'failed', metrics = metrics || '{"failure":"input_changed"}' where id = b.id;
    raise exception 'lde_build_input_changed' using errcode = '55000';
  end if;

  -- Invariant 1: every eligible music observation is exactly one listen
  -- (listens.id is the observation id, unique per build).
  select count(*) into eligible from lde.observations x
    join lde.source_tracks st on st.id = x.source_track_id
  where x.owner_id = o and x.batch_id = any(b.batch_ids) and x.content = 'music' and st.recording_id is not null
    and not exists (select 1 from lde.decisions d where d.owner_id = o and d.revoked_at is null
                    and d.kind = 'exclude_observation' and (d.payload ->> 'observation_id')::bigint = x.id);
  select count(*) into ev from lde.listen_evidence where build_id = b.id;
  select count(*) into li from lde._canonical where build_id = b.id;
  if lde._deep_enabled(o) and li<>(select count(distinct id) from lde._canonical where build_id=b.id
      and recording_id is not null and qualification is not null and source_mask is not null
      and flags is not null)
    then raise exception 'lde_build_invariant_failed'; end if;
  per_obs := coalesce((b.metrics -> 'counts' ->> 'duplicate_suspect')::bigint, 0);
  -- Invariant 2 (m0): no cross-source merge, so the only stored evidence is
  -- one row per flagged duplicate suspect; the per-window counters agree.
  select count(*) into cross_pairs from lde.listen_evidence where build_id=b.id and role=2;
  if b.matcher_version='m1-reviewed' or exists(select 1 from lde.owner_state s join lde.builds ab on ab.id=s.active_build_id where s.owner_id=o and ab.matcher_version='m1-reviewed') then
    if not exists(select 1 from lde.proj_runs p where p.owner_id=o and p.build_id=b.id and p.status='complete'
      and p.version=lde._auto_proj_version()) then raise exception 'lde_reviewed_projection_required'; end if;
    -- Scan the snapshot twice with narrow evidence keys. Probe raw
    -- endpoints by primary key instead of hashing both observation heaps.
    if exists(select from lde._canonical z join lde.listen_evidence e
      on e.build_id=z.build_id and e.observation_id=z.id
      where z.build_id=b.id and e.role=2) then raise exception 'lde_build_invariant_failed'; end if;
    if (select count(*) from lde.listen_evidence e
      join lde._canonical l on l.build_id=b.id and l.id=e.listen_id
      join lateral (select source_kind,batch_id,start_est,ms_played,source_track_id
        from lde.observations where id=e.observation_id and owner_id=o offset 0) x on true
      join lateral (select source_kind,batch_id,start_est
        from lde.observations where id=e.listen_id and owner_id=o offset 0) c on true
      where e.build_id=b.id and e.role=2 and ((e.match_rule=1 and x.source_kind='lastfm_export' and c.source_kind='companion')
          or (e.match_rule=2 and lde._deep_enabled(o) and x.source_kind='spotify_extended'
            and c.source_kind in ('companion','lastfm_export') and l.ms_played=x.ms_played
            and x.batch_id=any(b.batch_ids) and c.batch_id=any(b.batch_ids)
            and x.ms_played is not null and l.source_mask & 1=1 and abs(e.delta_ms)<=2000 and x.start_est is not null and c.start_est is not null
            and abs(extract(epoch from x.start_est-c.start_est))<=2
            and exists(select from lde.source_tracks st where st.id=x.source_track_id and st.recording_id=l.recording_id))) is true
    )<>cross_pairs then raise exception 'lde_build_invariant_failed'; end if;
  end if;
  if lde._deep_enabled(o) then
    if (select count(distinct listen_id) from lde.listen_evidence where build_id=b.id and match_rule=2)
         <>coalesce((b.metrics->'counts'->>'spotify_links')::bigint,0)
      or exists(select from lde.listen_evidence where build_id=b.id and match_rule=2
                group by listen_id having count(*)>1)
      then raise exception 'lde_build_invariant_failed'; end if;
  end if;
  if (b.matcher_version='m0' and cross_pairs<>0)
    or cross_pairs<>coalesce((b.metrics->'counts'->>'spotify_links')::bigint,0)+coalesce((b.metrics->'counts'->>'reviewed_pairs')::bigint,0)
    or li+cross_pairs <> eligible or ev <> per_obs+cross_pairs or li <> coalesce((b.metrics -> 'counts' ->> 'listens')::bigint, 0) then
    update lde.builds set status = 'failed', metrics = metrics || jsonb_build_object('failure', 'invariant', 'eligible', eligible, 'evidence', ev, 'listens', li) where id = b.id;
    raise exception 'lde_build_invariant_failed' using errcode = '55000', detail = format('eligible=%s evidence=%s listens=%s', eligible, ev, li);
  end if;

  select coalesce(b.metrics -> 'counts', '{}'::jsonb) || jsonb_build_object(
    'listens', li,
    'listens_hash', encode(pg_catalog.sha256(convert_to(coalesce(
        (select string_agg(h, ',' order by i) from jsonb_array_elements_text(coalesce(b.metrics -> 'window_hashes', '[]')) with ordinality as w(h, i)), ''),
        'UTF8')), 'hex'),
    'excluded_by_decision', (select count(*) from lde.decisions d where d.owner_id = o and d.revoked_at is null and d.kind = 'exclude_observation'),
    'non_music_observations', (select count(*) from lde.observations x where x.owner_id = o and x.batch_id = any(b.batch_ids) and x.content <> 'music'),
    'unresolved_music_observations', (select count(*) from lde.observations x join lde.source_tracks st on st.id = x.source_track_id
                                      where x.owner_id = o and x.batch_id = any(b.batch_ids) and x.content = 'music' and st.recording_id is null)
  ) into m;

  if b.matcher_version='m1-reviewed' then
    cross_pairs:=cross_pairs-coalesce((m->>'spotify_links')::bigint,0);
    m:=m||jsonb_build_object('reviewed_pairs',cross_pairs,'unapplied_reviewed_pairs',
      (select count(*) from lde.reviewed_play_pairs where owner_id=o and revoked_at is null)-cross_pairs);
  end if;
  select active_build_id into prev from lde.owner_state where owner_id = o;
  update lde.builds set status = 'retired' where id = prev and owner_id = o;
  update lde.builds set status = 'active', completed_at = now(), metrics = (metrics - 'window_hashes' - 'counts') || m where id = b.id;
  update lde.owner_state set active_build_id = b.id, needs_rebuild = false, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'build_activate', b.id, m - 'listens_hash');
  return jsonb_build_object('build_id', b.id, 'activated', true, 'retired_build_id', prev, 'metrics', m);
end $$;

-- Existing owner RPC. No new grants. Include only the caller's progress,
-- never observations, titles, filenames or other owners' batch state.
create or replace function public.lde_capacity_status() returns jsonb
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare o uuid:=lde._owner(); ab lde.builds; ib lde.import_batches;
begin
  select b.* into ab from lde.builds b join lde.owner_state s on s.active_build_id=b.id
    where s.owner_id=o and b.owner_id=o;
  select * into ib from lde.import_batches where owner_id=o and source_kind='spotify_extended'
    and status<>'rolled_back' order by id desc limit 1;
  return lde._capacity() || jsonb_build_object(
    'active_build_mb',case when ab.id is not null then round(lde._build_bytes(ab.id)/1048576.0,3) end,
    'builds_mb',(select round(coalesce(sum(lde._build_bytes(id)),0)/1048576.0,3) from lde.builds where owner_id=o),
    'deep',jsonb_build_object(
      'ready',coalesce(lde._deep_enabled(o) and ab.matcher_version='m1-reviewed'
        and ab.metrics ? 'spotify_links' and (ab.input_fingerprint=lde._fingerprint(o,'m1-reviewed','q1') or ib.status='staging')
        and exists(select from lde.auto_config c join lde.auto_state s using(owner_id)
          join lde.proj_runs pr on pr.owner_id=c.owner_id and pr.build_id=ab.id
          where c.owner_id=o and c.enabled and not s.halted and s.phase='idle'
            and pr.status='complete' and pr.version=lde._auto_proj_version() and pr.timezone=c.timezone)
        and not exists(select from lde.import_batches where owner_id=o and status in ('rolling_back','staging')
          and (source_kind<>'spotify_extended' or status='rolling_back')),false),
      -- Bind private rehearsal evidence to the live owner configuration.
      'buildBpl',lde._default_bytes_per_listen(),'projectionBpl',lde._proj_bytes_per_listen(),
      'serverMajor',current_setting('server_version_num')::integer/10000,
      'packed',exists(select from lde.listen_blocks where build_id=ab.id),
      'snapshot',encode(sha256(lde._fingerprint(o,'m1-reviewed','q1') || convert_to(
        (select timezone from lde.auto_config where owner_id=o),'UTF8')),'hex'),
      'listens',(ab.metrics->>'listens')::bigint,
      'music',(select count(*) from lde.observations where owner_id=o and batch_id in (select id from lde.import_batches where owner_id=o and status='committed') and content='music'),
      -- Pre-v2 manifests may use filename-dependent keys. Require separate
      -- operator reconciliation before admitting a v2 upload over them.
      'legacySpotify',exists(select from lde.import_batches where owner_id=o
        and source_kind='spotify_extended' and parser_version='spotify-ext-1' and status<>'rolled_back'),
      'batch',ib.id,'status',ib.status,'manifest',encode(ib.manifest_sha256,'hex'),
      'received',ib.rows_received,'inserted',ib.rows_inserted,
      'chunks',(select coalesce(jsonb_object_agg(chunk_no,encode(chunk_sha256,'hex')),'{}')
        from lde.import_chunks where batch_id=ib.id and ib.status='staging')));
end $$;

create or replace function public.lde_import_commit(p_batch bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); b lde.import_batches; got integer;
begin
  perform lde._lock(o);
  b := lde._batch(o, p_batch);
  if b.status = 'committed' then return jsonb_build_object('batch_id', b.id, 'status', b.status, 'already', true); end if;
  if b.status <> 'staging' then raise exception 'lde_batch_not_staging' using errcode = '55000'; end if;
  if b.source_kind='spotify_extended' and exists(
    select from lde.reviewed_matcher_config where owner_id=o and deep_enabled) then
    perform lde._require_capacity();
    if (public.lde_capacity_status() #>> '{deep,ready}')::boolean is not true then
      raise exception 'lde_deep_not_ready';
    end if;
  end if;
  select count(*) into got from lde.import_chunks where batch_id = b.id;
  if got <> b.chunks_expected or b.rows_received <> b.rows_expected then
    raise exception 'lde_batch_incomplete' using errcode = '55000', detail = format('chunks=%s/%s rows=%s/%s', got, b.chunks_expected, b.rows_received, b.rows_expected);
  end if;
  update lde.import_batches set status = 'committed', committed_at = now() where id = b.id;
  if b.covered_from is not null then
    insert into lde.coverage (owner_id, source_kind, batch_id, period, completeness, basis)
    values (o, b.source_kind, b.id, tstzrange(b.covered_from, b.covered_to, '[]'),
            case when coalesce((b.options ->> 'declared_complete')::boolean, false) then 'complete' else 'unknown' end,
            case when coalesce((b.options ->> 'declared_complete')::boolean, false) then 'declared_by_owner' else 'observed_range' end);
  end if;
  update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'import_commit', b.id, jsonb_build_object('rows', b.rows_received, 'inserted', b.rows_inserted, 'existing', b.rows_existing));
  return jsonb_build_object('batch_id', b.id, 'status', 'committed', 'rows_inserted', b.rows_inserted, 'rows_existing', b.rows_existing);
end $$;

-- Compact projection scratch. Only transient yearly inputs change layout.
-- The array columns share one ordering. No truncation or changed rankings.
create table lde.proj_packed (
  run_id bigint not null references lde.proj_runs(id) on delete cascade,
  bucket smallint not null, kind smallint not null, ids bigint[], qualified integer[], asserted integer[],
  indeterminate integer[], short integer[], measured bigint[], known integer[],
  days integer[], first_day date[], last_day date[], masks smallint[]
) partition by list(run_id);
alter table lde.proj_packed enable row level security;
create policy proj_packed_owner on lde.proj_packed for all to authenticated
  using(exists(select from lde.proj_runs r where r.id=run_id and r.owner_id=(select auth.uid())))
  with check(exists(select from lde.proj_runs r where r.id=run_id and r.owner_id=(select auth.uid())));
revoke all on lde.proj_packed from public,anon,authenticated,service_role;

create or replace function lde._proj_tables() returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select array['proj_day','proj_entity','proj_work','proj_album','proj_affinity','mart_wrapped','proj_week','proj_packed','proj_blocks']
$$;

create function lde._store_entities(pr lde.proj_runs, y smallint, vals lde.entity_agg[], bucket integer default 0)
returns void language plpgsql set search_path=pg_catalog,pg_temp as $$
declare item lde.entity_agg; buf lde.entity_agg[]:='{}'; prev lde.entity_agg; n integer:=bucket;
begin
  if lde._deep_enabled(pr.owner_id) and to_regclass('lde.proj_blocks_r'||pr.id) is not null then
    -- Both callers supply sorted rows. Check strict order as we pack,
    -- avoiding a DISTINCT sort and a second window over wide composites.
    foreach item in array vals loop
      if item.kind is null or item.entity_id is null or item.qualified is null or item.source_asserted is null
        or item.indeterminate is null or item.not_qualified is null or item.ms_measured is null
        or item.listens_ms_known is null or item.active_days is null or item.source_mask is null
        or (item.kind,item.entity_id)<=(prev.kind,prev.entity_id)
        or (y=0 and (item.entity_id & 7)<>bucket)
        then raise exception 'lde_duplicate_entity'; end if;
      if cardinality(buf)=512 or item.kind<>prev.kind then
        insert into lde.proj_blocks values(pr.id,y,prev.kind,n,buf);
        n:=n+8;
        buf:='{}';
      end if;
      buf:=array_append(buf,item);
      prev:=item;
    end loop;
    if cardinality(buf)>0 then insert into lde.proj_blocks values(pr.id,y,prev.kind,n,buf); end if;
  else
    insert into lde.proj_entity select pr.id,y,e.* from unnest(vals) e order by e.kind,e.entity_id;
  end if;
end $$;
revoke all on function lde._store_entities(lde.proj_runs,smallint,lde.entity_agg[],integer)
 from public,anon,authenticated,service_role;

create or replace function lde._proj_step_year(pr lde.proj_runs, p_year integer) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare part lde.entity_agg[]; winners lde.entity_agg[]; rws lde.proj_row[]; ents lde.entity_agg[]; v_top integer := lde._proj_year_top(); v_entities jsonb;
begin
  select coalesce(array_agg(z), '{}') into rws
  from lde._proj_rows(pr.owner_id, pr.build_id, pr.timezone, make_date(p_year, 1, 1)::timestamp, make_date(p_year + 1, 1, 1)::timestamp) z;
  -- Group one kind at a time. ProjectSet streams composites without
  -- materializing the full year in a FunctionScan tuplestore.
  ents:='{}';
  for k in 1..3 loop
    select array(
      select row(k::smallint, id,
        (count(*) filter (where q='qualified'))::integer,
        (count(*) filter (where q='source_asserted'))::integer,
        (count(*) filter (where q='indeterminate'))::integer,
        (count(*) filter (where q='not_qualified'))::integer,
        coalesce(sum(ms),0)::bigint, count(ms)::integer,
        (count(distinct day) filter (where q in ('qualified','source_asserted')))::integer,
        min(day) filter (where q in ('qualified','source_asserted')),
        max(day) filter (where q in ('qualified','source_asserted')),
        coalesce(bit_or(src) filter (where q in ('qualified','source_asserted')),0)::smallint)::lde.entity_agg
      from (
        -- Keep the composite out of the distinct-day sort.
        select case k when 1 then (t).artist_id when 2 then (t).recording_id else (t).album_key end id,
          (t).q q,(t).ms ms,(t).lt::date as day,(t).src_bit src
        from (select unnest(rws) t) u where (t).flags & 34=0 offset 0
      ) narrow where id is not null group by id order by id
    ) into part;
    ents:=ents||part;
    if k=1 then
      winners:=part;
    else
      -- Rank narrow keys with two bounded top-N sorts. Apply play
      -- eligibility only after both limits, as in the original windows.
      with keys as materialized (
        select (e).entity_id id, (e).qualified+(e).source_asserted plays,(e).ms_measured ms,
          case k when 2 then a.norm_key||' / '||r.norm_key else (e).entity_id::text end collate "C" nk
        from (select unnest(part) e) u
        left join lde.recordings r on k=2 and r.id=(e).entity_id
        left join lde.artists a on a.id=r.artist_id
      ), top_ids as (
        (select id from keys order by plays desc,ms desc,nk limit v_top)
        union
        (select id from keys order by ms desc,plays desc,nk limit v_top)
      )
      select winners||array(select e from (select unnest(part) e) u
        join top_ids on id=(e).entity_id where (e).qualified+(e).source_asserted>0
        order by (e).entity_id) into winners;
    end if;
  end loop;
  perform lde._store_entities(pr,p_year::smallint,winners);

  -- Every entity of the year, for the all-time steps.
  if lde._deep_enabled(pr.owner_id) and to_regclass('lde.proj_packed_r'||pr.id) is not null then
    insert into lde.proj_packed
      select pr.id,(e.entity_id & 7)::smallint,e.kind,array_agg(e.entity_id),array_agg(e.qualified),array_agg(e.source_asserted),
        array_agg(e.indeterminate),array_agg(e.not_qualified),array_agg(e.ms_measured),
        array_agg(e.listens_ms_known),array_agg(e.active_days),array_agg(e.first_day),
        array_agg(e.last_day),array_agg(e.source_mask)
      from (select (item).* from (select unnest(ents) item) stream) e group by e.kind,(e.entity_id & 7);
  else
  insert into lde.proj_work (run_id, year, kind, entity_id, qualified, source_asserted, indeterminate, not_qualified,
                             ms_measured, listens_ms_known, active_days, first_day, last_day, source_mask)
  select pr.id, p_year::smallint, e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
         e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask
  from unnest(ents) e;
  end if;

  -- Album display text: the smallest spelling in the first year it appears
  -- (years run in order, so this does not depend on import order).
  insert into lde.proj_album (run_id, album_key, artist_id, title)
  select pr.id, u.album_key, min(u.artist_id), min(u.album_raw collate "C")
  from (select (item).* from (select unnest(rws) item) stream) u where u.album_key is not null and u.flags & 34 = 0
  group by u.album_key
  on conflict (run_id, album_key) do nothing;

  select jsonb_build_object(p_year::text, jsonb_object_agg(z.kind::text, z.n)) into v_entities from (
    select e.kind, count(*) filter (where e.qualified + e.source_asserted > 0) as n from (select (item).* from (select unnest(ents) item) stream) e group by e.kind) z;
  return jsonb_build_object('hash', lde._proj_entity_hash(pr.id, p_year::smallint, null), 'entities', coalesce(v_entities, '{}'::jsonb));
end $$;

-- All time for one kind: sums of the working rows (years partition the
-- days, so active days add up exactly).
create or replace function lde._proj_step_alltime(pr lde.proj_runs, p_kind smallint) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  for shard in 0..7 loop
  perform lde._store_entities(pr,0::smallint,array(
    select row(v.*)::lde.entity_agg from (
  select w.kind, w.entity_id, sum(w.qualified)::integer, sum(w.source_asserted)::integer, sum(w.indeterminate)::integer,
         sum(w.not_qualified)::integer, sum(w.ms_measured)::bigint, sum(w.listens_ms_known)::integer, sum(w.active_days)::integer,
         min(w.first_day), max(w.last_day), bit_or(w.source_mask)
  from (
    select kind,entity_id,qualified,source_asserted,indeterminate,not_qualified,ms_measured,
      listens_ms_known,active_days,first_day,last_day,source_mask
      from lde.proj_work where run_id=pr.id and kind=p_kind and (entity_id & 7)=shard
    union all
    select p.kind,u.* from lde.proj_packed p cross join lateral
      unnest(p.ids,p.qualified,p.asserted,p.indeterminate,p.short,p.measured,p.known,
             p.days,p.first_day,p.last_day,p.masks) u
      where p.run_id=pr.id and p.kind=p_kind and p.bucket=shard
  ) w
  group by w.kind, w.entity_id order by w.kind, w.entity_id
    ) v),shard);
  end loop;
  return jsonb_build_object('hash', lde._proj_entity_hash(pr.id, 0::smallint, p_kind));
end $$;

-- Drop the working rows (O(1), space returned at once) and refresh the
-- planner statistics of the run's partitions for the remaining steps.
create or replace function lde._proj_step_cleanup(pr lde.proj_runs) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_peak bigint := lde._proj_bytes(pr.id);
begin
  execute format('drop table if exists lde.%I', 'proj_packed_r' || pr.id);
  execute format('drop table if exists lde.%I', 'proj_work_r' || pr.id);
  execute format('analyze lde.%I, lde.%I, lde.%I', 'proj_day_r' || pr.id, 'proj_entity_r' || pr.id, 'proj_album_r' || pr.id);
  return jsonb_build_object('hash', 'cleanup', 'peak_bytes', v_peak);
end $$;

create or replace function lde._auto_proj_step(p_run bigint) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  pr lde.proj_runs;
  v_step text;
  res jsonb;
  v_hashes jsonb;
  v_final text;
begin
  select * into pr from lde.proj_runs where id = p_run for update;
  if not found then return jsonb_build_object('missing', true); end if;
  perform lde._lock(pr.owner_id);
  if pr.status = 'complete' then return jsonb_build_object('done', true); end if;
  if pr.status <> 'building' then return jsonb_build_object('failed', true, 'failure', pr.metrics -> 'failure'); end if;
  if lde._capacity() ->> 'status' = 'critical' then raise exception 'lde_capacity_critical' using errcode = '53400'; end if;

  v_step := pr.plan[pr.steps_done + 1];
  -- Keep cleanup available if the previous step exhausted headroom.
  if left(v_step,1)<>'c' and lde._deep_enabled(pr.owner_id) then
    perform lde._require_capacity();
  end if;
  res := case left(v_step, 1)
    when 'm' then lde._proj_step_month(pr, to_date(substr(v_step, 3), 'YYYY-MM-DD'))
    when 'y' then lde._proj_step_year(pr, substr(v_step, 3)::integer)
    when 'a' then lde._proj_step_alltime(pr, substr(v_step, 3)::smallint)
    when 'c' then lde._proj_step_cleanup(pr)
    when 'w' then lde._proj_step_wrapped(pr, substr(v_step, 3)::integer)
    when 'k' then lde._proj_step_week(pr, substr(v_step, 3)::integer)
    when 'v' then lde._proj_step_week_verify(pr)
    else lde._proj_step_finalize(pr) end;

  if res ? 'failure' then
    update lde.proj_runs set status = 'failed', metrics = metrics || jsonb_build_object('failure', res -> 'failure', 'detail', res -> 'detail')
     where id = pr.id;
    perform lde._audit(pr.owner_id, 'projection_failed', pr.id, res -> 'detail');
    return jsonb_build_object('failed', true, 'failure', res -> 'failure');
  end if;

  v_hashes := coalesce(pr.metrics -> 'step_hashes', '[]'::jsonb) || to_jsonb(res ->> 'hash');
  update lde.proj_runs set steps_done = steps_done + 1,
    metrics = metrics
      || jsonb_build_object('step_hashes', v_hashes)
      || case when res ? 'peak_bytes' then jsonb_build_object('peak_bytes', res -> 'peak_bytes') else '{}'::jsonb end
      || case when res ? 'entities' then jsonb_build_object('entities', coalesce(metrics -> 'entities', '{}'::jsonb) || (res -> 'entities'))
              else '{}'::jsonb end
      || case when res ? 'counts' then jsonb_build_object('counts', (select jsonb_object_agg(k, coalesce((metrics -> 'counts' ->> k)::bigint, 0) + v::bigint)
                                                                     from jsonb_each_text(res -> 'counts') as e(k, v)))
              else '{}'::jsonb end
  where id = pr.id;
  if pr.steps_done + 1 < cardinality(pr.plan) then
    return jsonb_build_object('done', false, 'steps_done', pr.steps_done + 1, 'steps_total', cardinality(pr.plan));
  end if;

  select encode(pg_catalog.sha256(convert_to(string_agg(h, ',' order by i), 'UTF8')), 'hex') into v_final
  from jsonb_array_elements_text(v_hashes) with ordinality as w(h, i);
  update lde.proj_runs set status = 'complete', completed_at = now(),
    metrics = (metrics - 'step_hashes') || jsonb_build_object('projection_hash', v_final, 'totals', res -> 'totals')
  where id = pr.id;
  update lde.proj_runs set metrics = metrics || jsonb_build_object('bytes', lde._proj_bytes(pr.id)) where id = pr.id;
  perform lde._audit(pr.owner_id, 'projection_complete', pr.id, jsonb_build_object('steps', cardinality(pr.plan), 'staged', true));
  return jsonb_build_object('done', true, 'steps_done', cardinality(pr.plan), 'steps_total', cardinality(pr.plan));
end $$;

create or replace function lde._proj_meta(pr lde.proj_runs) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'build_id', b.id,
    'projection_run_id', pr.id,
    'versions', jsonb_build_object('matcher', b.matcher_version, 'qualifier', b.qualifier_version, 'projection', pr.version),
    'timezone', pr.timezone,
    'computed_at', pr.completed_at,
    'projection_hash', pr.metrics ->> 'projection_hash',
    'needs_rebuild', coalesce(s.needs_rebuild, false),
    'cross_source_reconciled', false,
    'plays_definition', 'qualified + source_asserted listens of the active build, excluding confirmed duplicates and private sessions excluded by the owner''s setting',
    'duration_basis', 'measured ms_played only; listens without a measured duration are counted as unmeasured and never estimated',
    'local_time_basis', 'Companion plays: the device''s UTC offset at play time; other sources: the run time zone',
    'caveats', jsonb_build_array(
      case when b.metrics ? 'spotify_links' then
        'Reviewed pairs and strict Spotify links count once. Uncertain plays remain separate. Daily source counts use the primary observation.'
        when b.matcher_version='m1-reviewed' then 'Reviewed Last.fm/Companion pairs count once; other potential overlaps remain separate. Daily source counts use the primary observation.' else 'Cross-source reconciliation (LDE.3c) has not run: a play recorded by more than one source is counted once per source. Periods with more than one source are flagged.' end,
      case when b.metrics ? 'spotify_links' then
        'Last.fm supplies a play assertion. Linked Spotify observations can supply measured time.'
        else 'source_asserted plays (Last.fm scrobbles) were judged by the source''s own rules, not measured.' end,
      'Indeterminate plays are reported separately and are not counted as plays.',
      'Spotify start times are estimated (end minus ms_played); pauses make the true start earlier.',
      'Discovery dates are the first counted play in the imported history, not the true first listen.')) || case when b.matcher_version='m1-reviewed' then jsonb_build_object('reviewed_pairs', coalesce((b.metrics->>'reviewed_pairs')::bigint,0),'unapplied_reviewed_pairs',coalesce((b.metrics->>'unapplied_reviewed_pairs')::bigint,0)) else '{}'::jsonb end
  || case when b.metrics ? 'spotify_links' then jsonb_build_object(
       'spotify_matcher','strict-v2','spotify_links',b.metrics->'spotify_links',
       'spotify_review',b.metrics->'spotify_review') else '{}'::jsonb end
  from lde.builds b left join lde.owner_state s on s.owner_id = b.owner_id where b.id = pr.build_id
$$;
commit;
