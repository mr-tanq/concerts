-- Production release candidate: reviewed Last.fm/Companion pairs only.
-- Generated migration assembly appends the existing build/auto functions
-- with targeted changes. No real data, enabled owners or automatic matches.
begin;
create table lde.reviewed_matcher_config (
  owner_id uuid primary key references lde.owner_state(owner_id) on delete cascade,
  enabled boolean not null default false
);
create table lde.reviewed_play_pairs (
  id bigint generated always as identity primary key,
  owner_id uuid not null references lde.owner_state(owner_id) on delete cascade,
  companion_id bigint not null references lde.observations(id) on delete cascade,
  lastfm_id bigint not null references lde.observations(id) on delete cascade,
  approved_at timestamptz not null default now(),
  revoked_at timestamptz,
  check(companion_id<>lastfm_id)
);
create unique index reviewed_pair_companion on lde.reviewed_play_pairs(owner_id,companion_id) where revoked_at is null;
create unique index reviewed_pair_lastfm on lde.reviewed_play_pairs(owner_id,lastfm_id) where revoked_at is null;
create index reviewed_pair_companion_fk on lde.reviewed_play_pairs(companion_id);
create index reviewed_pair_lastfm_fk on lde.reviewed_play_pairs(lastfm_id);
alter table lde.reviewed_matcher_config enable row level security;
alter table lde.reviewed_play_pairs enable row level security;
create policy reviewed_config_owner on lde.reviewed_matcher_config for all to authenticated
  using ((select auth.uid())=owner_id) with check ((select auth.uid())=owner_id);
create policy reviewed_pair_owner on lde.reviewed_play_pairs for all to authenticated
  using ((select auth.uid())=owner_id) with check ((select auth.uid())=owner_id);
revoke all on lde.reviewed_matcher_config,lde.reviewed_play_pairs from public,anon,authenticated,service_role;
revoke all on sequence lde.reviewed_play_pairs_id_seq from public,anon,authenticated,service_role;

create function lde._reviewed_matcher(o uuid) returns text
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  select case when exists(select 1 from lde.reviewed_matcher_config c where c.owner_id=o and c.enabled)
    then 'm1-reviewed' else 'm0' end
$$;

-- Strict per-pair raw-data guard. The two observations must live in the
-- same UTC month (bounded existing builder); cross-month pairs stay separate.
-- Comparable but ineligible neighbors still block a pair. Only committed
-- batches and the owner's own source tracks/recordings are considered.
create function lde._reviewed_pair_ok(p_owner uuid,p_c bigint,p_l bigint,p_batches bigint[])
returns boolean language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  select exists(
    select 1 from lde.observations c
    join lde.observations l on l.id=p_l and l.owner_id=p_owner
    join lde.source_tracks cs on cs.id=c.source_track_id and cs.owner_id=p_owner and cs.source_kind=c.source_kind
    join lde.source_tracks ls on ls.id=l.source_track_id and ls.owner_id=p_owner and ls.source_kind=l.source_kind
    join lde.recordings r on r.id=cs.recording_id and r.owner_id=p_owner
    join lde.import_batches cb on cb.id=c.batch_id and cb.owner_id=p_owner and cb.source_kind=c.source_kind and cb.status='committed'
    join lde.import_batches lb on lb.id=l.batch_id and lb.owner_id=p_owner and lb.source_kind=l.source_kind and lb.status='committed'
    where c.id=p_c and c.owner_id=p_owner
      and c.source_kind='companion' and l.source_kind='lastfm_export'
      and c.batch_id=any(p_batches) and l.batch_id=any(p_batches)
      and c.content='music' and l.content='music' and cs.recording_id=ls.recording_id
      and c.start_est is not null and l.start_est is not null
      and date_trunc('month',c.t_sort at time zone 'UTC')=date_trunc('month',l.t_sort at time zone 'UTC')
      and c.skipped is not true and c.offline is not true and c.private_session is not true
      and l.skipped is not true and l.offline is not true and l.private_session is not true
      and l.ms_played is null
      and abs(extract(epoch from c.start_est-l.start_est)*1000)
        <=least(2000,coalesce(cs.duration_ms/2.0,75000),coalesce(ls.duration_ms/2.0,75000))
      and (select count(*) from lde.observations x
        join lde.source_tracks st on st.id=x.source_track_id and st.owner_id=p_owner and st.source_kind=x.source_kind
        join lde.import_batches ib on ib.id=x.batch_id and ib.owner_id=p_owner and ib.source_kind=x.source_kind and ib.status='committed'
        where x.owner_id=p_owner and x.source_kind='lastfm_export' and x.content='music'
          and x.batch_id=any(p_batches) and x.start_est is not null and st.recording_id=cs.recording_id
          and x.t_sort between c.start_est-interval '120 seconds' and c.start_est+interval '120 seconds')=1
      and (select count(*) from lde.observations x
        join lde.source_tracks st on st.id=x.source_track_id and st.owner_id=p_owner and st.source_kind=x.source_kind
        join lde.import_batches ib on ib.id=x.batch_id and ib.owner_id=p_owner and ib.source_kind=x.source_kind and ib.status='committed'
        where x.owner_id=p_owner and x.source_kind='companion' and x.content='music'
          and x.batch_id=any(p_batches) and x.start_est is not null and st.recording_id=cs.recording_id
          and x.t_sort between l.start_est-interval '120 seconds' and l.start_est+interval '120 seconds')=1
  )
$$;

-- Explicit review of one pair against the exact currently served build.
-- Private operator only; the confirmation string is not authentication.
-- No data from the prototype ledgers is promoted automatically.
create function lde._reviewed_pair_approve_batch(p_owner uuid,p_build bigint,p_pairs jsonb,p_confirm text)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
declare b lde.builds; p record; n integer; result jsonb;
begin
  if p_confirm is distinct from 'APPROVE REVIEWED LISTEN PAIR'
    then raise exception 'lde_confirmation_required'; end if;
  if p_pairs is null or jsonb_typeof(p_pairs)<>'array' then raise exception 'lde_reviewed_invalid_pair'; end if;
  n:=jsonb_array_length(p_pairs);
  if n<1 or n>1000 then raise exception 'lde_reviewed_pair_limit'; end if;
  if exists(select 1 from jsonb_array_elements(p_pairs) x
      where jsonb_typeof(x)<>'object' or (x->>'companion_id') is null or (x->>'lastfm_id') is null
        or (x->>'companion_id') !~ '^[1-9][0-9]{0,17}$' or (x->>'lastfm_id') !~ '^[1-9][0-9]{0,17}$')
    then raise exception 'lde_reviewed_invalid_pair'; end if;
  perform lde._lock(p_owner);
  perform lde._require_capacity();
  select bb.* into b from lde.builds bb join lde.owner_state s on s.active_build_id=bb.id
    where bb.id=p_build and bb.owner_id=p_owner and s.owner_id=p_owner
      and not s.needs_rebuild and bb.status='active' and bb.qualifier_version='q1'
      and bb.matcher_version in ('m0','m1-reviewed')
      and bb.input_fingerprint=lde._fingerprint(p_owner,bb.matcher_version,'q1');
  if not found then raise exception 'lde_reviewed_stale_build'; end if;
  if (select count(*) from lde.reviewed_play_pairs where owner_id=p_owner and revoked_at is null)+n>1000
    then raise exception 'lde_reviewed_pair_limit'; end if;
  for p in select * from jsonb_to_recordset(p_pairs) as z(companion_id bigint,lastfm_id bigint) loop
    if not lde._reviewed_pair_ok(p_owner,p.companion_id,p.lastfm_id,b.batch_ids)
      or not exists(select 1 from lde.listens c join lde.listens l on l.build_id=c.build_id and l.id=p.lastfm_id
        where c.build_id=b.id and c.id=p.companion_id and c.recording_id=l.recording_id
          and c.qualification='qualified' and l.qualification='source_asserted'
          and c.flags & 35=0 and l.flags & 35=0 and l.ms_played is null)
      then raise exception 'lde_reviewed_invalid_pair'; end if;
  end loop;
  -- Unique indexes make a duplicate or occupied observation fail the whole
  -- batch. The caller must list every exact pair; never approve all by query.
  with inserted as (
    insert into lde.reviewed_play_pairs(owner_id,companion_id,lastfm_id)
      select p_owner,z.companion_id,z.lastfm_id
      from jsonb_to_recordset(p_pairs) as z(companion_id bigint,lastfm_id bigint)
      returning id
  )
  select jsonb_agg(id::text order by id) into result from inserted;
  if lde._reviewed_matcher(p_owner)='m1-reviewed' then
    update lde.owner_state set needs_rebuild=true where owner_id=p_owner;
  end if;
  perform lde._audit(p_owner,'reviewed_pair_approved',null,jsonb_build_object('count',n));
  return result;
end $$;

create function lde._reviewed_pair_approve(p_owner uuid,p_build bigint,p_c bigint,p_l bigint,p_confirm text)
returns bigint language sql security invoker set search_path=pg_catalog,pg_temp as $$
  select (lde._reviewed_pair_approve_batch(p_owner,p_build,
    jsonb_build_array(jsonb_build_object('companion_id',p_c::text,'lastfm_id',p_l::text)),p_confirm)->>0)::bigint
$$;

create function lde._reviewed_pair_revoke(p_owner uuid,p_id bigint,p_confirm text)
returns void language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if p_confirm is distinct from 'REVOKE REVIEWED LISTEN PAIR'
    then raise exception 'lde_confirmation_required'; end if;
  perform lde._lock(p_owner);
  update lde.reviewed_play_pairs set revoked_at=now() where owner_id=p_owner and id=p_id and revoked_at is null;
  if not found then raise exception 'lde_reviewed_pair_not_found'; end if;
  if lde._reviewed_matcher(p_owner)='m1-reviewed' then
    update lde.owner_state set needs_rebuild=true where owner_id=p_owner;
  end if;
  perform lde._audit(p_owner,'reviewed_pair_revoked',p_id,null);
end $$;

create function lde._reviewed_matcher_enable(p_owner uuid,p_enabled boolean,p_confirm text)
returns void language plpgsql security invoker set search_path=pg_catalog,pg_temp as $$
begin
  if p_enabled is null or p_confirm is distinct from 'CHANGE REVIEWED MATCHER'
    then raise exception 'lde_confirmation_required'; end if;
  perform lde._lock(p_owner);
  if (lde._reviewed_matcher(p_owner)='m1-reviewed')=p_enabled then return; end if;
  if p_enabled then perform lde._require_capacity(); end if;
  insert into lde.reviewed_matcher_config(owner_id,enabled) values(p_owner,p_enabled)
    on conflict(owner_id) do update set enabled=excluded.enabled;
  update lde.owner_state set needs_rebuild=true where owner_id=p_owner;
  perform lde._audit(p_owner,'reviewed_matcher_config',null,jsonb_build_object('enabled',p_enabled));
end $$;

revoke all on function lde._reviewed_matcher(uuid),lde._reviewed_pair_ok(uuid,bigint,bigint,bigint[]),
  lde._reviewed_pair_approve_batch(uuid,bigint,jsonb,text),lde._reviewed_pair_approve(uuid,bigint,bigint,bigint,text),lde._reviewed_pair_revoke(uuid,bigint,text),
  lde._reviewed_matcher_enable(uuid,boolean,text) from public,anon,authenticated,service_role;

-- Apply reviewed pairs to a single already-qualified m0 window. The caller
-- has already locked this owner. Invalidated pairs remain independent.
create function lde._reviewed_window_pairs(p_owner uuid,p_batches bigint[],p_rows lde.step_row[])
returns table(companion_id bigint,lastfm_id bigint,delta_ms integer)
language sql stable security invoker set search_path=pg_catalog,pg_temp as $$
  with w as materialized (select * from unnest(p_rows))
  select p.companion_id,p.lastfm_id,abs(extract(epoch from c.ts_start-l.ts_start)*1000)::integer
  from lde.reviewed_play_pairs p
  join w c on c.obs_id=p.companion_id
  join w l on l.obs_id=p.lastfm_id
  where p.owner_id=p_owner and p.revoked_at is null
    and c.src='companion' and l.src='lastfm_export'
    and c.q='qualified' and l.q='source_asserted'
    and c.flags & 35=0 and l.flags & 35=0 and l.ms is null
    and lde._reviewed_pair_ok(p_owner,p.companion_id,p.lastfm_id,p_batches)
$$;
revoke all on function lde._reviewed_window_pairs(uuid,bigint[],lde.step_row[]) from public,anon,authenticated,service_role;

-- Private read-only review list for the operator; never print to public CI.
-- This is intentionally not an automatic approval path.
create function lde._reviewed_pair_list(p_owner uuid)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,pg_temp as $$
declare b lde.builds; result jsonb;
begin
  select bb.* into b from lde.builds bb join lde.owner_state s on s.active_build_id=bb.id
  where bb.owner_id=p_owner and s.owner_id=p_owner and bb.status='active'
    and not s.needs_rebuild and bb.matcher_version in ('m0','m1-reviewed')
    and bb.qualifier_version='q1' and bb.input_fingerprint=lde._fingerprint(p_owner,bb.matcher_version,'q1');
  if not found then raise exception 'lde_reviewed_stale_build'; end if;
  select coalesce(jsonb_agg(to_jsonb(p) order by p.companion_start,p.companion_id,p.lastfm_id),'[]') into result
  from (
    select c.id::text companion_id,l.id::text lastfm_id,cs.artist_raw artist,cs.track_raw track,
      c.start_est companion_start,l.start_est lastfm_start,c.ms_played,
      abs(extract(epoch from c.start_est-l.start_est)*1000) delta_ms
    from lde.observations c
    join lde.source_tracks cs on cs.id=c.source_track_id and cs.owner_id=p_owner
    join lde.listens cl on cl.build_id=b.id and cl.id=c.id
    join lde.observations l on l.owner_id=p_owner and l.source_kind='lastfm_export'
      and l.t_sort between c.start_est-interval '2 seconds' and c.start_est+interval '2 seconds'
    join lde.source_tracks ls on ls.id=l.source_track_id and ls.owner_id=p_owner and ls.recording_id=cs.recording_id
    join lde.listens ll on ll.build_id=b.id and ll.id=l.id
    where c.owner_id=p_owner and c.source_kind='companion'
      and cl.qualification='qualified' and ll.qualification='source_asserted'
      and cl.flags & 35=0 and ll.flags & 35=0
      and not exists(select 1 from lde.reviewed_play_pairs e where e.owner_id=p_owner and e.revoked_at is null
        and (e.companion_id=c.id or e.lastfm_id=l.id))
      and lde._reviewed_pair_ok(p_owner,c.id,l.id,b.batch_ids)
    order by c.start_est,c.id,l.id limit 1001
  ) p;
  if jsonb_array_length(result)>1000 then raise exception 'lde_reviewed_pair_limit'; end if;
  return jsonb_build_object('build_id',b.id::text,'pairs',result);
end $$;
revoke all on function lde._reviewed_pair_list(uuid) from public,anon,authenticated,service_role;

create or replace function lde._fingerprint(o uuid, matcher text, qualifier text) returns bytea
language sql stable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.sha256(convert_to((jsonb_build_object(
    'm', matcher, 'q', qualifier,
    'batches', (select coalesce(jsonb_agg(id order by id), '[]') from lde.import_batches where owner_id = o and status = 'committed'),
    'decisions', (select coalesce(jsonb_agg(id order by id), '[]') from lde.decisions where owner_id = o and revoked_at is null),
    'settings', (select settings from lde.owner_state where owner_id = o)) ||
    case when matcher='m1-reviewed' then jsonb_build_object('reviewed_pairs',
      (select coalesce(jsonb_agg(id order by id),'[]') from lde.reviewed_play_pairs where owner_id=o and revoked_at is null))
      else '{}'::jsonb end)::text, 'UTF8'))
$$;

create or replace function public.lde_build_start(p_mode text default 'auto') returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  fp bytea;
  matcher text;
  active lde.builds;
  cur lde.builds;
  bid bigint;
  wins date[];
  batches bigint[];
  mode text;
  cap jsonb;
  db_bytes bigint;
  active_bytes bigint;
  active_listens bigint;
  n_music bigint;
  bpl numeric;
  est_bytes bigint;
  peak_bg bigint;
  peak bigint;
  estimate jsonb;
begin
  if p_mode is null or p_mode not in ('auto', 'blue_green', 'replace') then raise exception 'lde_bad_mode' using errcode = '22023'; end if;
  perform lde._lock(o);
  perform lde._ensure_owner(o);
  perform lde._require_capacity();
  if exists (select 1 from lde.import_batches where owner_id = o and status = 'rolling_back') then
    raise exception 'lde_rollback_in_progress' using errcode = '55000';
  end if;
  matcher := lde._reviewed_matcher(o);
  fp := lde._fingerprint(o, matcher, 'q1');
  if matcher='m1-reviewed' and p_mode='replace' then raise exception 'lde_reviewed_requires_blue_green'; end if;
  select b.* into active from lde.builds b join lde.owner_state s on s.active_build_id = b.id where s.owner_id = o;
  if found and active.input_fingerprint = fp then
    update lde.owner_state set needs_rebuild = false where owner_id = o;
    return jsonb_build_object('build_id', active.id, 'noop', true, 'status', active.status);
  end if;

  -- Resume: an unfinished build computed from exactly the current inputs
  -- (same committed batches, decisions, settings, matcher and qualifier) is
  -- continued from its last completed window, in its original mode. Each
  -- completed window was committed atomically with its windows_done and
  -- window hash, so nothing is redone or double-counted.
  select * into cur from lde.builds where owner_id = o and status = 'building' order by id desc limit 1;
  if found and cur.input_fingerprint = fp and cur.matcher_version = matcher and cur.qualifier_version = 'q1' then
    perform lde._audit(o, 'build_resume', cur.id, jsonb_build_object('windows_done', cur.windows_done, 'windows', cardinality(cur.windows)));
    return jsonb_build_object('build_id', cur.id, 'noop', false, 'resumed', true, 'mode', cur.metrics ->> 'mode',
                              'windows_done', cur.windows_done, 'windows_total', cardinality(cur.windows),
                              'estimate', cur.metrics -> 'estimate');
  end if;

  select coalesce(array_agg(id order by id), '{}') into batches from lde.import_batches where owner_id = o and status = 'committed';

  -- Capacity projection. Sizes are measured on the LEAF partitions (heap +
  -- indexes + TOAST); the new build is projected from the active build's
  -- measured bytes per listen, or a conservative default for a first build.
  cap := lde._capacity();
  db_bytes := (cap ->> 'database_bytes')::bigint;
  active_bytes := case when active.id is not null then lde._build_bytes(active.id) else 0 end;
  active_listens := coalesce((active.metrics ->> 'listens')::bigint, 0);   -- activation folds counts into metrics
  select count(*) into n_music from lde.observations where owner_id = o and batch_id = any(batches) and content = 'music';
  bpl := case when active_listens >= 1000 and active_bytes > 0 then active_bytes::numeric / active_listens
              else lde._default_bytes_per_listen() end;
  est_bytes := ceil(n_music * bpl * 1.1);   -- +10% margin
  peak_bg := db_bytes + est_bytes;          -- active build kept until activation

  mode := case when matcher='m1-reviewed' or active.matcher_version='m1-reviewed' then 'blue_green' else p_mode end;
  if mode = 'auto' then
    mode := case when active.id is not null and peak_bg >= (cap ->> 'warn_mb')::numeric * 1048576 then 'replace' else 'blue_green' end;
  end if;
  -- replace frees the active build (by GC) before the new one grows.
  peak := case when mode = 'replace' then db_bytes - active_bytes + est_bytes else peak_bg end;
  estimate := jsonb_build_object(
    'database_mb', round(db_bytes / 1048576.0, 3),
    'active_build_mb', round(active_bytes / 1048576.0, 3),
    'build_mb', round(est_bytes / 1048576.0, 3),
    'basis', case when active_listens >= 1000 and active_bytes > 0 then 'active_build' else 'default' end,
    'projected_peak_mb', round(peak / 1048576.0, 3),
    'stop_mb', cap -> 'stop_mb');
  -- Never START a build whose projected peak reaches the stop threshold.
  -- Nothing has been changed yet, so refusing here is free.
  if peak >= (cap ->> 'stop_mb')::numeric * 1048576 then
    raise exception 'lde_capacity_projected_stop' using errcode = '53400',
      detail = format('mode=%s projected_peak_mb=%s stop_mb=%s', mode, estimate ->> 'projected_peak_mb', cap ->> 'stop_mb');
  end if;

  -- The inputs changed since the unfinished build started: it can never be
  -- activated (activation re-checks the fingerprint), so it is abandoned.
  update lde.builds set status = 'failed', metrics = metrics || '{"failure":"superseded"}' where owner_id = o and status = 'building';
  if mode = 'replace' and active.id is not null then
    update lde.builds set status = 'retired' where id = active.id;
    update lde.owner_state set active_build_id = null, updated_at = now() where owner_id = o;
  end if;
  select coalesce(array_agg(m order by m), '{}') into wins from (
    select distinct date_trunc('month', t_sort at time zone 'UTC')::date m
    from lde.observations where owner_id = o and batch_id = any(batches)) x;
  insert into lde.builds (owner_id, matcher_version, qualifier_version, input_fingerprint, batch_ids, windows)
  values (o, matcher, 'q1', fp, batches, wins) returning id into bid;
  perform lde._build_partitions(bid);
  update lde.builds set metrics = jsonb_build_object('mode', mode, 'estimate', estimate) where id = bid;
  perform lde._audit(o, 'build_start', bid, jsonb_build_object('windows', cardinality(wins), 'batches', cardinality(batches), 'mode', mode));
  return jsonb_build_object('build_id', bid, 'noop', false, 'resumed', false, 'windows_done', 0, 'windows_total', cardinality(wins),
                            'mode', mode, 'estimate', estimate);
end $$;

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
  n := cardinality(rws);

  insert into lde.listens (build_id, id, recording_id, ts_start, ts_end, start_uncert_s, ms_played, qualification, source_mask, flags)
  select b.id, t.obs_id, t.recording_id, t.ts_start, t.ts_end, t.uncert, t.ms, t.q, t.src_bit, t.flags from unnest(rws) t;
  insert into lde.listen_evidence (build_id, observation_id, listen_id, role, match_rule, delta_ms)
  select b.id, t.obs_id, t.obs_id, t.role, 0, t.delta_ms from unnest(rws) t where t.role <> 1;
  insert into lde.review_items (owner_id, build_id, kind, observation_ids, delta_ms)
  select o, b.id, 'duplicate_suspect', array[t.prev_id, t.obs_id], t.delta_ms from unnest(rws) t where t.flags & 1 = 1 and t.flags & 2 = 0;
  insert into lde.agg_daily_artist (build_id, day_utc, artist_id, plays_counted, plays_indeterminate, plays_not_qualified, plays_excluded, ms_played)
  select b.id, (coalesce(t.ts_start, t.ts_end) at time zone 'UTC')::date, t.artist_id,
         count(*) filter (where t.q in ('qualified', 'source_asserted') and t.flags & (2 | 32) = 0),
         count(*) filter (where t.q = 'indeterminate' and t.flags & (2 | 32) = 0),
         count(*) filter (where t.q = 'not_qualified' and t.flags & (2 | 32) = 0),
         count(*) filter (where t.flags & (2 | 32) <> 0),
         sum(t.ms) filter (where t.flags & (2 | 32) = 0)
  from unnest(rws) t group by 2, 3;

  -- Per-window content hash and counters, so activation never has to scan
  -- the whole build (keeps every call far below the statement timeout).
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
  select count(*) into li from lde.listens where build_id = b.id;
  per_obs := coalesce((b.metrics -> 'counts' ->> 'duplicate_suspect')::bigint, 0);
  -- Invariant 2 (m0): no cross-source merge, so the only stored evidence is
  -- one row per flagged duplicate suspect; the per-window counters agree.
  select count(*) into cross_pairs from lde.listen_evidence where build_id=b.id and role=2;
  if b.matcher_version='m1-reviewed' or exists(select 1 from lde.owner_state s join lde.builds ab on ab.id=s.active_build_id where s.owner_id=o and ab.matcher_version='m1-reviewed') then
    if not exists(select 1 from lde.proj_runs p where p.owner_id=o and p.build_id=b.id and p.status='complete'
      and p.version=lde._auto_proj_version()) then raise exception 'lde_reviewed_projection_required'; end if;
    if exists(
      select 1 from lde.listen_evidence e
      left join lde.listens l on l.build_id=b.id and l.id=e.listen_id
      left join lde.observations x on x.id=e.observation_id and x.owner_id=o
      left join lde.observations c on c.id=e.listen_id and c.owner_id=o
      where e.build_id=b.id and e.role=2 and (l.id is null or x.id is null or c.id is null
        or x.source_kind<>'lastfm_export' or c.source_kind<>'companion'
        or exists(select 1 from lde.listens z where z.build_id=b.id and z.id=e.observation_id))
    ) then raise exception 'lde_build_invariant_failed'; end if;
  end if;
  if (b.matcher_version='m0' and cross_pairs<>0)
    or cross_pairs<>coalesce((b.metrics->'counts'->>'reviewed_pairs')::bigint,0)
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

create or replace function lde._auto_due(o uuid) returns text
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  c lde.auto_config;
  s lde.auto_state;
  ab lde.builds;
  newest timestamptz;
begin
  select * into c from lde.auto_config where owner_id = o;
  if not found or not c.enabled or c.timezone is null then return null; end if;
  select * into s from lde.auto_state where owner_id = o;
  if found and (s.halted or s.phase <> 'idle' or coalesce(s.next_attempt_at, '-infinity') > now()) then return null; end if;
  if exists (select 1 from lde.import_batches where owner_id = o and status in ('staging', 'rolling_back')) then return null; end if;
  select b.* into ab from lde.builds b join lde.owner_state st on st.active_build_id = b.id where st.owner_id = o;
  if ab.id is null or ab.input_fingerprint <> lde._fingerprint(o, lde._reviewed_matcher(o), 'q1') then
    if not exists (select 1 from lde.import_batches where owner_id = o and status = 'committed') then return null; end if;
    select max(coalesce(committed_at, created_at)) into newest from lde.import_batches where owner_id = o and status = 'committed';
    if newest > now() - make_interval(mins => c.quiet_minutes)
       and (select min(coalesce(ib.committed_at, ib.created_at)) from lde.import_batches ib
            where ib.owner_id = o and ib.status = 'committed' and (ab.id is null or not (ib.id = any(ab.batch_ids))))
           > now() - make_interval(mins => c.max_wait_minutes) then
      return null;
    end if;
    if ab.id is not null and s.last_success_at is not null and s.last_success_at > now() - make_interval(mins => c.min_interval_minutes) then return null; end if;
    return 'rebuild';
  end if;
  if not exists (select 1 from lde.proj_runs r where r.owner_id = o and r.build_id = ab.id and r.status = 'complete'
                   and r.timezone = c.timezone and r.version = lde._auto_proj_version()) then
    return 'project';
  end if;
  return null;
end $$;

create or replace function public.lde_auto_status() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  c lde.auto_config;
  s lde.auto_state;
  ab lde.builds;
  b lde.builds;
  pr lde.proj_runs;
  serving lde.proj_runs;
begin
  select * into c from lde.auto_config where owner_id = o;
  select * into s from lde.auto_state where owner_id = o;
  select bb.* into ab from lde.builds bb join lde.owner_state st on st.active_build_id = bb.id where st.owner_id = o;
  if s.build_id is not null then select * into b from lde.builds where id = s.build_id and owner_id = o; end if;
  if s.run_id is not null then select * into pr from lde.proj_runs where id = s.run_id and owner_id = o; end if;
  select r.* into serving from lde.proj_runs r where r.owner_id = o and r.build_id = ab.id and r.status = 'complete' order by r.id desc limit 1;
  return jsonb_build_object(
    'enabled', coalesce(c.enabled, false),
    'timezone', c.timezone,
    'quiet_minutes', coalesce(c.quiet_minutes, 15),
    'min_interval_minutes', coalesce(c.min_interval_minutes, 60),
    'max_wait_minutes', coalesce(c.max_wait_minutes, 240),
    'phase', coalesce(s.phase, 'idle'),
    'halted', coalesce(s.halted, false),
    'due', case when coalesce(c.enabled, false) then lde._auto_due(o) end,
    'inputs_changed', ab.id is null and exists (select 1 from lde.import_batches where owner_id = o and status = 'committed')
                      or ab.input_fingerprint <> lde._fingerprint(o, lde._reviewed_matcher(o), 'q1'),
    'unreconciled_plays', coalesce((select sum(ib.rows_inserted) from lde.import_batches ib
       where ib.owner_id = o and ib.status = 'committed' and (ab.id is null or not (ib.id = any(ab.batch_ids)))), 0),
    'progress', case when coalesce(s.phase, 'idle') = 'idle' then null else jsonb_build_object(
       'started_at', s.started_at, 'units', s.units,
       'build_windows_done', b.windows_done, 'build_windows_total', cardinality(b.windows),
       'projection_steps_done', pr.steps_done, 'projection_steps_total', cardinality(pr.plan)) end,
    'serving', jsonb_build_object('build_id', ab.id, 'build_completed_at', ab.completed_at,
       'projection_run_id', serving.id, 'projection_completed_at', serving.completed_at, 'projection_timezone', serving.timezone),
    'last_success_at', s.last_success_at,
    'last_duration_ms', s.last_duration_ms,
    'consecutive_failures', coalesce(s.consecutive_failures, 0),
    'last_error', s.last_error,
    'next_attempt_at', s.next_attempt_at,
    'last_tick_at', s.last_tick_at,
    'recent', coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'ms', l.ms, 'code', l.code) order by l.id desc)
                        from (select * from lde.auto_log l where l.owner_id = o order by l.id desc limit 20) l), '[]'::jsonb));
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
      case when b.matcher_version='m1-reviewed' then 'Reviewed Last.fm/Companion pairs count once; other potential overlaps remain separate. Daily source counts use the primary observation.' else 'Cross-source reconciliation (LDE.3c) has not run: a play recorded by more than one source is counted once per source. Periods with more than one source are flagged.' end,
      'source_asserted plays (Last.fm scrobbles) were judged by the source''s own rules, not measured.',
      'Indeterminate plays are reported separately and are not counted as plays.',
      'Spotify start times are estimated (end minus ms_played); pauses make the true start earlier.',
      'Discovery dates are the first counted play in the imported history, not the true first listen.')) || case when b.matcher_version='m1-reviewed' then jsonb_build_object('reviewed_pairs', coalesce((b.metrics->>'reviewed_pairs')::bigint,0),'unapplied_reviewed_pairs',coalesce((b.metrics->>'unapplied_reviewed_pairs')::bigint,0)) else '{}'::jsonb end
  from lde.builds b left join lde.owner_state s on s.owner_id = b.owner_id where b.id = pr.build_id
$$;
commit;
