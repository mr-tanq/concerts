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
