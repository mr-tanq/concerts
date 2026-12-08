-- =====================================================================
-- LDE.5 — Projections (analytics foundation for Self, Insights, Wrapped
-- and private concert affinity)
--
-- PREPARED, NOT APPLIED. Requires LDE.1b and LDE.4b. The owner applies it
-- only with an explicit approval (docs/lde/PROJECTIONS.md, section 9).
-- Nothing calls these RPCs yet: Self, Insights, concert discovery and the
-- relay are unchanged.
--
-- What it computes, from the ACTIVE canonical build only (lde.listens of
-- owner_state.active_build_id), never from raw observation counts:
--   proj_day        per local day and source: plays by qualification,
--                   exclusions, measured duration, plays per local hour
--   proj_entity     all time (year 0) for every artist, track (recording)
--                   and album; per local year every artist and the top 200
--                   tracks and albums (by plays and by measured time):
--                   counts, measured duration, active days, first and last
--                   day (discovery)
--   proj_album      album identity (artist + normalised album title)
--   proj_affinity   private concert-affinity score per artist
--   mart_wrapped    one document per local year
-- Month and day rankings are computed live from the active build (one
-- local month is a few thousand listens, read through the time index).
--
-- Rules (docs/lde/ARCHITECTURE.md, docs/lde/PROJECTIONS.md):
--   * plays = qualified + source_asserted listens, excluding confirmed
--     duplicates (flag 2) and private sessions excluded by the owner's
--     setting (flag 32). Indeterminate and not-qualified listens are always
--     reported beside them, never folded in;
--   * durations come only from ms_played. A listen without a measured
--     duration is counted as unmeasured; no duration is ever estimated;
--   * local time: a Companion play uses the UTC offset the device recorded
--     at play time; every other listen uses the run's IANA time zone (with
--     its daylight-saving rules). Days, weeks, months and years are local;
--   * matcher m0 does not merge across sources: a play recorded by two
--     sources is two listens until LDE.3c. Every response says
--     cross_source_reconciled = false and flags periods with more than one
--     source as possible double counting;
--   * deterministic: every step hashes its rows by natural keys (normalised
--     names, never generated ids), the run hash chains them, so the same
--     history gives the same hash whatever the import order;
--   * resumable and bounded: one local month or one local year per call;
--     year steps also write every entity of the year to a per-run working
--     partition, all-time steps sum it (one entity kind per call), and a
--     cleanup step drops it, so no call reads the whole history and no row
--     is ever updated (no dead tuples);
--     the same (active build, time zone, version) continues an unfinished
--     run;
--   * storage: per-run partitions, dropped in O(1) when the run or its build
--     is superseded; capacity is projected before a run starts (300 MB
--     warning, 350 MB stop are unchanged) and a running run halts at the
--     critical threshold;
--   * privacy: the same posture as LDE.1b. Tables in schema lde, RLS and
--     owner policies, no grants; SECURITY DEFINER RPCs for `authenticated`
--     only, scoped by auth.uid(), search_path pinned, no temp objects.
--     The affinity projection never leaves the database: no workflow or
--     public script may call these RPCs (scripts/lde-privacy-guard.test.mjs).
--
-- Rollback: supabase/ops/lde5-rollback.sql (tested).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- Types (per-call working sets live in plpgsql arrays, never temp tables)
-- ---------------------------------------------------------------------
create type lde.proj_row as (
  id           bigint,
  recording_id bigint,
  artist_id    bigint,
  album_key    bigint,
  album_raw    text,
  src          lde.source_kind,
  src_bit      smallint,
  q            lde.qualification,
  flags        smallint,
  ms           integer,
  lt           timestamp,       -- local event time
  dev_off      boolean          -- local time from the device's recorded UTC offset
);

create type lde.entity_agg as (
  kind             smallint,    -- 1 artist, 2 track (recording), 3 album
  entity_id        bigint,      -- artist id, recording id, album key
  qualified        integer,
  source_asserted  integer,
  indeterminate    integer,
  not_qualified    integer,
  ms_measured      bigint,
  listens_ms_known integer,
  active_days      integer,
  first_day        date,
  last_day         date,
  source_mask      smallint
);

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
create table lde.proj_runs (
  id           bigint generated always as identity primary key,
  owner_id     uuid   not null references auth.users(id) on delete cascade,
  build_id     bigint not null references lde.builds(id) on delete cascade,
  timezone     text   not null,
  version      text   not null,
  plan         text[] not null,           -- 'm:YYYY-MM-01', 'y:YYYY', 'a:K', 'c', 'w:YYYY', 'f'
  steps_done   integer not null default 0,
  status       text   not null default 'building' check (status in ('building', 'complete', 'failed')),
  metrics      jsonb  not null default '{}'::jsonb,  -- counts and hashes only
  started_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index proj_runs_owner on lde.proj_runs (owner_id, status);
create index proj_runs_build on lde.proj_runs (build_id);

-- Partitioned BY RUN: superseding a run is a DROP of its partitions.
create table lde.proj_day (
  run_id             bigint  not null references lde.proj_runs(id) on delete cascade,
  local_day          date    not null,
  source_kind        lde.source_kind not null,
  qualified          integer not null,
  source_asserted    integer not null,
  indeterminate      integer not null,
  not_qualified      integer not null,
  excluded_private   integer not null,   -- flag 32 (owner setting)
  excluded_duplicate integer not null,   -- flag 2 (owner confirmed)
  duplicate_suspect  integer not null,   -- flag 1, still counted until the owner decides
  ms_measured        bigint  not null,   -- sum of ms_played of non-excluded listens
  listens_ms_known   integer not null,
  listens_ms_unknown integer not null,
  start_estimated    integer not null,
  device_offset      integer not null,   -- local time from the device's recorded offset
  hours              integer[] not null check (cardinality(hours) = 24),  -- plays per local hour
  primary key (run_id, local_day, source_kind)
) partition by list (run_id);

create table lde.proj_entity (
  run_id           bigint   not null references lde.proj_runs(id) on delete cascade,
  year             smallint not null,   -- local year; 0 = all time
  kind             smallint not null check (kind in (1, 2, 3)),
  entity_id        bigint   not null,
  qualified        integer  not null,
  source_asserted  integer  not null,
  indeterminate    integer  not null,
  not_qualified    integer  not null,
  ms_measured      bigint   not null,
  listens_ms_known integer  not null,
  active_days      integer  not null,
  first_day        date,                -- first local day with a counted play
  last_day         date,
  source_mask      smallint not null,
  primary key (run_id, year, kind, entity_id)
) partition by list (run_id);

-- Working rows of a running projection: every entity of every year, summed
-- into the all-time rows and then dropped with its partition (step 'c').
create table lde.proj_work (
  run_id           bigint   not null references lde.proj_runs(id) on delete cascade,
  year             smallint not null,
  kind             smallint not null,
  entity_id        bigint   not null,
  qualified        integer  not null,
  source_asserted  integer  not null,
  indeterminate    integer  not null,
  not_qualified    integer  not null,
  ms_measured      bigint   not null,
  listens_ms_known integer  not null,
  active_days      integer  not null,
  first_day        date,
  last_day         date,
  source_mask      smallint not null
) partition by list (run_id);

create table lde.proj_album (
  run_id    bigint not null references lde.proj_runs(id) on delete cascade,
  album_key bigint not null,
  artist_id bigint not null,
  title     text   not null,
  primary key (run_id, album_key)
) partition by list (run_id);

create table lde.proj_affinity (
  run_id          bigint   not null references lde.proj_runs(id) on delete cascade,
  artist_id       bigint   not null,
  score           real     not null check (score >= 0 and score <= 1),
  plays           integer  not null,
  plays_last_year integer  not null,
  years_active    smallint not null,
  last_day        date     not null,
  primary key (run_id, artist_id)
) partition by list (run_id);

create table lde.mart_wrapped (
  run_id bigint   not null references lde.proj_runs(id) on delete cascade,
  year   smallint not null,
  doc    jsonb    not null,
  primary key (run_id, year)
) partition by list (run_id);

-- RLS + owner policies on the new parents; no grants (defence in depth).
alter table lde.proj_runs enable row level security;
create policy proj_runs_owner on lde.proj_runs as permissive for all to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
do $$
declare t text; pred text := 'exists (select 1 from lde.proj_runs r where r.id = run_id and r.owner_id = (select auth.uid()))';
begin
  foreach t in array array['proj_day', 'proj_entity', 'proj_work', 'proj_album', 'proj_affinity', 'mart_wrapped'] loop
    execute format('alter table lde.%I enable row level security', t);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (%s) with check (%s)', t || '_owner', t, pred, pred);
  end loop;
end $$;

do $$
declare roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
  t text;
begin
  foreach t in array array['proj_runs', 'proj_day', 'proj_entity', 'proj_work', 'proj_album', 'proj_affinity', 'mart_wrapped'] loop
    execute format('revoke all on table lde.%I from public', t);
    if roles is not null then execute format('revoke all on table lde.%I from %s', t, roles); end if;
  end loop;
  execute 'revoke all on sequence lde.proj_runs_id_seq from public' || coalesce(', ' || roles, '');
end $$;

-- =====================================================================
-- Internal helpers
-- =====================================================================

create function lde._proj_tables() returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select array['proj_day', 'proj_entity', 'proj_work', 'proj_album', 'proj_affinity', 'mart_wrapped']
$$;

create function lde._proj_partitions(rid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text; part text; roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
  pred text := 'exists (select 1 from lde.proj_runs r where r.id = run_id and r.owner_id = (select auth.uid()))';
begin
  foreach t in array lde._proj_tables() loop
    part := t || '_r' || rid;
    execute format('create table lde.%I partition of lde.%I for values in (%s)', part, t, rid);
    execute format('alter table lde.%I enable row level security', part);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (%s) with check (%s)', part || '_owner', part, pred, pred);
    execute format('revoke all on table lde.%I from public', part);
    if roles is not null then execute format('revoke all on table lde.%I from %s', part, roles); end if;
  end loop;
end $$;

create function lde._drop_proj_partitions(rid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text;
begin
  foreach t in array lde._proj_tables() loop
    execute format('drop table if exists lde.%I', t || '_r' || rid);
  end loop;
end $$;

-- Drop a run: its partitions (O(1)), then its row.
create function lde._drop_proj_run(rid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform lde._drop_proj_partitions(rid);
  delete from lde.proj_runs where id = rid;
end $$;

create function lde._proj_bytes(rid bigint) returns bigint
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(pg_catalog.pg_total_relation_size(p.relid)), 0)::bigint
  from unnest(lde._proj_tables()) as t(name),
       lateral pg_catalog.pg_partition_tree(pg_catalog.to_regclass('lde.' || t.name || '_r' || rid)) p
  where p.isleaf
$$;

-- Bytes per listen used to project a run before it starts: the PEAK while
-- it runs (result plus working rows, and the complete run it replaces is
-- counted separately as part of the database). Measured on the
-- 305,600-observation synthetic history (docs/lde/PROJECTIONS.md, section 6):
-- about 32 bytes per listen when complete, about 90 at the peak; rounded up
-- so the projection errs high.
create function lde._proj_bytes_per_listen() returns integer
language sql immutable set search_path = pg_catalog, pg_temp as $$ select 100 $$;

-- Tracks and albums kept per local year (by plays, and by measured time).
-- Every artist is kept for every year, and every entity for all time.
create function lde._proj_year_top() returns integer
language sql immutable set search_path = pg_catalog, pg_temp as $$ select 200 $$;

-- LDE.1b's helper, now also dropping the projection runs of the build
-- (lde_build_gc and lde_delete_all free builds through it). The original
-- body is restored by supabase/ops/lde5-rollback.sql.
create or replace function lde._drop_build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text; rid bigint;
begin
  for rid in select id from lde.proj_runs where build_id = bid order by id loop
    perform lde._drop_proj_run(rid);
  end loop;
  foreach t in array array['listen_evidence', 'agg_daily_artist', 'listens'] loop
    execute format('drop table if exists lde.%I', t || '_b' || bid);
  end loop;
end $$;

-- Listens of one build whose LOCAL event time is in [p_lo, p_hi).
-- The event time is the observation's t_sort (estimated start, else the
-- source's timestamp), exactly what LDE.1b's daily aggregate uses. Local
-- offsets are at most 14 hours, so the UTC range is widened by 15 hours and
-- the exact local range is applied after conversion. Reads the
-- (owner_id, t_sort) index and each listen by primary key.
create function lde._proj_rows(p_owner uuid, p_build bigint, p_tz text, p_lo timestamp, p_hi timestamp)
returns setof lde.proj_row
language sql stable set search_path = pg_catalog, pg_temp as $$
  select z.id, z.recording_id, z.artist_id, z.album_key, z.album_raw, z.src, z.src_bit, z.q, z.flags, z.ms, z.lt, z.dev_off
  from (
    select l.id, l.recording_id, r.artist_id,
           case when n.album_norm is not null
                then pg_catalog.hashtextextended(a.norm_key || chr(31) || n.album_norm, 0) end as album_key,
           st.album_raw, x.source_kind as src, l.source_mask as src_bit, l.qualification as q, l.flags,
           l.ms_played as ms,
           case when co.utc_offset_min is not null
                then (x.t_sort at time zone 'UTC') + make_interval(mins => co.utc_offset_min)
                else x.t_sort at time zone p_tz end as lt,
           co.utc_offset_min is not null as dev_off
    from lde.observations x
    join lde.listens l on l.build_id = p_build and l.id = x.id
    join lde.source_tracks st on st.id = x.source_track_id
    join lde.recordings r on r.id = l.recording_id
    join lde.artists a on a.id = r.artist_id
    left join lde.companion_observations co on co.observation_id = x.id
    cross join lateral (select lde.norm_text(st.album_raw) as album_norm) n
    where x.owner_id = p_owner
      and x.t_sort >= (p_lo at time zone 'UTC') - interval '15 hours'
      and x.t_sort <  (p_hi at time zone 'UTC') + interval '15 hours'
  ) z
  where z.lt >= p_lo and z.lt < p_hi
$$;

-- Per-entity aggregates of a working set: artists, tracks and albums.
-- Excluded listens (flags 2 and 32) are left out entirely.
create function lde._proj_entities(p_rows lde.proj_row[]) returns setof lde.entity_agg
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select k.kind, k.entity_id,
         (count(*) filter (where t.q = 'qualified'))::integer,
         (count(*) filter (where t.q = 'source_asserted'))::integer,
         (count(*) filter (where t.q = 'indeterminate'))::integer,
         (count(*) filter (where t.q = 'not_qualified'))::integer,
         coalesce(sum(t.ms), 0)::bigint,
         count(t.ms)::integer,
         (count(distinct t.lt::date) filter (where t.q in ('qualified', 'source_asserted')))::integer,
         min(t.lt::date) filter (where t.q in ('qualified', 'source_asserted')),
         max(t.lt::date) filter (where t.q in ('qualified', 'source_asserted')),
         coalesce(bit_or(t.src_bit) filter (where t.q in ('qualified', 'source_asserted')), 0)::smallint
  from unnest(p_rows) t
  cross join lateral (values (1::smallint, t.artist_id), (2::smallint, t.recording_id), (3::smallint, t.album_key)) as k(kind, entity_id)
  where t.flags & 34 = 0 and k.entity_id is not null
  group by k.kind, k.entity_id
$$;

create function lde._sources(mask smallint) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(s::text order by i), '[]'::jsonb)
  from unnest(enum_range(null::lde.source_kind)) with ordinality as e(s, i)
  where coalesce(mask, 0) & (1 << (i - 1)::integer) <> 0
$$;

-- Hash of the entity rows of one year (0 = all time) and optionally one
-- kind, by natural keys: normalised artist and track names, album keys.
create function lde._proj_entity_hash(p_run bigint, p_year smallint, p_kind smallint) returns text
language sql stable set search_path = pg_catalog, pg_temp as $$
  select encode(pg_catalog.sha256(convert_to(coalesce(string_agg(concat_ws('|', e.kind, k.key, e.qualified, e.source_asserted,
           e.indeterminate, e.not_qualified, e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask),
           E'\n' order by e.kind, k.key collate "C"), ''), 'UTF8')), 'hex')
  from lde.proj_entity e
  left join lde.artists a1 on e.kind = 1 and a1.id = e.entity_id
  left join lde.recordings r2 on e.kind = 2 and r2.id = e.entity_id
  left join lde.artists a2 on a2.id = r2.artist_id
  cross join lateral (select case e.kind when 1 then a1.norm_key when 2 then a2.norm_key || chr(31) || r2.norm_key
                                         else e.entity_id::text end as key) k
  where e.run_id = p_run and e.year = p_year and (p_kind is null or e.kind = p_kind)
$$;

-- Ranked, named list of entity aggregates. Ties: plays, then measured
-- duration, then the natural key (deterministic). Only entities with at
-- least one counted play are ranked.
create function lde._proj_rank(p_run bigint, p_rows lde.entity_agg[], p_limit integer, p_order text) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(z.item order by z.rn), '[]'::jsonb) from (
    select y.rn, jsonb_strip_nulls(jsonb_build_object(
             'rank', y.rn, 'key', y.key, 'name', y.name, 'artist', y.artist,
             'plays', y.qualified + y.source_asserted,
             'qualified', y.qualified, 'source_asserted', y.source_asserted,
             'indeterminate', y.indeterminate, 'not_qualified', y.not_qualified,
             'listening_ms_measured', y.ms_measured, 'listens_measured', y.listens_ms_known,
             'active_days', y.active_days, 'first_day', y.first_day, 'last_day', y.last_day,
             'sources', lde._sources(y.source_mask))) as item
    from (
      select row_number() over (order by case when p_order = 'ms' then e.ms_measured else 0 end desc,
                                         (e.qualified + e.source_asserted) desc, e.ms_measured desc, k.key collate "C") as rn,
             e.*, k.key,
             case e.kind when 1 then a1.display_name when 2 then r2.title else al.title end as name,
             case when e.kind in (2, 3) then a2.display_name end as artist
      from unnest(p_rows) e
      left join lde.artists a1 on e.kind = 1 and a1.id = e.entity_id
      left join lde.recordings r2 on e.kind = 2 and r2.id = e.entity_id
      left join lde.proj_album al on e.kind = 3 and al.run_id = p_run and al.album_key = e.entity_id
      left join lde.artists a2 on a2.id = coalesce(r2.artist_id, al.artist_id)
      cross join lateral (select case e.kind when 1 then a1.norm_key when 2 then a2.norm_key || ' / ' || r2.norm_key
                                             else e.entity_id::text end as key) k
      where e.qualified + e.source_asserted > 0
    ) y
    where y.rn <= greatest(1, least(coalesce(p_limit, 50), 500))
  ) z
$$;

create function lde._proj_stored(p_run bigint, p_year smallint, p_kind smallint) returns lde.entity_agg[]
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(array_agg(row(e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
           e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask)::lde.entity_agg), '{}')
  from lde.proj_entity e where e.run_id = p_run and e.year = p_year and e.kind = p_kind
$$;

-- Months (YYYY-MM) in [p_from, p_to] where more than one source has counted
-- plays: without cross-source reconciliation (LDE.3c) the same play may be
-- counted once per source there.
create function lde._proj_overlap_months(p_run bigint, p_from date, p_to date) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(m order by m), '[]'::jsonb) from (
    select to_char(date_trunc('month', d.local_day), 'YYYY-MM') as m
    from lde.proj_day d
    where d.run_id = p_run and d.qualified + d.source_asserted > 0
      and (p_from is null or d.local_day >= p_from) and (p_to is null or d.local_day <= p_to)
    group by 1 having count(distinct d.source_kind) > 1) z
$$;

-- The run that reads use: the latest complete run of the ACTIVE build.
create function lde._proj_ready(o uuid) returns lde.proj_runs
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare pr lde.proj_runs;
begin
  select r.* into pr from lde.proj_runs r join lde.owner_state s on s.owner_id = r.owner_id and s.active_build_id = r.build_id
  where r.owner_id = o and r.status = 'complete' order by r.id desc limit 1;
  if not found then raise exception 'lde_projection_not_ready' using errcode = '55000'; end if;
  return pr;
end $$;

-- Provenance and caveats carried by every read.
create function lde._proj_meta(pr lde.proj_runs) returns jsonb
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
      'Cross-source reconciliation (LDE.3c) has not run: a play recorded by more than one source is counted once per source. Periods with more than one source are flagged.',
      'source_asserted plays (Last.fm scrobbles) were judged by the source''s own rules, not measured.',
      'Indeterminate plays are reported separately and are not counted as plays.',
      'Spotify start times are estimated (end minus ms_played); pauses make the true start earlier.',
      'Discovery dates are the first counted play in the imported history, not the true first listen.'))
  from lde.builds b left join lde.owner_state s on s.owner_id = b.owner_id where b.id = pr.build_id
$$;

-- ---------------------------------------------------------------------
-- Steps (each one bounded unit of work; called by lde_projection_step)
-- ---------------------------------------------------------------------

-- One local month: daily rows per source.
create function lde._proj_step_month(pr lde.proj_runs, p_month date) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare rws lde.proj_row[]; v_hash text; v_counts jsonb;
begin
  select coalesce(array_agg(z), '{}') into rws
  from lde._proj_rows(pr.owner_id, pr.build_id, pr.timezone, p_month::timestamp, (p_month + interval '1 month')::timestamp) z;

  with t as (
    select u.*, u.lt::date as dd, extract(hour from u.lt)::integer as hr,
           (u.q in ('qualified', 'source_asserted') and u.flags & 34 = 0) as counted
    from unnest(rws) u
  ), g as (
    select t.dd, t.src,
           count(*) filter (where t.q = 'qualified' and t.flags & 34 = 0) as qn,
           count(*) filter (where t.q = 'source_asserted' and t.flags & 34 = 0) as san,
           count(*) filter (where t.q = 'indeterminate' and t.flags & 34 = 0) as indn,
           count(*) filter (where t.q = 'not_qualified' and t.flags & 34 = 0) as nqn,
           count(*) filter (where t.flags & 34 = 32) as xpn,
           count(*) filter (where t.flags & 2 = 2) as xdn,
           count(*) filter (where t.flags & 1 = 1 and t.flags & 34 = 0) as dsn,
           coalesce(sum(t.ms) filter (where t.flags & 34 = 0), 0) as msn,
           count(t.ms) filter (where t.flags & 34 = 0) as mkn,
           count(*) filter (where t.ms is null and t.flags & 34 = 0) as mun,
           count(*) filter (where t.flags & 16 = 16 and t.flags & 34 = 0) as sen,
           count(*) filter (where t.dev_off) as don
    from t group by t.dd, t.src
  ), hc as (
    select t.dd, t.src, t.hr, count(*)::integer as n from t where t.counted group by t.dd, t.src, t.hr
  )
  insert into lde.proj_day (run_id, local_day, source_kind, qualified, source_asserted, indeterminate, not_qualified,
                            excluded_private, excluded_duplicate, duplicate_suspect, ms_measured, listens_ms_known,
                            listens_ms_unknown, start_estimated, device_offset, hours)
  select pr.id, g.dd, g.src, g.qn, g.san, g.indn, g.nqn, g.xpn, g.xdn, g.dsn, g.msn, g.mkn, g.mun, g.sen, g.don,
         (select array_agg(coalesce(hc.n, 0) order by gs.h) from generate_series(0, 23) as gs(h)
            left join hc on hc.dd = g.dd and hc.src = g.src and hc.hr = gs.h)
  from g;

  select encode(pg_catalog.sha256(convert_to(coalesce(string_agg(concat_ws('|', to_char(d.local_day, 'YYYY-MM-DD'), d.source_kind,
           d.qualified, d.source_asserted, d.indeterminate, d.not_qualified, d.excluded_private, d.excluded_duplicate, d.duplicate_suspect,
           d.ms_measured, d.listens_ms_known, d.listens_ms_unknown, d.start_estimated, d.device_offset, array_to_string(d.hours, ',')),
           E'\n' order by d.local_day, d.source_kind), ''), 'UTF8')), 'hex') into v_hash
  from lde.proj_day d where d.run_id = pr.id and d.local_day >= p_month and d.local_day < (p_month + interval '1 month')::date;

  select jsonb_build_object(
      'listens', count(*),
      'qualified', count(*) filter (where u.q = 'qualified' and u.flags & 34 = 0),
      'source_asserted', count(*) filter (where u.q = 'source_asserted' and u.flags & 34 = 0),
      'indeterminate', count(*) filter (where u.q = 'indeterminate' and u.flags & 34 = 0),
      'not_qualified', count(*) filter (where u.q = 'not_qualified' and u.flags & 34 = 0),
      'excluded_private', count(*) filter (where u.flags & 34 = 32),
      'excluded_duplicate', count(*) filter (where u.flags & 2 = 2),
      'listens_ms_known', count(u.ms) filter (where u.flags & 34 = 0),
      'listens_ms_unknown', count(*) filter (where u.ms is null and u.flags & 34 = 0),
      'device_offset', count(*) filter (where u.dev_off))
    into v_counts from unnest(rws) u;
  return jsonb_build_object('hash', v_hash, 'counts', v_counts);
end $$;

-- One local year: year rows (every artist, the top tracks and albums),
-- working rows for all time, album identities.
create function lde._proj_step_year(pr lde.proj_runs, p_year integer) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare rws lde.proj_row[]; ents lde.entity_agg[]; v_top integer := lde._proj_year_top(); v_entities jsonb;
begin
  select coalesce(array_agg(z), '{}') into rws
  from lde._proj_rows(pr.owner_id, pr.build_id, pr.timezone, make_date(p_year, 1, 1)::timestamp, make_date(p_year + 1, 1, 1)::timestamp) z;
  select coalesce(array_agg(e), '{}') into ents from lde._proj_entities(rws) e;

  -- Year rows. The order and the natural key are those of lde._proj_rank,
  -- so the stored top is exactly what a ranking of the year shows.
  insert into lde.proj_entity (run_id, year, kind, entity_id, qualified, source_asserted, indeterminate, not_qualified,
                               ms_measured, listens_ms_known, active_days, first_day, last_day, source_mask)
  select pr.id, p_year::smallint, x.kind, x.entity_id, x.qualified, x.source_asserted, x.indeterminate, x.not_qualified,
         x.ms_measured, x.listens_ms_known, x.active_days, x.first_day, x.last_day, x.source_mask
  from (
    select e.*,
           row_number() over (partition by e.kind order by (e.qualified + e.source_asserted) desc, e.ms_measured desc, nk.key collate "C") as rn_p,
           row_number() over (partition by e.kind order by e.ms_measured desc, (e.qualified + e.source_asserted) desc, nk.key collate "C") as rn_m
    from unnest(ents) e
    left join lde.recordings r2 on e.kind = 2 and r2.id = e.entity_id
    left join lde.artists a1 on e.kind in (1, 2) and a1.id = case e.kind when 1 then e.entity_id else r2.artist_id end
    cross join lateral (select case e.kind when 1 then a1.norm_key when 2 then a1.norm_key || ' / ' || r2.norm_key
                                           else e.entity_id::text end as key) nk
  ) x
  where x.kind = 1 or (x.qualified + x.source_asserted > 0 and (x.rn_p <= v_top or x.rn_m <= v_top));

  -- Every entity of the year, for the all-time steps.
  insert into lde.proj_work (run_id, year, kind, entity_id, qualified, source_asserted, indeterminate, not_qualified,
                             ms_measured, listens_ms_known, active_days, first_day, last_day, source_mask)
  select pr.id, p_year::smallint, e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
         e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask
  from unnest(ents) e;

  -- Album display text: the smallest spelling in the first year it appears
  -- (years run in order, so this does not depend on import order).
  insert into lde.proj_album (run_id, album_key, artist_id, title)
  select pr.id, u.album_key, min(u.artist_id), min(u.album_raw collate "C")
  from unnest(rws) u where u.album_key is not null and u.flags & 34 = 0
  group by u.album_key
  on conflict (run_id, album_key) do nothing;

  select jsonb_build_object(p_year::text, jsonb_object_agg(z.kind::text, z.n)) into v_entities from (
    select e.kind, count(*) filter (where e.qualified + e.source_asserted > 0) as n from unnest(ents) e group by e.kind) z;
  return jsonb_build_object('hash', lde._proj_entity_hash(pr.id, p_year::smallint, null), 'entities', coalesce(v_entities, '{}'::jsonb));
end $$;

-- All time for one kind: sums of the working rows (years partition the
-- days, so active days add up exactly).
create function lde._proj_step_alltime(pr lde.proj_runs, p_kind smallint) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  insert into lde.proj_entity (run_id, year, kind, entity_id, qualified, source_asserted, indeterminate, not_qualified,
                               ms_measured, listens_ms_known, active_days, first_day, last_day, source_mask)
  select pr.id, 0, w.kind, w.entity_id, sum(w.qualified)::integer, sum(w.source_asserted)::integer, sum(w.indeterminate)::integer,
         sum(w.not_qualified)::integer, sum(w.ms_measured)::bigint, sum(w.listens_ms_known)::integer, sum(w.active_days)::integer,
         min(w.first_day), max(w.last_day), bit_or(w.source_mask)
  from lde.proj_work w where w.run_id = pr.id and w.kind = p_kind
  group by w.kind, w.entity_id;
  return jsonb_build_object('hash', lde._proj_entity_hash(pr.id, 0::smallint, p_kind));
end $$;

-- Drop the working rows (O(1), space returned at once) and refresh the
-- planner statistics of the run's partitions for the remaining steps.
create function lde._proj_step_cleanup(pr lde.proj_runs) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_peak bigint := lde._proj_bytes(pr.id);
begin
  execute format('drop table if exists lde.%I', 'proj_work_r' || pr.id);
  execute format('analyze lde.%I, lde.%I, lde.%I', 'proj_day_r' || pr.id, 'proj_entity_r' || pr.id, 'proj_album_r' || pr.id);
  return jsonb_build_object('hash', 'cleanup', 'peak_bytes', v_peak);
end $$;

-- One Wrapped document per local year with counted plays.
create function lde._proj_step_wrapped(pr lde.proj_runs, p_year integer) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  y0 date := make_date(p_year, 1, 1);
  y1 date := make_date(p_year + 1, 1, 1);
  tot record;
  v_doc jsonb;
begin
  select coalesce(sum(d.qualified), 0) as q, coalesce(sum(d.source_asserted), 0) as sa, coalesce(sum(d.indeterminate), 0) as ind,
         coalesce(sum(d.not_qualified), 0) as nq, coalesce(sum(d.excluded_private), 0) as xp, coalesce(sum(d.excluded_duplicate), 0) as xd,
         coalesce(sum(d.duplicate_suspect), 0) as ds, coalesce(sum(d.ms_measured), 0) as ms,
         coalesce(sum(d.listens_ms_known), 0) as mk, coalesce(sum(d.listens_ms_unknown), 0) as mu
    into tot
  from lde.proj_day d where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1;
  if tot.q + tot.sa = 0 then
    return jsonb_build_object('hash', 'empty:' || p_year);
  end if;

  v_doc := jsonb_build_object(
    'year', p_year,
    'plays', tot.q + tot.sa,
    'qualification', jsonb_build_object('qualified', tot.q, 'source_asserted', tot.sa, 'indeterminate', tot.ind, 'not_qualified', tot.nq),
    'excluded', jsonb_build_object('private_session', tot.xp, 'duplicate_confirmed', tot.xd),
    'duplicate_suspects_counted', tot.ds,
    'listening_ms_measured', tot.ms,
    'duration_coverage', jsonb_build_object('listens_measured', tot.mk, 'listens_unmeasured', tot.mu,
                           'share_measured', case when tot.mk + tot.mu > 0 then round(tot.mk::numeric / (tot.mk + tot.mu), 4) end),
    'active_days', (select count(distinct d.local_day) from lde.proj_day d
                     where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1 and d.qualified + d.source_asserted > 0),
    'longest_streak_days', (select coalesce(max(n), 0) from (
        select count(*) as n from (
          select dd, dd - (row_number() over (order by dd))::integer as grp from (
            select distinct d.local_day as dd from lde.proj_day d
            where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1 and d.qualified + d.source_asserted > 0) a) b
        group by grp) c),
    'top_artists', lde._proj_rank(pr.id, lde._proj_stored(pr.id, p_year::smallint, 1::smallint), 10, 'plays'),
    'top_tracks', lde._proj_rank(pr.id, lde._proj_stored(pr.id, p_year::smallint, 2::smallint), 10, 'plays'),
    'top_albums', lde._proj_rank(pr.id, lde._proj_stored(pr.id, p_year::smallint, 3::smallint), 10, 'plays'),
    'top_month', (select jsonb_build_object('month', to_char(date_trunc('month', d.local_day), 'YYYY-MM'), 'plays', sum(d.qualified + d.source_asserted))
                  from lde.proj_day d where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1
                  group by date_trunc('month', d.local_day) order by sum(d.qualified + d.source_asserted) desc, date_trunc('month', d.local_day) limit 1),
    'new_artists', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 1 and e.first_day >= y0 and e.first_day < y1),
    'new_tracks', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 2 and e.first_day >= y0 and e.first_day < y1),
    'new_albums', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 3 and e.first_day >= y0 and e.first_day < y1),
    'top_new_artists', lde._proj_rank(pr.id, (
        select coalesce(array_agg(row(e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
                 e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask)::lde.entity_agg), '{}')
        from lde.proj_entity e join lde.proj_entity f on f.run_id = e.run_id and f.year = 0 and f.kind = 1 and f.entity_id = e.entity_id
        where e.run_id = pr.id and e.year = p_year and e.kind = 1 and f.first_day >= y0 and f.first_day < y1), 5, 'plays'),
    'first_year_of_data', not exists (select 1 from lde.proj_day d where d.run_id = pr.id and d.local_day < y0
                                       and d.qualified + d.source_asserted > 0),
    'peak_hour', (select h.h - 1 from lde.proj_day d, unnest(d.hours) with ordinality as h(n, h)
                  where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1
                  group by h.h order by sum(h.n) desc, h.h limit 1),
    'peak_weekday', (select extract(isodow from d.local_day)::integer from lde.proj_day d
                     where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1
                     group by 1 order by sum(d.qualified + d.source_asserted) desc, 1 limit 1),
    'sources', (select jsonb_object_agg(z.s, z.p) from (
                  select d.source_kind::text as s, sum(d.qualified + d.source_asserted) as p from lde.proj_day d
                  where d.run_id = pr.id and d.local_day >= y0 and d.local_day < y1 group by 1) z),
    'months_with_multiple_sources', lde._proj_overlap_months(pr.id, y0, y1 - 1));

  insert into lde.mart_wrapped (run_id, year, doc) values (pr.id, p_year, v_doc);
  -- Hashed without display text (first spelling wins there, which depends on import order).
  return jsonb_build_object('hash', encode(pg_catalog.sha256(convert_to(
    regexp_replace(v_doc::text, '"(name|artist)": "([^"\\]|\\.)*"', '', 'g'), 'UTF8')), 'hex'));
end $$;

-- Last step: affinity, invariants, totals.
create function lde._proj_step_finalize(pr lde.proj_runs) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_listens bigint;
  d record;
  v_art_years bigint; v_art_all bigint; v_trk_all bigint;
  v_hash text;
  v_totals jsonb;
  v_last smallint;
begin
  -- Private concert affinity: counted plays per local year, weighted by
  -- recency with a two-year half-life measured from the latest year with
  -- plays (not from now(), so it is deterministic), normalised to [0, 1].
  select max(e.year) into v_last from lde.proj_entity e
  where e.run_id = pr.id and e.kind = 1 and e.year > 0 and e.qualified + e.source_asserted > 0;
  with s as (
    select e.entity_id as artist_id, sum((e.qualified + e.source_asserted) * power(0.5::numeric, (v_last - e.year) / 2.0)) as raw,
           sum(e.qualified + e.source_asserted) as plays,
           coalesce(sum(e.qualified + e.source_asserted) filter (where e.year = v_last), 0) as p_last, count(*) as years_active
    from lde.proj_entity e
    where e.run_id = pr.id and e.kind = 1 and e.year > 0 and e.qualified + e.source_asserted > 0
    group by e.entity_id
  )
  insert into lde.proj_affinity (run_id, artist_id, score, plays, plays_last_year, years_active, last_day)
  select pr.id, s.artist_id, least(1, round(s.raw / max(s.raw) over (), 6))::real, s.plays, s.p_last, s.years_active, e.last_day
  from s join lde.proj_entity e on e.run_id = pr.id and e.year = 0 and e.kind = 1 and e.entity_id = s.artist_id;

  -- Invariants: every listen of the build is projected exactly once (in
  -- one local day), and every counted play reaches its artist's year and
  -- all-time rows and its track's all-time row.
  select coalesce((b.metrics ->> 'listens')::bigint, 0) into v_listens from lde.builds b where b.id = pr.build_id;
  select coalesce(sum(x.qualified + x.source_asserted + x.indeterminate + x.not_qualified + x.excluded_private + x.excluded_duplicate), 0) as all_l,
         coalesce(sum(x.qualified + x.source_asserted), 0) as counted,
         coalesce(sum(x.qualified), 0) as q, coalesce(sum(x.source_asserted), 0) as sa, coalesce(sum(x.indeterminate), 0) as ind,
         coalesce(sum(x.not_qualified), 0) as nq, coalesce(sum(x.excluded_private), 0) as xp, coalesce(sum(x.excluded_duplicate), 0) as xd,
         coalesce(sum(x.duplicate_suspect), 0) as ds, coalesce(sum(x.ms_measured), 0) as ms,
         coalesce(sum(x.listens_ms_known), 0) as mk, coalesce(sum(x.listens_ms_unknown), 0) as mu,
         coalesce(sum(x.device_offset), 0) as dof, coalesce(sum(x.start_estimated), 0) as se
    into d from lde.proj_day x where x.run_id = pr.id;
  select coalesce(sum(e.qualified + e.source_asserted) filter (where e.kind = 1 and e.year > 0), 0),
         coalesce(sum(e.qualified + e.source_asserted) filter (where e.kind = 1 and e.year = 0), 0),
         coalesce(sum(e.qualified + e.source_asserted) filter (where e.kind = 2 and e.year = 0), 0)
    into v_art_years, v_art_all, v_trk_all
  from lde.proj_entity e where e.run_id = pr.id;

  v_totals := jsonb_build_object(
    'listens', d.all_l, 'plays', d.counted, 'qualified', d.q, 'source_asserted', d.sa, 'indeterminate', d.ind,
    'not_qualified', d.nq, 'excluded_private', d.xp, 'excluded_duplicate', d.xd, 'duplicate_suspect', d.ds,
    'listening_ms_measured', d.ms, 'listens_ms_known', d.mk, 'listens_ms_unknown', d.mu,
    'device_offset', d.dof, 'start_estimated', d.se,
    'artists', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 1),
    'tracks', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 2),
    'albums', (select count(*) from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.kind = 3),
    'wrapped_years', (select count(*) from lde.mart_wrapped w where w.run_id = pr.id));

  if d.all_l <> v_listens or v_art_years <> d.counted or v_art_all <> d.counted or v_trk_all <> d.counted then
    return jsonb_build_object('failure', 'invariant', 'detail', jsonb_build_object(
      'build_listens', v_listens, 'projected_listens', d.all_l, 'plays', d.counted, 'artist_year_plays', v_art_years,
      'artist_all_plays', v_art_all, 'track_all_plays', v_trk_all));
  end if;

  -- Hash of the all-time rows and of the affinity projection.
  select encode(pg_catalog.sha256(convert_to(lde._proj_entity_hash(pr.id, 0::smallint, null) || coalesce(string_agg(concat_ws('|', a.norm_key,
           x.score, x.plays, x.plays_last_year, x.years_active, to_char(x.last_day, 'YYYY-MM-DD')), E'\n' order by a.norm_key collate "C"), ''),
           'UTF8')), 'hex')
    into v_hash
  from lde.proj_affinity x join lde.artists a on a.id = x.artist_id where x.run_id = pr.id;

  return jsonb_build_object('hash', v_hash, 'totals', v_totals);
end $$;

-- =====================================================================
-- Public RPCs (authenticated only)
-- =====================================================================

-- Start (or resume) the projection of the ACTIVE build in a time zone.
create function public.lde_projection_start(p_timezone text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.builds;
  pr lde.proj_runs;
  rid bigint;
  v_months date[];
  v_years integer[];
  v_plan text[];
  cap jsonb;
  v_listens bigint;
  est bigint;
  x record;
begin
  if p_timezone is null or length(p_timezone) > 64 or p_timezone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$'
     or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    raise exception 'lde_bad_timezone' using errcode = '22023';
  end if;
  perform lde._lock(o);
  select bb.* into b from lde.builds bb join lde.owner_state s on s.active_build_id = bb.id where s.owner_id = o;
  if not found then raise exception 'lde_no_active_build' using errcode = '55000'; end if;

  select * into pr from lde.proj_runs r where r.owner_id = o and r.build_id = b.id and r.timezone = p_timezone and r.version = 'p1'
    and r.status in ('building', 'complete') order by r.id desc limit 1;
  if found and pr.status = 'complete' then
    return jsonb_build_object('run_id', pr.id, 'noop', true, 'status', pr.status, 'steps_done', pr.steps_done,
                              'steps_total', cardinality(pr.plan));
  end if;
  if found then
    perform lde._audit(o, 'projection_resume', pr.id, jsonb_build_object('steps_done', pr.steps_done, 'steps', cardinality(pr.plan)));
    return jsonb_build_object('run_id', pr.id, 'noop', false, 'resumed', true, 'status', pr.status, 'steps_done', pr.steps_done,
                              'steps_total', cardinality(pr.plan), 'estimate', pr.metrics -> 'estimate');
  end if;

  -- Capacity: never START a run whose projected size reaches the stop
  -- threshold. The complete run being replaced is kept until the new one
  -- completes, so it is not subtracted.
  perform lde._require_capacity();
  cap := lde._capacity();
  v_listens := coalesce((b.metrics ->> 'listens')::bigint, 0);
  est := ceil(v_listens * lde._proj_bytes_per_listen() * 1.1) + 1048576;   -- +10%, +1 MB for empty partitions
  if (cap ->> 'database_bytes')::bigint + est >= (cap ->> 'stop_mb')::numeric * 1048576 then
    raise exception 'lde_capacity_projected_stop' using errcode = '53400',
      detail = format('projected_mb=%s stop_mb=%s', round(((cap ->> 'database_bytes')::bigint + est) / 1048576.0, 3), cap ->> 'stop_mb');
  end if;

  -- Unfinished or failed runs (other time zone, older build) are discarded.
  for x in select r.id from lde.proj_runs r where r.owner_id = o and r.status <> 'complete' order by r.id loop
    perform lde._drop_proj_run(x.id);
  end loop;

  -- Local months: every UTC month of the build and its neighbours (a local
  -- time is at most 14 hours from UTC). Empty months cost one cheap step.
  select coalesce(array_agg(m order by m), '{}') into v_months from (
    select distinct (w + v.d * interval '1 month')::date as m from unnest(b.windows) as w, (values (-1), (0), (1)) as v(d)) z;
  select coalesce(array_agg(yy order by yy), '{}') into v_years from (
    select distinct extract(year from m)::integer as yy from unnest(v_months) as m) z;
  v_plan := array(select 'm:' || to_char(m, 'YYYY-MM-DD') from unnest(v_months) as m order by m)
         || array(select 'y:' || yy from unnest(v_years) as yy order by yy)
         || array['a:1', 'a:2', 'a:3', 'c']
         || array(select 'w:' || yy from unnest(v_years) as yy order by yy)
         || array['f'];

  insert into lde.proj_runs (owner_id, build_id, timezone, version, plan, metrics)
  values (o, b.id, p_timezone, 'p1', v_plan, jsonb_build_object('estimate', jsonb_build_object(
    'database_mb', cap -> 'database_mb', 'run_mb', round(est / 1048576.0, 3), 'stop_mb', cap -> 'stop_mb')))
  returning id into rid;
  perform lde._proj_partitions(rid);
  perform lde._audit(o, 'projection_start', rid, jsonb_build_object('build_id', b.id, 'steps', cardinality(v_plan)));
  return jsonb_build_object('run_id', rid, 'noop', false, 'resumed', false, 'status', 'building', 'steps_done', 0,
                            'steps_total', cardinality(v_plan), 'estimate', jsonb_build_object('run_mb', round(est / 1048576.0, 3)));
end $$;

-- Run one step. Resumable: call until done = true.
create function public.lde_projection_step(p_run bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  pr lde.proj_runs;
  v_active bigint;
  v_step text;
  res jsonb;
  v_hashes jsonb;
  v_final text;
  x record;
begin
  perform lde._lock(o);
  select * into pr from lde.proj_runs where id = p_run and owner_id = o for update;
  if not found then raise exception 'lde_projection_not_found' using errcode = '22023'; end if;
  if pr.status = 'complete' then
    return jsonb_build_object('run_id', pr.id, 'done', true, 'steps_done', pr.steps_done, 'steps_total', cardinality(pr.plan));
  end if;
  if pr.status <> 'building' then raise exception 'lde_projection_not_building' using errcode = '55000'; end if;
  select active_build_id into v_active from lde.owner_state where owner_id = o;
  if v_active is distinct from pr.build_id then
    update lde.proj_runs set status = 'failed', metrics = metrics || '{"failure":"build_changed"}' where id = pr.id;
    return jsonb_build_object('run_id', pr.id, 'done', false, 'failed', true, 'failure', 'build_changed');
  end if;
  -- Hard guard while growing (an admitted run halts at the critical
  -- threshold, stays 'building', and resumes once space is freed).
  if lde._capacity() ->> 'status' = 'critical' then
    raise exception 'lde_capacity_critical' using errcode = '53400';
  end if;

  v_step := pr.plan[pr.steps_done + 1];
  res := case left(v_step, 1)
    when 'm' then lde._proj_step_month(pr, to_date(substr(v_step, 3), 'YYYY-MM-DD'))
    when 'y' then lde._proj_step_year(pr, substr(v_step, 3)::integer)
    when 'a' then lde._proj_step_alltime(pr, substr(v_step, 3)::smallint)
    when 'c' then lde._proj_step_cleanup(pr)
    when 'w' then lde._proj_step_wrapped(pr, substr(v_step, 3)::integer)
    else lde._proj_step_finalize(pr) end;

  if res ? 'failure' then
    update lde.proj_runs set status = 'failed', metrics = metrics || jsonb_build_object('failure', res -> 'failure', 'detail', res -> 'detail')
     where id = pr.id;
    perform lde._audit(o, 'projection_failed', pr.id, res -> 'detail');
    return jsonb_build_object('run_id', pr.id, 'done', false, 'failed', true, 'failure', res -> 'failure', 'detail', res -> 'detail');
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
    return jsonb_build_object('run_id', pr.id, 'done', false, 'step', v_step, 'steps_done', pr.steps_done + 1, 'steps_total', cardinality(pr.plan));
  end if;

  -- Complete: chain the step hashes, record totals and size, and drop every
  -- other run of the owner (superseded time zone or build).
  select encode(pg_catalog.sha256(convert_to(string_agg(h, ',' order by i), 'UTF8')), 'hex') into v_final
  from jsonb_array_elements_text(v_hashes) with ordinality as w(h, i);
  update lde.proj_runs set status = 'complete', completed_at = now(),
    metrics = (metrics - 'step_hashes') || jsonb_build_object('projection_hash', v_final, 'totals', res -> 'totals')
  where id = pr.id;
  for x in select r.id from lde.proj_runs r where r.owner_id = o and r.id <> pr.id order by r.id loop
    perform lde._drop_proj_run(x.id);
  end loop;
  update lde.proj_runs set metrics = metrics || jsonb_build_object('bytes', lde._proj_bytes(pr.id)) where id = pr.id;
  perform lde._audit(o, 'projection_complete', pr.id, jsonb_build_object('steps', cardinality(pr.plan)));
  return jsonb_build_object('run_id', pr.id, 'done', true, 'steps_done', cardinality(pr.plan), 'steps_total', cardinality(pr.plan),
                            'projection_hash', v_final, 'totals', res -> 'totals');
end $$;

create function public.lde_projection_status() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); v_active bigint;
begin
  select active_build_id into v_active from lde.owner_state where owner_id = o;
  return jsonb_build_object(
    'active_build_id', v_active,
    'ready', exists (select 1 from lde.proj_runs r where r.owner_id = o and r.build_id = v_active and r.status = 'complete'),
    'runs', (select coalesce(jsonb_agg(jsonb_build_object('run_id', r.id, 'build_id', r.build_id, 'timezone', r.timezone,
               'version', r.version, 'status', r.status, 'steps_done', r.steps_done, 'steps_total', cardinality(r.plan),
               'started_at', r.started_at, 'completed_at', r.completed_at,
               'projection_hash', r.metrics ->> 'projection_hash', 'failure', r.metrics ->> 'failure',
               'totals', r.metrics -> 'totals', 'mb', round(lde._proj_bytes(r.id) / 1048576.0, 3)) order by r.id), '[]'::jsonb)
             from lde.proj_runs r where r.owner_id = o),
    'capacity', lde._capacity());
end $$;

-- Totals per period: all, year, month, ISO week (Monday) or day; local time.
create function public.lde_stats(p_grain text default 'month', p_from date default null, p_to date default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; v_rows jsonb; v_n integer;
begin
  if p_grain is null or p_grain not in ('all', 'year', 'month', 'week', 'day') then raise exception 'lde_bad_grain' using errcode = '22023'; end if;
  if p_from > p_to then raise exception 'lde_bad_range' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  with d as (
    select x.*, case p_grain when 'all' then 'all'
                             when 'year' then to_char(x.local_day, 'YYYY')
                             when 'month' then to_char(x.local_day, 'YYYY-MM')
                             when 'week' then to_char(date_trunc('week', x.local_day), 'YYYY-MM-DD')
                             else to_char(x.local_day, 'YYYY-MM-DD') end as period
    from lde.proj_day x
    where x.run_id = pr.id and (p_from is null or x.local_day >= p_from) and (p_to is null or x.local_day <= p_to)
  ), ps as (
    select d.period, d.source_kind, sum(d.qualified) as q, sum(d.source_asserted) as sa, sum(d.indeterminate) as ind,
           sum(d.not_qualified) as nq, sum(d.excluded_private) as xp, sum(d.excluded_duplicate) as xd,
           sum(d.duplicate_suspect) as ds, sum(d.ms_measured) as ms, sum(d.listens_ms_known) as mk, sum(d.listens_ms_unknown) as mu
    from d group by d.period, d.source_kind
  ), pd as (
    select d.period, count(distinct d.local_day) filter (where d.qualified + d.source_asserted > 0) as active_days,
           min(d.local_day) as first_day, max(d.local_day) as last_day
    from d group by d.period
  ), agg as (
    select ps.period, sum(ps.q + ps.sa) as plays, sum(ps.q) as q, sum(ps.sa) as sa, sum(ps.ind) as ind, sum(ps.nq) as nq,
           sum(ps.xp) as xp, sum(ps.xd) as xd, sum(ps.ds) as ds, sum(ps.ms) as ms, sum(ps.mk) as mk, sum(ps.mu) as mu,
           jsonb_object_agg(ps.source_kind::text, ps.q + ps.sa) as by_source,
           count(*) filter (where ps.q + ps.sa > 0) as n_src
    from ps group by ps.period
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'period', agg.period, 'plays', agg.plays, 'qualified', agg.q, 'source_asserted', agg.sa,
           'indeterminate', agg.ind, 'not_qualified', agg.nq,
           'excluded', jsonb_build_object('private_session', agg.xp, 'duplicate_confirmed', agg.xd),
           'duplicate_suspects_counted', agg.ds,
           'listening_ms_measured', agg.ms, 'listens_measured', agg.mk, 'listens_unmeasured', agg.mu,
           'share_measured', case when agg.mk + agg.mu > 0 then round(agg.mk / (agg.mk + agg.mu), 4) end,
           'active_days', pd.active_days, 'first_day', pd.first_day, 'last_day', pd.last_day,
           'by_source', agg.by_source, 'possible_double_count', agg.n_src > 1)
         order by agg.period collate "C"), '[]'::jsonb), count(*)
    into v_rows, v_n
  from agg join pd on pd.period = agg.period;
  return jsonb_build_object('grain', p_grain, 'from', p_from, 'to', p_to, 'periods', v_n, 'rows', v_rows,
                            'meta', lde._proj_meta(pr));
end $$;

-- Rankings of artists, tracks or albums for all time, a year, a month or a
-- day, by plays (default) or by measured duration.
create function public.lde_top(p_kind text, p_period text default 'all', p_limit integer default 50, p_order text default 'plays')
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  pr lde.proj_runs;
  k smallint := case p_kind when 'artist' then 1 when 'track' then 2 when 'album' then 3 end;
  v_ents lde.entity_agg[];
  v_lo date; v_hi date;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 500));
  v_total bigint;
  v_note jsonb := '{}'::jsonb;
begin
  if k is null then raise exception 'lde_bad_kind' using errcode = '22023'; end if;
  if p_order is null or p_order not in ('plays', 'ms') then raise exception 'lde_bad_order' using errcode = '22023'; end if;
  if p_period is null or p_period !~ '^(all|\d{4}|\d{4}-\d{2}|\d{4}-\d{2}-\d{2})$' then raise exception 'lde_bad_period' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  begin
    if p_period = 'all' then
      v_ents := lde._proj_stored(pr.id, 0::smallint, k);
    elsif length(p_period) = 4 then
      v_lo := make_date(p_period::integer, 1, 1); v_hi := make_date(p_period::integer + 1, 1, 1);
      v_ents := lde._proj_stored(pr.id, p_period::smallint, k);
      v_total := (pr.metrics -> 'entities' -> p_period ->> k::text)::bigint;
      if k in (2, 3) then
        v_limit := least(v_limit, lde._proj_year_top());
        v_note := jsonb_build_object('year_note', format('Year rankings of tracks and albums keep the top %s by plays and by measured time.', lde._proj_year_top()));
      end if;
    else
      -- A month or a day: computed live from the active build (bounded by
      -- the time index), with the same rules as the stored rows.
      v_lo := to_date(p_period || case when length(p_period) = 7 then '-01' else '' end, 'YYYY-MM-DD');
      v_hi := case when length(p_period) = 7 then (v_lo + interval '1 month')::date else v_lo + 1 end;
      if to_char(v_lo, case when length(p_period) = 7 then 'YYYY-MM' else 'YYYY-MM-DD' end) <> p_period then
        raise exception 'lde_bad_period' using errcode = '22023';
      end if;
      select coalesce(array_agg(e), '{}') into v_ents
      from lde._proj_entities((select coalesce(array_agg(z), '{}') from lde._proj_rows(pr.owner_id, pr.build_id, pr.timezone, v_lo::timestamp, v_hi::timestamp) z)) e
      where e.kind = k;
    end if;
  exception when datetime_field_overflow or invalid_datetime_format or numeric_value_out_of_range then
    raise exception 'lde_bad_period' using errcode = '22023';
  end;
  return jsonb_build_object('kind', p_kind, 'period', p_period, 'order', p_order,
    'entities', coalesce(v_total, (select count(*) from unnest(v_ents) e where e.qualified + e.source_asserted > 0)),
    'items', lde._proj_rank(pr.id, v_ents, v_limit, p_order),
    'possible_double_count_months', case when p_period = 'all' then lde._proj_overlap_months(pr.id, null, null)
                                         else lde._proj_overlap_months(pr.id, v_lo, v_hi - 1) end,
    'meta', lde._proj_meta(pr) || v_note || case when p_order = 'ms' then jsonb_build_object('order_note',
      'Ordered by measured duration only: plays without a measured duration (all Last.fm scrobbles) add nothing to it.') else '{}'::jsonb end);
end $$;

-- When the owner listens: counted plays per local hour and ISO weekday.
create function public.lde_habits(p_year integer default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; v_lo date; v_hi date; res jsonb;
begin
  if p_year is not null and (p_year < 1990 or p_year > 2100) then raise exception 'lde_bad_period' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  v_lo := case when p_year is not null then make_date(p_year, 1, 1) end;
  v_hi := case when p_year is not null then make_date(p_year + 1, 1, 1) end;
  with d as (
    select x.* from lde.proj_day x where x.run_id = pr.id and (v_lo is null or (x.local_day >= v_lo and x.local_day < v_hi))
  ), hh as (
    select extract(isodow from d.local_day)::integer as dow, h.h - 1 as hr, sum(h.n) as n
    from d, unnest(d.hours) with ordinality as h(n, h) group by 1, 2
  ), days as (
    select d.local_day, sum(d.qualified + d.source_asserted) as p, sum(d.ms_measured) as ms from d group by d.local_day
  ), streak as (
    select count(*) as n from (select dd.local_day, dd.local_day - (row_number() over (order by dd.local_day))::integer as grp
                               from days dd where dd.p > 0) s group by s.grp
  )
  select jsonb_build_object(
    'year', p_year,
    'plays', (select coalesce(sum(p), 0) from days),
    'active_days', (select count(*) from days where p > 0),
    'span_days', (select max(local_day) - min(local_day) + 1 from days where p > 0),
    'plays_per_active_day', (select round(sum(p)::numeric / nullif(count(*) filter (where p > 0), 0), 2) from days),
    'longest_streak_days', (select coalesce(max(n), 0) from streak),
    'by_hour', (select jsonb_agg(coalesce((select sum(hh.n) from hh where hh.hr = g.h), 0) order by g.h) from generate_series(0, 23) as g(h)),
    'by_weekday', (select jsonb_agg(jsonb_build_object('iso_weekday', g.w,
                     'plays', coalesce((select sum(days.p) from days where extract(isodow from days.local_day) = g.w), 0),
                     'listening_ms_measured', coalesce((select sum(days.ms) from days where extract(isodow from days.local_day) = g.w), 0),
                     'active_days', (select count(*) from days where days.p > 0 and extract(isodow from days.local_day) = g.w)) order by g.w)
                   from generate_series(1, 7) as g(w)),
    'heatmap', (select jsonb_agg((select jsonb_agg(coalesce((select hh.n from hh where hh.dow = w.w and hh.hr = g.h), 0) order by g.h)
                                  from generate_series(0, 23) as g(h)) order by w.w) from generate_series(1, 7) as w(w)),
    'peak_hour', (select hh.hr from hh group by hh.hr order by sum(hh.n) desc, hh.hr limit 1),
    'peak_weekday', (select extract(isodow from days.local_day)::integer from days group by 1 order by sum(days.p) desc, 1 limit 1),
    'weekend_share', (select round(sum(p) filter (where extract(isodow from local_day) >= 6)::numeric / nullif(sum(p), 0), 4) from days),
    'listening_ms_measured', (select coalesce(sum(ms), 0) from days),
    'hours_basis', 'counted plays by local start hour (estimated start for Spotify)')
  into res;
  return res || jsonb_build_object('meta', lde._proj_meta(pr));
end $$;

-- New artists, tracks and albums by local year (or by month within a
-- year), and how much of a year's listening went to artists new that year.
create function public.lde_discovery(p_year integer default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; v_first date; res jsonb;
begin
  if p_year is not null and (p_year < 1990 or p_year > 2100) then raise exception 'lde_bad_period' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  select min(e.first_day) into v_first from lde.proj_entity e where e.run_id = pr.id and e.year = 0;
  if p_year is null then
    select jsonb_build_object('years', coalesce(jsonb_agg(jsonb_build_object(
             'year', y.yy, 'new_artists', y.na, 'new_tracks', y.nt, 'new_albums', y.nb,
             'plays', coalesce(p.plays, 0), 'plays_new_artists', coalesce(p.plays_new, 0),
             'share_new_artists', case when coalesce(p.plays, 0) > 0 then round(coalesce(p.plays_new, 0)::numeric / p.plays, 4) end,
             'first_year_of_data', y.yy = extract(year from v_first)::integer) order by y.yy), '[]'::jsonb))
      into res
    from (select extract(year from e.first_day)::integer as yy,
                 count(*) filter (where e.kind = 1) as na, count(*) filter (where e.kind = 2) as nt, count(*) filter (where e.kind = 3) as nb
          from lde.proj_entity e where e.run_id = pr.id and e.year = 0 and e.first_day is not null group by 1) y
    left join (select e.year::integer as yy, sum(e.qualified + e.source_asserted) as plays,
                      sum(e.qualified + e.source_asserted) filter (where extract(year from f.first_day) = e.year) as plays_new
               from lde.proj_entity e join lde.proj_entity f on f.run_id = e.run_id and f.year = 0 and f.kind = 1 and f.entity_id = e.entity_id
               where e.run_id = pr.id and e.year > 0 and e.kind = 1 group by e.year) p on p.yy = y.yy;
  else
    select jsonb_build_object('year', p_year,
      'first_year_of_data', p_year = extract(year from v_first)::integer,
      'months', (select coalesce(jsonb_agg(jsonb_build_object('month', m.mm, 'new_artists', m.na, 'new_tracks', m.nt, 'new_albums', m.nb) order by m.mm), '[]'::jsonb)
                 from (select to_char(e.first_day, 'YYYY-MM') as mm, count(*) filter (where e.kind = 1) as na,
                              count(*) filter (where e.kind = 2) as nt, count(*) filter (where e.kind = 3) as nb
                       from lde.proj_entity e where e.run_id = pr.id and e.year = 0
                         and e.first_day >= make_date(p_year, 1, 1) and e.first_day < make_date(p_year + 1, 1, 1) group by 1) m),
      'top_new_artists', lde._proj_rank(pr.id, (
          select coalesce(array_agg(row(e.kind, e.entity_id, e.qualified, e.source_asserted, e.indeterminate, e.not_qualified,
                   e.ms_measured, e.listens_ms_known, e.active_days, e.first_day, e.last_day, e.source_mask)::lde.entity_agg), '{}')
          from lde.proj_entity e join lde.proj_entity f on f.run_id = e.run_id and f.year = 0 and f.kind = 1 and f.entity_id = e.entity_id
          where e.run_id = pr.id and e.year = p_year and e.kind = 1
            and f.first_day >= make_date(p_year, 1, 1) and f.first_day < make_date(p_year + 1, 1, 1)), 10, 'plays'))
      into res;
  end if;
  return res || jsonb_build_object('discovery_basis', 'first counted play in the imported history (local day)',
                                   'history_starts', v_first, 'meta', lde._proj_meta(pr));
end $$;

-- What the numbers rest on: sources, declared and observed coverage,
-- qualification and duration coverage, overlapping sources. Never interpolated.
create function public.lde_coverage_report() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; res jsonb;
begin
  pr := lde._proj_ready(o);
  with ds as (
    select d.* from lde.proj_day d where d.run_id = pr.id
  ), src as (
    select ds.source_kind, min(ds.local_day) as first_day, max(ds.local_day) as last_day,
           sum(ds.qualified) as q, sum(ds.source_asserted) as sa, sum(ds.indeterminate) as ind, sum(ds.not_qualified) as nq,
           sum(ds.excluded_private) as xp, sum(ds.excluded_duplicate) as xd, sum(ds.ms_measured) as ms,
           sum(ds.listens_ms_known) as mk, sum(ds.listens_ms_unknown) as mu, sum(ds.start_estimated) as se, sum(ds.device_offset) as dof,
           count(distinct date_trunc('month', ds.local_day)) as months
    from ds group by ds.source_kind
  )
  select jsonb_build_object(
    'sources', (select coalesce(jsonb_object_agg(src.source_kind::text, jsonb_build_object(
        'first_day', src.first_day, 'last_day', src.last_day, 'months_with_listens', src.months,
        'gap_months', (select coalesce(jsonb_agg(to_char(g.m, 'YYYY-MM') order by g.m), '[]'::jsonb)
                       from generate_series(date_trunc('month', src.first_day), date_trunc('month', src.last_day), interval '1 month') as g(m)
                       where not exists (select 1 from ds where ds.source_kind = src.source_kind and date_trunc('month', ds.local_day) = g.m)),
        'plays', src.q + src.sa, 'qualified', src.q, 'source_asserted', src.sa, 'indeterminate', src.ind, 'not_qualified', src.nq,
        'excluded', jsonb_build_object('private_session', src.xp, 'duplicate_confirmed', src.xd),
        'listening_ms_measured', src.ms, 'listens_measured', src.mk, 'listens_unmeasured', src.mu,
        'share_measured', case when src.mk + src.mu > 0 then round(src.mk::numeric / (src.mk + src.mu), 4) end,
        'start_estimated', src.se, 'local_time_from_device_offset', src.dof,
        'observations', (select coalesce(jsonb_object_agg(c.content::text, c.n), '{}'::jsonb) from (
            select x.content, count(*) as n from lde.observations x
            where x.owner_id = o and x.source_kind = src.source_kind
              and x.batch_id = any((select b.batch_ids from lde.builds b where b.id = pr.build_id)::bigint[])
            group by x.content) c),
        'declared_coverage', (select coalesce(jsonb_agg(jsonb_build_object('batch_id', c.batch_id, 'from', lower(c.period), 'to', upper(c.period),
                                  'completeness', c.completeness, 'basis', c.basis) order by c.batch_id), '[]'::jsonb)
                              from lde.coverage c where c.owner_id = o and c.source_kind = src.source_kind))), '{}'::jsonb) from src),
    'months_with_multiple_sources', lde._proj_overlap_months(pr.id, null, null),
    'totals', pr.metrics -> 'totals',
    'unresolved_music_observations', (select b.metrics -> 'unresolved_music_observations' from lde.builds b where b.id = pr.build_id),
    'non_music_observations', (select b.metrics -> 'non_music_observations' from lde.builds b where b.id = pr.build_id),
    'notes', jsonb_build_array(
      'gap_months are months without any listen from that source between its first and last listen; they are reported, never filled in.',
      'observations are raw source records (all content kinds); plays and listens come from the active build.',
      'Companion plays cannot detect private sessions; their private_session is unknown.'))
  into res;
  return res || jsonb_build_object('meta', lde._proj_meta(pr));
end $$;

-- The Wrapped document of one local year (null: the years available).
create function public.lde_wrapped(p_year integer default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; v_doc jsonb;
begin
  pr := lde._proj_ready(o);
  if p_year is null then
    return jsonb_build_object('years', (select coalesce(jsonb_agg(w.year order by w.year), '[]'::jsonb) from lde.mart_wrapped w where w.run_id = pr.id),
                              'meta', lde._proj_meta(pr));
  end if;
  select w.doc into v_doc from lde.mart_wrapped w where w.run_id = pr.id and w.year = p_year;
  return jsonb_build_object('year', p_year, 'available', v_doc is not null, 'wrapped', v_doc, 'meta', lde._proj_meta(pr));
end $$;

-- PRIVATE concert-affinity projection: artist -> score in [0, 1]. Stays in
-- the database; it is never published (no workflow or public script calls it).
create function public.lde_affinity_projection(p_limit integer default 50) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); pr lde.proj_runs; lim integer := greatest(1, least(coalesce(p_limit, 50), 500));
begin
  pr := lde._proj_ready(o);
  return jsonb_build_object(
    'private', true,
    'basis', 'counted plays per local year, weighted by recency (two-year half-life from the latest year with plays), normalised to the top artist',
    'artists', (select count(*) from lde.proj_affinity x where x.run_id = pr.id),
    'items', (select coalesce(jsonb_agg(z.item order by z.rn), '[]'::jsonb) from (
        select row_number() over (order by x.score desc, x.plays desc, a.norm_key collate "C") as rn,
               jsonb_build_object('rank', row_number() over (order by x.score desc, x.plays desc, a.norm_key collate "C"),
                 'artist', a.display_name, 'key', a.norm_key, 'score', round(x.score::numeric, 4), 'plays', x.plays,
                 'plays_last_year', x.plays_last_year, 'years_active', x.years_active, 'last_day', x.last_day) as item
        from lde.proj_affinity x join lde.artists a on a.id = x.artist_id where x.run_id = pr.id
        order by 1 limit lim) z),
    'meta', lde._proj_meta(pr));
end $$;

-- ---------------------------------------------------------------------
-- Privileges: internal helpers unreachable; RPCs for `authenticated` only
-- ---------------------------------------------------------------------
do $$
declare
  f text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach f in array array[
    'lde._proj_tables()', 'lde._proj_partitions(bigint)', 'lde._drop_proj_partitions(bigint)', 'lde._drop_proj_run(bigint)',
    'lde._proj_bytes(bigint)', 'lde._proj_bytes_per_listen()', 'lde._proj_year_top()', 'lde._drop_build_partitions(bigint)',
    'lde._proj_rows(uuid,bigint,text,timestamp,timestamp)', 'lde._proj_entities(lde.proj_row[])', 'lde._sources(smallint)',
    'lde._proj_entity_hash(bigint,smallint,smallint)', 'lde._proj_rank(bigint,lde.entity_agg[],integer,text)',
    'lde._proj_stored(bigint,smallint,smallint)', 'lde._proj_overlap_months(bigint,date,date)', 'lde._proj_ready(uuid)',
    'lde._proj_meta(lde.proj_runs)', 'lde._proj_step_month(lde.proj_runs,date)', 'lde._proj_step_year(lde.proj_runs,integer)',
    'lde._proj_step_alltime(lde.proj_runs,smallint)', 'lde._proj_step_cleanup(lde.proj_runs)', 'lde._proj_step_wrapped(lde.proj_runs,integer)',
    'lde._proj_step_finalize(lde.proj_runs)'] loop
    execute format('revoke all on function %s from public', f);
    if roles is not null then execute format('revoke all on function %s from %s', f, roles); end if;
  end loop;
  foreach f in array array[
    'public.lde_projection_start(text)', 'public.lde_projection_step(bigint)', 'public.lde_projection_status()',
    'public.lde_stats(text,date,date)', 'public.lde_top(text,text,integer,text)', 'public.lde_habits(integer)',
    'public.lde_discovery(integer)', 'public.lde_coverage_report()', 'public.lde_wrapped(integer)',
    'public.lde_affinity_projection(integer)'] loop
    execute format('revoke all on function %s from public', f);
    if roles is not null then execute format('revoke all on function %s from %s', f, roles); end if;
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

commit;
