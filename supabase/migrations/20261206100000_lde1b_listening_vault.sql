-- =====================================================================
-- LDE.1b — Listening Vault (private Listening Data Engine foundation)
--
-- PREPARED, NOT APPLIED. The owner applies it to production only after the
-- LDE.1a migrations and the gate in docs/lde/ROADMAP.md.
--
-- Layers (docs/lde/ARCHITECTURE.md):
--   observations  immutable source facts + provenance (import batches/chunks)
--   identity      artists / recordings / source_tracks (exact strings, interned)
--   builds        versioned, deterministic reconciliation -> listens + evidence
--                 + review items; owner decisions survive rebuilds
--   projections   agg_daily_artist (per build)
--
-- Security model:
--   * schema `lde` is never exposed through PostgREST; no USAGE, no table or
--     function privileges for anon / authenticated / service_role;
--   * RLS enabled on every table, owner policies for a future direct-read path;
--   * the only door is public.lde_* SECURITY DEFINER functions with
--     search_path = pg_catalog, pg_temp, granted to `authenticated` ONLY,
--     scoped by auth.uid() (no function accepts an owner id);
--   * no lde function creates or reads a temporary object. A caller can
--     create objects in its own pg_temp; with an empty search_path pg_temp is
--     searched FIRST for relation and type names, and a caller-created temp
--     table with a trigger would run that trigger as the definer. Every lde
--     function therefore lists pg_temp explicitly LAST, schema-qualifies its
--     relations, and keeps per-call working sets in plpgsql variables
--     (arrays of lde.chunk_row / lde.step_row) instead of temp tables
--     (regression: scripts/lde/db/hardening.test.mjs);
--   * errors carry short codes (lde_*) and counts, never listening data;
--   * every call is a bounded unit of work (<= 1,000 rows per chunk, one month
--     per build step, <= 50,000 rows per delete step) so it fits PostgREST's
--     statement timeout for `authenticated` (8 s by default).
--
-- Matcher m0 / qualifier q1 (this migration):
--   * one observation -> one listen; NO cross-source merging (LDE.3c);
--   * same-source near-duplicates are FLAGGED + review item, never suppressed
--     unless the owner confirms (decision `duplicate_confirm`);
--   * Spotify start times are estimates (ts is the END of the stream):
--     ts_start = ts - ms_played, flagged `start_estimated`. ms_played is
--     audio played, not wall time: pauses, seeks and buffering make the true
--     start EARLIER by an unknown amount, so start_uncert_s is NULL
--     (unknown), never a number, until LDE.3 calibrates it on real data.
--
-- The relay (private.transport_devices / current_playback, publish_playback,
-- read_playback) and the ambient remote are not touched.
-- =====================================================================

begin;

create schema if not exists lde;
revoke all on schema lde from public;
do $$ begin
  execute 'revoke all on schema lde from ' || (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
end $$;

-- ---------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------
create type lde.source_kind  as enum ('spotify_extended', 'lastfm_export', 'companion', 'manual');
create type lde.batch_status as enum ('staging', 'committed', 'rolling_back', 'rolled_back');
create type lde.ts_basis     as enum ('start', 'end');
create type lde.content_kind as enum ('music', 'podcast', 'audiobook', 'video', 'unknown');
create type lde.qualification as enum ('qualified', 'not_qualified', 'indeterminate', 'source_asserted');
create type lde.build_status as enum ('building', 'active', 'retired', 'failed');

-- Per-call working sets (plpgsql array variables, never temp tables).
create type lde.chunk_row as (
  ord int, rk bytea, ts timestamptz, basis lde.ts_basis, ms int, content lde.content_kind,
  artist text, track text, album text, uri text, duration_ms int,
  reason_start smallint, reason_end smallint, skipped boolean, shuffle boolean, offline boolean,
  offline_ts_raw bigint, private_session boolean, platform smallint, country char(2),
  st_hash bytea, artist_norm text, track_norm text);
create type lde.step_row as (
  obs_id bigint, src lde.source_kind, rk bytea, recording_id bigint, artist_id bigint,
  ts_start timestamptz, ts_end timestamptz, uncert int, ms int, q lde.qualification,
  src_bit smallint, flags smallint, role smallint, prev_id bigint, delta_ms int);

-- ---------------------------------------------------------------------
-- Owner state
-- ---------------------------------------------------------------------
create table lde.owner_state (
  owner_id        uuid primary key references auth.users(id) on delete cascade,
  active_build_id bigint,
  needs_rebuild   boolean not null default false,
  -- owner-declared settings only (whitelisted in lde_set_setting)
  settings        jsonb   not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Imports
-- ---------------------------------------------------------------------
create table lde.import_batches (
  id              bigint generated always as identity primary key,
  owner_id        uuid not null references auth.users(id) on delete cascade,
  source_kind     lde.source_kind not null,
  parser_version  text not null check (length(parser_version) between 1 and 40),
  manifest_sha256 bytea not null check (length(manifest_sha256) = 32),
  -- file names / sizes / per-file hashes and option flags; no listening data
  manifest        jsonb not null,
  options         jsonb not null default '{}'::jsonb,
  rows_expected   integer not null check (rows_expected >= 0),
  chunks_expected integer not null check (chunks_expected >= 0),
  rows_received   integer not null default 0,
  rows_inserted   integer not null default 0,
  rows_existing   integer not null default 0,
  status          lde.batch_status not null default 'staging',
  covered_from    timestamptz,
  covered_to      timestamptz,
  created_at      timestamptz not null default now(),
  committed_at    timestamptz,
  rolled_back_at  timestamptz
);
-- Idempotent begin: the same files map to the same live batch.
create unique index import_batches_manifest_live on lde.import_batches (owner_id, source_kind, manifest_sha256)
  where status <> 'rolled_back';
-- At most one batch per source may be in flight at a time.
create unique index import_batches_one_staging on lde.import_batches (owner_id, source_kind)
  where status in ('staging', 'rolling_back');

create table lde.import_chunks (
  batch_id     bigint  not null references lde.import_batches(id) on delete cascade,
  chunk_no     integer not null check (chunk_no >= 0),
  rows         integer not null check (rows between 1 and 1000),
  chunk_sha256 bytea   not null check (length(chunk_sha256) = 32),
  inserted     integer not null,
  existing     integer not null,
  received_at  timestamptz not null default now(),
  primary key (batch_id, chunk_no)
);

-- ---------------------------------------------------------------------
-- Identity (per owner; no shared catalogue)
-- ---------------------------------------------------------------------
create table lde.artists (
  id           bigint generated always as identity primary key,
  owner_id     uuid not null references auth.users(id) on delete cascade,
  display_name text not null,
  norm_key     text not null,
  unique (owner_id, norm_key)
);

create table lde.recordings (
  id        bigint generated always as identity primary key,
  owner_id  uuid   not null references auth.users(id) on delete cascade,
  artist_id bigint not null references lde.artists(id) on delete cascade,
  title     text   not null,
  norm_key  text   not null,  -- strict: keeps version text (remaster != original)
  work_key  text   not null,  -- loose: version text removed; grouping only, never merging
  unique (owner_id, artist_id, norm_key)
);

-- Exact strings as the source wrote them, interned.
create table lde.source_tracks (
  id           bigint generated always as identity primary key,
  owner_id     uuid   not null references auth.users(id) on delete cascade,
  source_kind  lde.source_kind not null,
  key_hash     bytea  not null check (length(key_hash) = 16),
  artist_raw   text,
  track_raw    text,
  album_raw    text,
  provider_uri text,
  duration_ms  integer check (duration_ms is null or duration_ms > 0), -- only if the source STATED it
  recording_id bigint references lde.recordings(id) on delete set null,
  unique (owner_id, source_kind, key_hash)
);

-- ---------------------------------------------------------------------
-- Observations: one row per accepted source record. Immutable.
-- ---------------------------------------------------------------------
create table lde.observations (
  id              bigint generated always as identity primary key,
  owner_id        uuid   not null references auth.users(id) on delete cascade,
  batch_id        bigint not null references lde.import_batches(id),
  source_kind     lde.source_kind not null,
  record_key      bytea  not null check (length(record_key) = 16),
  source_track_id bigint not null references lde.source_tracks(id),
  content         lde.content_kind not null,
  ts_raw          timestamptz not null,        -- exactly as the source gave it
  ts_basis        lde.ts_basis not null,       -- what ts_raw means
  start_est       timestamptz,                 -- derived; null when not derivable
  start_uncert_s  integer,                     -- bound in seconds; null = unknown (no source is calibrated yet)
  t_sort          timestamptz generated always as (coalesce(start_est, ts_raw)) stored,
  ms_played       integer check (ms_played is null or ms_played >= 0),
  reason_start    smallint,
  reason_end      smallint,
  skipped         boolean,
  shuffle         boolean,
  offline         boolean,
  offline_ts_raw  bigint,                      -- preserved verbatim; meaning unverified
  private_session boolean,
  platform_class  smallint,
  country         char(2),
  unique (owner_id, source_kind, record_key)
);
create index observations_owner_batch on lde.observations (owner_id, batch_id);
create index observations_owner_time  on lde.observations (owner_id, t_sort);

-- ---------------------------------------------------------------------
-- Builds, listens, evidence, review items, decisions, coverage
-- ---------------------------------------------------------------------
create table lde.builds (
  id                bigint generated always as identity primary key,
  owner_id          uuid not null references auth.users(id) on delete cascade,
  matcher_version   text not null,
  qualifier_version text not null,
  input_fingerprint bytea not null,
  batch_ids         bigint[] not null,
  windows           date[]   not null,      -- UTC month starts to process
  windows_done      integer  not null default 0,
  status            lde.build_status not null default 'building',
  metrics           jsonb not null default '{}'::jsonb,   -- counts and hashes only
  started_at        timestamptz not null default now(),
  completed_at      timestamptz
);
create index builds_owner on lde.builds (owner_id, status);

-- listens, listen_evidence and agg_daily_artist are partitioned BY BUILD:
-- each build gets its own partitions (lde._build_partitions), and freeing a
-- retired build is a DROP of those partitions -- O(1), and the disk space is
-- returned immediately instead of waiting for autovacuum to make deleted
-- rows reusable (measured: docs/lde/STORAGE_BENCHMARK.md).
create table lde.listens (
  build_id       bigint not null references lde.builds(id) on delete cascade,
  id             bigint not null,           -- = primary observation id (m0)
  recording_id   bigint not null,
  ts_start       timestamptz,
  ts_end         timestamptz,
  start_uncert_s integer,
  ms_played      integer,
  qualification  lde.qualification not null,
  source_mask    smallint not null,
  flags          smallint not null default 0,
  primary key (build_id, id)
) partition by list (build_id);

-- Links between observations and listens that are NOT the identity link.
-- In m0 every listen's primary evidence is its own observation
-- (listens.id = observation id), so that link is implied and not stored;
-- rows exist only for duplicate suspects (role 3) and, from LDE.3c, for
-- corroborating cross-source observations (role 2). Measured saving: about
-- 31 MB per build at the expected volume (docs/lde/STORAGE_BENCHMARK.md).
create table lde.listen_evidence (
  build_id       bigint not null references lde.builds(id) on delete cascade,
  observation_id bigint not null,
  listen_id      bigint not null,
  role           smallint not null,   -- 1 primary, 2 corroborating (LDE.3c), 3 duplicate_suspect
  match_rule     smallint not null,   -- 0 = m0 identity
  delta_ms       integer,
  primary key (build_id, observation_id)   -- an observation supports at most one listen
) partition by list (build_id);

create table lde.review_items (
  id              bigint generated always as identity primary key,
  owner_id        uuid   not null references auth.users(id) on delete cascade,
  build_id        bigint not null references lde.builds(id) on delete cascade,
  kind            text   not null check (kind in ('duplicate_suspect')),
  observation_ids bigint[] not null,
  delta_ms        integer
);
create index review_items_build on lde.review_items (build_id);

create table lde.decisions (
  id         bigint generated always as identity primary key,
  owner_id   uuid not null references auth.users(id) on delete cascade,
  kind       text not null check (kind in ('exclude_observation', 'duplicate_confirm', 'duplicate_dismiss')),
  payload    jsonb not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index decisions_owner on lde.decisions (owner_id) where revoked_at is null;

create table lde.coverage (
  owner_id     uuid not null references auth.users(id) on delete cascade,
  source_kind  lde.source_kind not null,
  batch_id     bigint not null references lde.import_batches(id) on delete cascade,
  period       tstzrange not null,
  completeness text not null check (completeness in ('complete', 'partial', 'unknown')),
  basis        text not null check (basis in ('declared_by_owner', 'observed_range')),
  primary key (owner_id, batch_id)
);

-- ---------------------------------------------------------------------
-- Projections
-- ---------------------------------------------------------------------
create table lde.agg_daily_artist (
  build_id            bigint not null references lde.builds(id) on delete cascade,
  day_utc             date   not null,
  artist_id           bigint not null,
  plays_counted       integer not null,  -- qualified + source_asserted, not excluded
  plays_indeterminate integer not null,
  plays_not_qualified integer not null,
  plays_excluded      integer not null,  -- private sessions (setting) / confirmed duplicates / excluded
  ms_played           bigint,
  primary key (build_id, day_utc, artist_id)
) partition by list (build_id);

-- ---------------------------------------------------------------------
-- Audit: actions and counts only
-- ---------------------------------------------------------------------
create table lde.audit (
  id        bigint generated always as identity primary key,
  owner_id  uuid not null references auth.users(id) on delete cascade,
  at        timestamptz not null default now(),
  action    text not null,
  object_id bigint,
  counts    jsonb
);
create index audit_owner on lde.audit (owner_id, id);

-- ---------------------------------------------------------------------
-- RLS on every table + owner policies (no grants exist; defence in depth)
-- ---------------------------------------------------------------------
do $$
declare t record; pred text;
begin
  for t in select c.relname, exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'owner_id' and not a.attisdropped) as has_owner,
                  exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'build_id' and not a.attisdropped) as has_build
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'lde' and c.relkind in ('r', 'p') loop
    execute format('alter table lde.%I enable row level security', t.relname);
    pred := case
      when t.has_owner then '(select auth.uid()) = owner_id'
      when t.has_build then 'exists (select 1 from lde.builds b where b.id = build_id and b.owner_id = (select auth.uid()))'
      else 'exists (select 1 from lde.import_batches ib where ib.id = batch_id and ib.owner_id = (select auth.uid()))'
    end;
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (%s) with check (%s)',
                   t.relname || '_owner', t.relname, pred, pred);
  end loop;
end $$;

do $$
declare roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  execute 'revoke all on all tables in schema lde from public, ' || roles;
  execute 'revoke all on all sequences in schema lde from public, ' || roles;
end $$;

-- =====================================================================
-- Internal helpers (schema lde: unreachable for API roles)
-- =====================================================================

create function lde.norm_text(s text) returns text
language sql immutable parallel safe set search_path = pg_catalog, pg_temp as $$
  select nullif(btrim(regexp_replace(
           translate(lower(regexp_replace(normalize(coalesce(s, ''), nfkd), '[̀-ͯ]', '', 'g')),
                     '‘’‚‛“”„‟–—―‐‑−', repeat(chr(39), 4) || repeat('"', 4) || repeat('-', 6)),
           '\s+', ' ', 'g')), '')
$$;

create function lde.work_key(title_norm text) returns text
language sql immutable parallel safe set search_path = pg_catalog, pg_temp as $$
  select coalesce(nullif(btrim(regexp_replace(regexp_replace(regexp_replace(coalesce(title_norm, ''),
    '\s*[\(\[][^\)\]]*(remaster|live|version|edit|mix|mono|stereo|demo|deluxe|acoustic|instrumental|feat\.?|ft\.)[^\)\]]*[\)\]]', '', 'g'),
    '\s+-\s+[^-]*(remaster|live|version|edit|mix|mono|stereo|demo|acoustic|instrumental)[^-]*$', '', 'g'),
    '\s+(feat\.?|ft\.)\s.*$', '', 'g')), ''), title_norm)
$$;

-- Owner of the current request. Never accepted as an argument.
create function lde._owner() returns uuid
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare o uuid := auth.uid();
begin
  if o is null then raise exception 'lde_not_authenticated' using errcode = '42501'; end if;
  return o;
end $$;

create function lde._ensure_owner(o uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  insert into lde.owner_state (owner_id) values (o) on conflict (owner_id) do nothing;
$$;

create function lde._lock(o uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('lde:' || o::text, 0));
$$;

create function lde._audit(o uuid, action text, object_id bigint, counts jsonb) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  insert into lde.audit (owner_id, action, object_id, counts) values (o, action, object_id, counts);
$$;

create function lde._capacity() returns jsonb
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  bytes bigint := pg_catalog.pg_database_size(pg_catalog.current_database());
  warn_mb numeric := coalesce(nullif(pg_catalog.current_setting('lde.capacity_warn_mb', true), '')::numeric, 300);
  stop_mb numeric := coalesce(nullif(pg_catalog.current_setting('lde.capacity_stop_mb', true), '')::numeric, 350);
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

create function lde._require_capacity() returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if lde._capacity() ->> 'status' in ('stop', 'critical') then
    raise exception 'lde_capacity_stop' using errcode = '53400';
  end if;
end $$;

create function lde._source(s text) returns lde.source_kind
language plpgsql immutable set search_path = pg_catalog, pg_temp as $$
begin
  if s is null or s not in ('spotify_extended', 'lastfm_export') then
    raise exception 'lde_unsupported_source' using errcode = '22023';
  end if;
  return s::lde.source_kind;
end $$;

create function lde._batch(o uuid, b bigint) returns lde.import_batches
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare r lde.import_batches;
begin
  select * into r from lde.import_batches where id = b and owner_id = o for update;
  if not found then raise exception 'lde_batch_not_found' using errcode = '22023'; end if;
  return r;
end $$;

-- Per-build partitions of the derived tables, with RLS + the owner policy
-- and no privileges for API roles (the same posture as the parents).
create function lde._build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text; part text; roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
  pred text := 'exists (select 1 from lde.builds b where b.id = build_id and b.owner_id = (select auth.uid()))';
begin
  foreach t in array array['listens', 'listen_evidence', 'agg_daily_artist'] loop
    part := t || '_b' || bid;
    execute format('create table lde.%I partition of lde.%I for values in (%s)', part, t, bid);
    execute format('alter table lde.%I enable row level security', part);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (%s) with check (%s)', part || '_owner', part, pred, pred);
    execute format('revoke all on table lde.%I from public', part);
    if roles is not null then execute format('revoke all on table lde.%I from %s', part, roles); end if;
  end loop;
end $$;

create function lde._drop_build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text;
begin
  foreach t in array array['listen_evidence', 'agg_daily_artist', 'listens'] loop
    execute format('drop table if exists lde.%I', t || '_b' || bid);
  end loop;
end $$;

-- On-disk size of one build: heap + indexes + TOAST of every leaf partition
-- of its three derived tables. (pg_total_relation_size on a partitioned
-- PARENT is 0, so sizes must always be summed over the leaves.)
create function lde._build_bytes(bid bigint) returns bigint
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(pg_catalog.pg_total_relation_size(p.relid)), 0)::bigint
  from unnest(array['listens', 'listen_evidence', 'agg_daily_artist']) as t(name),
       lateral pg_catalog.pg_partition_tree(pg_catalog.to_regclass('lde.' || t.name || '_b' || bid)) p
  where p.isleaf
$$;

-- Bytes per listen used to project a build when there is no active build to
-- measure: the synthetic benchmark measured ~165 (docs/lde/STORAGE_BENCHMARK.md);
-- rounded up so the first projection errs high.
create function lde._default_bytes_per_listen() returns integer
language sql immutable set search_path = pg_catalog, pg_temp as $$ select 200 $$;

-- What a build would be computed from right now.
create function lde._fingerprint(o uuid, matcher text, qualifier text) returns bytea
language sql stable set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.sha256(convert_to(jsonb_build_object(
    'm', matcher, 'q', qualifier,
    'batches', (select coalesce(jsonb_agg(id order by id), '[]') from lde.import_batches where owner_id = o and status = 'committed'),
    'decisions', (select coalesce(jsonb_agg(id order by id), '[]') from lde.decisions where owner_id = o and revoked_at is null),
    'settings', (select settings from lde.owner_state where owner_id = o))::text, 'UTF8'))
$$;

-- Bounded deletion of one owner's observations (and what references them).
create function lde._purge_observations(o uuid, p_batch bigint, p_source lde.source_kind, p_max int) returns integer
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare n integer;
begin
  with doomed as (
    select id from lde.observations
    where owner_id = o and (p_batch is null or batch_id = p_batch) and (p_source is null or source_kind = p_source)
    limit greatest(1, least(coalesce(p_max, 20000), 50000))
  )
  delete from lde.observations x using doomed where x.id = doomed.id;
  get diagnostics n = row_count;
  return n;
end $$;

create function lde._gc_identity(o uuid) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare st int; rec int; art int;
begin
  delete from lde.source_tracks s where s.owner_id = o
    and not exists (select 1 from lde.observations x where x.source_track_id = s.id);
  get diagnostics st = row_count;
  delete from lde.recordings r where r.owner_id = o
    and not exists (select 1 from lde.source_tracks s where s.recording_id = r.id)
    and not exists (select 1 from lde.listens l join lde.builds b on b.id = l.build_id where b.owner_id = o and l.recording_id = r.id);
  get diagnostics rec = row_count;
  delete from lde.artists a where a.owner_id = o
    and not exists (select 1 from lde.recordings r where r.artist_id = a.id);
  get diagnostics art = row_count;
  return jsonb_build_object('source_tracks', st, 'recordings', rec, 'artists', art);
end $$;

-- =====================================================================
-- Public RPCs (authenticated only)
-- =====================================================================

create function public.lde_capacity_status() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); active bigint;
begin
  select active_build_id into active from lde.owner_state where owner_id = o;
  -- Build sizes are summed over leaf partitions (heap + indexes + TOAST).
  return lde._capacity() || jsonb_build_object(
    'active_build_mb', case when active is not null then round(lde._build_bytes(active) / 1048576.0, 3) end,
    'builds_mb', (select round(coalesce(sum(lde._build_bytes(b.id)), 0) / 1048576.0, 3) from lde.builds b where b.owner_id = o));
end $$;

-- Begin (or resume) an import. Idempotent on (source, manifest hash).
create function public.lde_import_begin(
  p_source text, p_parser_version text, p_manifest jsonb, p_manifest_sha256 text,
  p_rows_expected integer, p_chunks_expected integer, p_options jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  src lde.source_kind := lde._source(p_source);
  h bytea;
  r lde.import_batches;
begin
  if p_manifest_sha256 is null or p_manifest_sha256 !~ '^[0-9a-f]{64}$' then raise exception 'lde_bad_manifest_hash' using errcode = '22023'; end if;
  if p_parser_version is null or length(p_parser_version) not between 1 and 40 then raise exception 'lde_bad_parser_version' using errcode = '22023'; end if;
  if p_manifest is null or jsonb_typeof(p_manifest) <> 'object' or length(p_manifest::text) > 20000 then raise exception 'lde_bad_manifest' using errcode = '22023'; end if;
  if p_rows_expected is null or p_rows_expected < 0 or p_chunks_expected is null or p_chunks_expected < 0
     or p_chunks_expected < ceil(p_rows_expected / 1000.0) or p_chunks_expected > p_rows_expected then
    raise exception 'lde_bad_counts' using errcode = '22023';
  end if;
  -- Options: a closed set of boolean switches. Anything else is refused, so
  -- a client cannot smuggle data into the batch row.
  if p_options is null or jsonb_typeof(p_options) <> 'object'
     or (p_options - array['include_private', 'keep_country', 'declared_complete']) <> '{}'::jsonb
     or exists (select 1 from jsonb_each(p_options) e where jsonb_typeof(e.value) <> 'boolean') then
    raise exception 'lde_bad_options' using errcode = '22023';
  end if;
  -- Manifest: file names, hashes and counts only (no record contents).
  if (p_manifest - array['parser', 'options', 'chunkSize', 'files']) <> '{}'::jsonb
     or (p_manifest ? 'parser' and (jsonb_typeof(p_manifest -> 'parser') <> 'string' or length(p_manifest ->> 'parser') > 40))
     or (p_manifest ? 'chunkSize' and (jsonb_typeof(p_manifest -> 'chunkSize') <> 'number' or (p_manifest ->> 'chunkSize') !~ '^[1-9]\d{0,3}$'))
     or (p_manifest ? 'options' and (jsonb_typeof(p_manifest -> 'options') <> 'object'
         or ((p_manifest -> 'options') - array['includePrivate', 'keepCountry']) <> '{}'::jsonb
         or exists (select 1 from jsonb_each(p_manifest -> 'options') e where jsonb_typeof(e.value) <> 'boolean')))
     or (p_manifest ? 'files' and (jsonb_typeof(p_manifest -> 'files') <> 'array' or jsonb_array_length(p_manifest -> 'files') > 500
         or exists (select 1 from jsonb_array_elements(p_manifest -> 'files') f(v) where not (
                jsonb_typeof(f.v) = 'object'
            and (f.v - array['name', 'sha256', 'records', 'bytes']) = '{}'::jsonb
            and jsonb_typeof(f.v -> 'name') = 'string' and length(f.v ->> 'name') between 1 and 255 and (f.v ->> 'name') !~ '[[:cntrl:]/\\]'
            and (f.v -> 'sha256' is null or (jsonb_typeof(f.v -> 'sha256') = 'string' and (f.v ->> 'sha256') ~ '^[0-9a-f]{64}$'))
            and (f.v -> 'records' is null or (jsonb_typeof(f.v -> 'records') = 'number' and (f.v ->> 'records') ~ '^\d{1,9}$'))
            and (f.v -> 'bytes' is null or (jsonb_typeof(f.v -> 'bytes') = 'number' and (f.v ->> 'bytes') ~ '^\d{1,12}$'))))))
  then
    raise exception 'lde_bad_manifest' using errcode = '22023';
  end if;
  -- The manifest's declared choices must match the options the server enforces.
  if coalesce((p_manifest -> 'options' ->> 'includePrivate')::boolean, false) <> coalesce((p_options ->> 'include_private')::boolean, false)
     or coalesce((p_manifest -> 'options' ->> 'keepCountry')::boolean, false) <> coalesce((p_options ->> 'keep_country')::boolean, false) then
    raise exception 'lde_options_mismatch' using errcode = '22023';
  end if;
  h := decode(p_manifest_sha256, 'hex');
  perform lde._lock(o);
  perform lde._ensure_owner(o);

  select * into r from lde.import_batches
   where owner_id = o and source_kind = src and manifest_sha256 = h and status <> 'rolled_back';
  if found then
    if r.rows_expected <> p_rows_expected or r.chunks_expected <> p_chunks_expected or r.parser_version <> p_parser_version then
      raise exception 'lde_manifest_conflict' using errcode = '55000';
    end if;
    return jsonb_build_object('batch_id', r.id, 'status', r.status, 'resumed', true);
  end if;
  if exists (select 1 from lde.import_batches where owner_id = o and source_kind = src and status in ('staging', 'rolling_back')) then
    raise exception 'lde_batch_in_progress' using errcode = '55000';
  end if;
  perform lde._require_capacity();
  insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, options, rows_expected, chunks_expected)
  values (o, src, p_parser_version, h, p_manifest, p_options, p_rows_expected, p_chunks_expected)
  returning * into r;
  perform lde._audit(o, 'import_begin', r.id, jsonb_build_object('rows_expected', p_rows_expected, 'chunks_expected', p_chunks_expected));
  return jsonb_build_object('batch_id', r.id, 'status', r.status, 'resumed', false);
end $$;

-- Upload one chunk (<= 1,000 rows). Replaying an identical chunk is a no-op.
-- p_chunk_sha256 = sha256 of the concatenated row keys (hex) in order.
create function public.lde_import_put_chunk(p_batch bigint, p_chunk_no integer, p_chunk_sha256 text, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.import_batches;
  c lde.import_chunks;
  n integer;
  bad integer;
  ins integer;
  h bytea;
  rws lde.chunk_row[];   -- the parsed chunk; never a temp table (see header)
  allowed constant text[] := array['key', 'ts', 'ts_basis', 'content', 'ms_played', 'artist', 'track', 'album', 'uri',
    'duration_ms', 'reason_start', 'reason_end', 'skipped', 'shuffle', 'offline', 'offline_ts_raw',
    'private_session', 'platform', 'country'];
begin
  perform lde._lock(o);
  b := lde._batch(o, p_batch);
  if b.status <> 'staging' then raise exception 'lde_batch_not_staging' using errcode = '55000'; end if;
  if p_chunk_no is null or p_chunk_no < 0 or p_chunk_no >= b.chunks_expected then raise exception 'lde_bad_chunk_no' using errcode = '22023'; end if;
  if p_chunk_sha256 is null or p_chunk_sha256 !~ '^[0-9a-f]{64}$' then raise exception 'lde_bad_chunk_hash' using errcode = '22023'; end if;
  h := decode(p_chunk_sha256, 'hex');

  select * into c from lde.import_chunks where batch_id = b.id and chunk_no = p_chunk_no;
  if found then
    if c.chunk_sha256 <> h then raise exception 'lde_chunk_conflict' using errcode = '55000'; end if;
    return jsonb_build_object('chunk_no', p_chunk_no, 'duplicate', true, 'inserted', 0, 'existing', 0);
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'lde_bad_rows' using errcode = '22023'; end if;
  n := jsonb_array_length(p_rows);
  if n < 1 or n > 1000 then raise exception 'lde_bad_chunk_size' using errcode = '22023'; end if;
  if b.rows_received + n > b.rows_expected then raise exception 'lde_too_many_rows' using errcode = '22023'; end if;
  perform lde._require_capacity();

  -- Data minimisation is enforced HERE, not only by the parser: a row may
  -- carry only the fields above (no ip address, user agent, username,
  -- account country, raw platform string, ...). The count is reported,
  -- never the field names or values.
  select count(*) into bad from jsonb_array_elements(p_rows) as x(r)
   where jsonb_typeof(r) = 'object' and (r - allowed) <> '{}'::jsonb;
  if bad > 0 then raise exception 'lde_unexpected_fields' using errcode = '22023', detail = format('rows=%s', bad); end if;

  -- Validate every row as text before any cast, so bad input never produces
  -- an error message that echoes a value.
  with e as (select r, ord from jsonb_array_elements(p_rows) with ordinality as x(r, ord))
  select count(*) into bad from e where not (
        jsonb_typeof(r) = 'object'
    and coalesce(r ->> 'key', '') ~ '^[0-9a-f]{32}$'
    and coalesce(r ->> 'ts', '') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$'
    and coalesce(r ->> 'ts_basis', '') in ('start', 'end')
    and coalesce(r ->> 'content', '') in ('music', 'podcast', 'audiobook', 'video', 'unknown')
    and (r -> 'ms_played' is null or jsonb_typeof(r -> 'ms_played') = 'null' or (jsonb_typeof(r -> 'ms_played') = 'number' and (r ->> 'ms_played') ~ '^\d{1,9}$'))
    and (r -> 'duration_ms' is null or jsonb_typeof(r -> 'duration_ms') = 'null' or (jsonb_typeof(r -> 'duration_ms') = 'number' and (r ->> 'duration_ms') ~ '^[1-9]\d{0,8}$'))
    and (r -> 'offline_ts_raw' is null or jsonb_typeof(r -> 'offline_ts_raw') = 'null' or (jsonb_typeof(r -> 'offline_ts_raw') = 'number' and (r ->> 'offline_ts_raw') ~ '^\d{1,18}$'))
    and (r -> 'reason_start' is null or jsonb_typeof(r -> 'reason_start') = 'null' or (r ->> 'reason_start') ~ '^\d{1,4}$')
    and (r -> 'reason_end' is null or jsonb_typeof(r -> 'reason_end') = 'null' or (r ->> 'reason_end') ~ '^\d{1,4}$')
    and (r -> 'platform' is null or jsonb_typeof(r -> 'platform') = 'null' or (r ->> 'platform') ~ '^\d{1,4}$')
    and (r -> 'skipped' is null or jsonb_typeof(r -> 'skipped') in ('null', 'boolean'))
    and (r -> 'shuffle' is null or jsonb_typeof(r -> 'shuffle') in ('null', 'boolean'))
    and (r -> 'offline' is null or jsonb_typeof(r -> 'offline') in ('null', 'boolean'))
    and (r -> 'private_session' is null or jsonb_typeof(r -> 'private_session') in ('null', 'boolean'))
    and (r -> 'country' is null or jsonb_typeof(r -> 'country') = 'null' or (r ->> 'country') ~ '^[A-Z]{2}$')
    and (r -> 'artist' is null or jsonb_typeof(r -> 'artist') in ('null', 'string')) and length(coalesce(r ->> 'artist', '')) <= 1000
    and (r -> 'track' is null or jsonb_typeof(r -> 'track') in ('null', 'string')) and length(coalesce(r ->> 'track', '')) <= 1000
    and (r -> 'album' is null or jsonb_typeof(r -> 'album') in ('null', 'string')) and length(coalesce(r ->> 'album', '')) <= 1000
    and (r -> 'uri' is null or jsonb_typeof(r -> 'uri') in ('null', 'string')) and length(coalesce(r ->> 'uri', '')) <= 200
  );
  if bad > 0 then raise exception 'lde_invalid_rows' using errcode = '22023', detail = format('invalid_rows=%s', bad); end if;

  -- The owner's import preference is enforced server-side as well: a batch
  -- begun without include_private refuses private-session rows outright
  -- (a modified or buggy client cannot slip them in).
  if not coalesce((b.options ->> 'include_private')::boolean, false)
     and exists (select 1 from jsonb_array_elements(p_rows) as x(r) where r -> 'private_session' = 'true'::jsonb) then
    raise exception 'lde_private_session_not_allowed' using errcode = '22023';
  end if;

  begin
    select coalesce(array_agg(row(
             z.ord, z.rk, z.ts, z.basis, z.ms, z.content, z.artist, z.track, z.album, z.uri, z.duration_ms,
             z.reason_start, z.reason_end, z.skipped, z.shuffle, z.offline, z.offline_ts_raw, z.private_session, z.platform,
             -- country is kept only when the owner opted in for this batch
             case when coalesce((b.options ->> 'keep_country')::boolean, false) then z.country end,
             substring(pg_catalog.sha256(convert_to(concat_ws(chr(31), b.source_kind::text,
                coalesce(z.artist, chr(30)), coalesce(z.track, chr(30)), coalesce(z.album, chr(30)), coalesce(z.uri, chr(30)),
                coalesce(z.duration_ms::text, chr(30))), 'UTF8')) from 1 for 16),
             case when z.content = 'music' and z.track is not null then lde.norm_text(z.artist) end,
             case when z.content = 'music' and z.artist is not null then lde.norm_text(z.track) end
           )::lde.chunk_row order by z.ord), '{}')
      into rws
    from (
      select ord::int as ord, decode(r ->> 'key', 'hex') as rk, (r ->> 'ts')::timestamptz as ts, (r ->> 'ts_basis')::lde.ts_basis as basis,
             (r ->> 'ms_played')::int as ms, (r ->> 'content')::lde.content_kind as content,
             nullif(r ->> 'artist', '') as artist, nullif(r ->> 'track', '') as track, nullif(r ->> 'album', '') as album, nullif(r ->> 'uri', '') as uri,
             (r ->> 'duration_ms')::int as duration_ms, (r ->> 'reason_start')::smallint as reason_start, (r ->> 'reason_end')::smallint as reason_end,
             (r ->> 'skipped')::boolean as skipped, (r ->> 'shuffle')::boolean as shuffle, (r ->> 'offline')::boolean as offline,
             (r ->> 'offline_ts_raw')::bigint as offline_ts_raw, (r ->> 'private_session')::boolean as private_session,
             (r ->> 'platform')::smallint as platform, (r ->> 'country')::char(2) as country
      from jsonb_array_elements(p_rows) with ordinality as x(r, ord)) z;
  exception when others then
    -- e.g. a calendar-invalid date that passed the shape check; never echo it
    raise exception 'lde_invalid_rows' using errcode = '22023', detail = 'cast_failed';
  end;

  if exists (select 1 from unnest(rws) t where t.ts < '1990-01-01' or t.ts > now() + interval '1 day') then
    raise exception 'lde_timestamp_out_of_range' using errcode = '22023';
  end if;
  if (select count(distinct t.rk) from unnest(rws) t) <> n then raise exception 'lde_duplicate_key_in_chunk' using errcode = '22023'; end if;
  if (select pg_catalog.sha256(convert_to(string_agg(encode(t.rk, 'hex'), '' order by t.ord), 'UTF8')) from unnest(rws) t) <> h then
    raise exception 'lde_chunk_hash_mismatch' using errcode = '22023';
  end if;

  -- Identity (interned; first spelling wins as display text)
  insert into lde.artists (owner_id, display_name, norm_key)
  select distinct on (t.artist_norm) o, t.artist, t.artist_norm from unnest(rws) t
  where t.artist_norm is not null and t.track_norm is not null order by t.artist_norm, t.ord
  on conflict (owner_id, norm_key) do nothing;

  insert into lde.recordings (owner_id, artist_id, title, norm_key, work_key)
  select distinct on (a.id, t.track_norm) o, a.id, t.track, t.track_norm, lde.work_key(t.track_norm)
  from unnest(rws) t join lde.artists a on a.owner_id = o and a.norm_key = t.artist_norm
  where t.track_norm is not null order by a.id, t.track_norm, t.ord
  on conflict (owner_id, artist_id, norm_key) do nothing;

  insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, provider_uri, duration_ms, recording_id)
  select distinct on (t.st_hash) o, b.source_kind, t.st_hash, t.artist, t.track, t.album, t.uri, t.duration_ms, rec.id
  from unnest(rws) t
  left join lde.artists a on a.owner_id = o and a.norm_key = t.artist_norm and t.track_norm is not null
  left join lde.recordings rec on rec.owner_id = o and rec.artist_id = a.id and rec.norm_key = t.track_norm
  order by t.st_hash, t.ord
  on conflict (owner_id, source_kind, key_hash) do nothing;

  -- start_est: the source's start when it states one; otherwise end - ms_played,
  -- which ignores pauses, seeks and buffering. start_uncert_s stays NULL
  -- (unknown) for every source until LDE.3 calibrates it on real data: no
  -- estimate is ever presented as accurate to a stated number of seconds.
  insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis,
                                start_est, start_uncert_s, ms_played, reason_start, reason_end, skipped, shuffle,
                                offline, offline_ts_raw, private_session, platform_class, country)
  select o, b.id, b.source_kind, t.rk, st.id, t.content, t.ts, t.basis,
         case when t.basis = 'start' then t.ts
              when t.ms is not null then t.ts - make_interval(secs => t.ms / 1000.0) end,
         null::integer,
         t.ms, t.reason_start, t.reason_end, t.skipped, t.shuffle, t.offline, t.offline_ts_raw, t.private_session,
         t.platform, t.country
  from unnest(rws) t
  join lde.source_tracks st on st.owner_id = o and st.source_kind = b.source_kind and st.key_hash = t.st_hash
  on conflict (owner_id, source_kind, record_key) do nothing;
  get diagnostics ins = row_count;

  insert into lde.import_chunks (batch_id, chunk_no, rows, chunk_sha256, inserted, existing)
  values (b.id, p_chunk_no, n, h, ins, n - ins);
  update lde.import_batches set rows_received = rows_received + n, rows_inserted = rows_inserted + ins,
         rows_existing = rows_existing + (n - ins),
         covered_from = least(covered_from, (select min(t.ts) from unnest(rws) t)),
         covered_to = greatest(covered_to, (select max(t.ts) from unnest(rws) t))
   where id = b.id;
  return jsonb_build_object('chunk_no', p_chunk_no, 'duplicate', false, 'inserted', ins, 'existing', n - ins);
end $$;

create function public.lde_import_status(p_batch bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); b lde.import_batches;
begin
  select * into b from lde.import_batches where id = p_batch and owner_id = o;
  if not found then raise exception 'lde_batch_not_found' using errcode = '22023'; end if;
  return jsonb_build_object(
    'batch_id', b.id, 'source', b.source_kind, 'status', b.status, 'parser_version', b.parser_version,
    'rows_expected', b.rows_expected, 'rows_received', b.rows_received,
    'rows_inserted', b.rows_inserted, 'rows_existing', b.rows_existing,
    'chunks_expected', b.chunks_expected,
    'chunks_received', (select count(*) from lde.import_chunks where batch_id = b.id),
    'missing_chunks', (select coalesce(jsonb_agg(g order by g), '[]') from generate_series(0, b.chunks_expected - 1) g
                       where not exists (select 1 from lde.import_chunks c where c.batch_id = b.id and c.chunk_no = g)),
    'observations', (select count(*) from lde.observations where owner_id = o and batch_id = b.id));
end $$;

create function public.lde_import_list() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  return (select coalesce(jsonb_agg(jsonb_build_object('batch_id', id, 'source', source_kind, 'status', status,
            'parser_version', parser_version, 'rows_expected', rows_expected, 'rows_inserted', rows_inserted,
            'rows_existing', rows_existing, 'created_at', created_at, 'committed_at', committed_at) order by id), '[]')
          from lde.import_batches where owner_id = o);
end $$;

create function public.lde_import_commit(p_batch bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); b lde.import_batches; got integer;
begin
  perform lde._lock(o);
  b := lde._batch(o, p_batch);
  if b.status = 'committed' then return jsonb_build_object('batch_id', b.id, 'status', b.status, 'already', true); end if;
  if b.status <> 'staging' then raise exception 'lde_batch_not_staging' using errcode = '55000'; end if;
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

-- Roll back the NEWEST batch of a source (LIFO keeps rollback exact: a newer
-- batch may have relied on rows first inserted by an older one).
-- Bounded: call repeatedly until done = true.
create function public.lde_import_rollback(p_batch bigint, p_max_rows integer default 20000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); b lde.import_batches; n integer; was_committed boolean; gc jsonb;
begin
  perform lde._lock(o);
  b := lde._batch(o, p_batch);
  if b.status = 'rolled_back' then return jsonb_build_object('batch_id', b.id, 'done', true, 'already', true); end if;
  if exists (select 1 from lde.import_batches where owner_id = o and source_kind = b.source_kind and id > b.id and status <> 'rolled_back') then
    raise exception 'lde_rollback_not_newest' using errcode = '55000';
  end if;
  was_committed := b.status = 'committed' or (b.status = 'rolling_back' and b.committed_at is not null);
  if b.status <> 'rolling_back' then
    update lde.import_batches set status = 'rolling_back' where id = b.id;
  end if;
  n := lde._purge_observations(o, b.id, null, p_max_rows);
  if exists (select 1 from lde.observations where owner_id = o and batch_id = b.id) then
    return jsonb_build_object('batch_id', b.id, 'done', false, 'deleted', n);
  end if;
  delete from lde.import_chunks where batch_id = b.id;
  delete from lde.coverage where batch_id = b.id;
  update lde.import_batches set status = 'rolled_back', rolled_back_at = now() where id = b.id;
  gc := lde._gc_identity(o);
  if was_committed then update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o; end if;
  perform lde._audit(o, 'import_rollback', b.id, jsonb_build_object('rows_inserted', b.rows_inserted) || gc);
  return jsonb_build_object('batch_id', b.id, 'done', true, 'deleted', n, 'needs_rebuild', was_committed);
end $$;

-- ---------------------------------------------------------------------
-- Builds (matcher m0, qualifier q1)
-- ---------------------------------------------------------------------
-- p_mode: 'blue_green' keeps the active build serving until the new one is
-- activated (peak = two builds); 'replace' retires the active build first
-- (peak = one build; projections unavailable until activation); 'auto'
-- (default) picks replace when blue/green's projected peak would reach the
-- warn threshold. Any mode is refused if its projected peak reaches stop.
-- Calling again after an interruption resumes the unfinished build when its
-- inputs are unchanged (result: resumed = true).
create function public.lde_build_start(p_mode text default 'auto') returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  fp bytea;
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
  fp := lde._fingerprint(o, 'm0', 'q1');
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
  if found and cur.input_fingerprint = fp and cur.matcher_version = 'm0' and cur.qualifier_version = 'q1' then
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

  mode := p_mode;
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
  values (o, 'm0', 'q1', fp, batches, wins) returning id into bid;
  perform lde._build_partitions(bid);
  update lde.builds set metrics = jsonb_build_object('mode', mode, 'estimate', estimate) where id = bid;
  perform lde._audit(o, 'build_start', bid, jsonb_build_object('windows', cardinality(wins), 'batches', cardinality(batches), 'mode', mode));
  return jsonb_build_object('build_id', bid, 'noop', false, 'resumed', false, 'windows_done', 0, 'windows_total', cardinality(wins),
                            'mode', mode, 'estimate', estimate);
end $$;

-- Process one UTC month window. Resumable: call until done = true.
create function public.lde_build_step(p_build bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.builds;
  lo timestamptz; hi timestamptz;
  count_private boolean;
  n integer;
  wh text;
  wc jsonb;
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

  update lde.builds set windows_done = windows_done + 1,
    metrics = metrics
      || jsonb_build_object('window_hashes', coalesce(metrics -> 'window_hashes', '[]'::jsonb) || to_jsonb(wh))
      || jsonb_build_object('counts', (select jsonb_object_agg(k, coalesce((metrics -> 'counts' ->> k)::bigint, 0) + v::bigint)
                                       from jsonb_each_text(wc) as e(k, v)))
  where id = b.id;
  return jsonb_build_object('build_id', b.id, 'done', b.windows_done + 1 >= cardinality(b.windows),
                            'windows_done', b.windows_done + 1, 'windows_total', cardinality(b.windows), 'listens', n);
end $$;

-- Verify invariants, then make the build active. The previous build is
-- retired (rows removed by lde_build_gc in bounded steps).
create function public.lde_build_activate(p_build bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  b lde.builds;
  eligible bigint; ev bigint; li bigint; per_obs bigint;
  m jsonb;
  prev bigint;
begin
  perform lde._lock(o);
  select * into b from lde.builds where id = p_build and owner_id = o for update;
  if not found then raise exception 'lde_build_not_found' using errcode = '22023'; end if;
  if b.status = 'active' then return jsonb_build_object('build_id', b.id, 'already', true); end if;
  if b.status <> 'building' then raise exception 'lde_build_not_building' using errcode = '55000'; end if;
  if b.windows_done < cardinality(b.windows) then raise exception 'lde_build_incomplete' using errcode = '55000'; end if;
  if lde._fingerprint(o, b.matcher_version, b.qualifier_version) <> b.input_fingerprint then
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
  if li <> eligible or ev <> per_obs or li <> coalesce((b.metrics -> 'counts' ->> 'listens')::bigint, 0) then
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

  select active_build_id into prev from lde.owner_state where owner_id = o;
  update lde.builds set status = 'retired' where id = prev and owner_id = o;
  update lde.builds set status = 'active', completed_at = now(), metrics = (metrics - 'window_hashes' - 'counts') || m where id = b.id;
  update lde.owner_state set active_build_id = b.id, needs_rebuild = false, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'build_activate', b.id, m - 'listens_hash');
  return jsonb_build_object('build_id', b.id, 'activated', true, 'retired_build_id', prev, 'metrics', m);
end $$;

-- Remove rows of retired / failed builds in bounded steps.
-- Free retired / failed builds: each is a DROP of its partitions (O(1),
-- space returned at once). p_max_rows is kept for API stability.
create function public.lde_build_gc(p_max_rows integer default 20000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  bid bigint;
  n int := 0;
begin
  perform lde._lock(o);
  for bid in select id from lde.builds where owner_id = o and status in ('retired', 'failed') order by id loop
    perform lde._drop_build_partitions(bid);
    delete from lde.builds where id = bid;   -- cascades review items
    n := n + 1;
  end loop;
  if n > 0 then perform lde._gc_identity(o); end if;
  return jsonb_build_object('done', true, 'builds_freed', n);
end $$;

create function public.lde_summary() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); s lde.owner_state; b lde.builds;
begin
  select * into s from lde.owner_state where owner_id = o;
  select * into b from lde.builds where id = s.active_build_id;
  return jsonb_build_object(
    'needs_rebuild', coalesce(s.needs_rebuild, false),
    'settings', coalesce(s.settings, '{}'::jsonb),
    'active_build', case when b.id is null then null else jsonb_build_object('build_id', b.id, 'matcher', b.matcher_version,
                      'qualifier', b.qualifier_version, 'completed_at', b.completed_at, 'metrics', b.metrics) end,
    'observations', (select coalesce(jsonb_object_agg(k, n), '{}') from (select source_kind::text || ':' || content::text k, count(*) n
                      from lde.observations where owner_id = o group by 1) z),
    'pending_reviews', (select count(*) from lde.review_items where build_id = b.id),
    'capacity', lde._capacity());
end $$;

create function public.lde_review_list(p_after bigint default 0, p_limit integer default 200) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); bid bigint;
begin
  select active_build_id into bid from lde.owner_state where owner_id = o;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'observation_ids', r.observation_ids, 'delta_ms', r.delta_ms) order by r.id), '[]')
          from (select * from lde.review_items where owner_id = o and build_id = bid and id > coalesce(p_after, 0)
                order by id limit greatest(1, least(coalesce(p_limit, 200), 1000))) r);
end $$;

-- Owner decisions: recorded, applied by the next build, revocable.
create function public.lde_decide(p_kind text, p_observation_id bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); did bigint;
begin
  if p_kind not in ('exclude_observation', 'duplicate_confirm', 'duplicate_dismiss') then raise exception 'lde_bad_decision' using errcode = '22023'; end if;
  perform lde._lock(o);
  if not exists (select 1 from lde.observations where id = p_observation_id and owner_id = o) then
    raise exception 'lde_observation_not_found' using errcode = '22023';
  end if;
  select id into did from lde.decisions where owner_id = o and kind = p_kind and revoked_at is null
    and (payload ->> 'observation_id')::bigint = p_observation_id;
  if did is null then
    insert into lde.decisions (owner_id, kind, payload) values (o, p_kind, jsonb_build_object('observation_id', p_observation_id)) returning id into did;
    update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
    perform lde._audit(o, 'decide', did, jsonb_build_object('kind', p_kind));
  end if;
  return jsonb_build_object('decision_id', did, 'needs_rebuild', true);
end $$;

create function public.lde_decision_revoke(p_decision bigint) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); n int;
begin
  perform lde._lock(o);
  update lde.decisions set revoked_at = now() where id = p_decision and owner_id = o and revoked_at is null;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'lde_decision_not_found' using errcode = '22023'; end if;
  update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'decision_revoke', p_decision, null);
  return jsonb_build_object('decision_id', p_decision, 'revoked', true, 'needs_rebuild', true);
end $$;

create function public.lde_set_setting(p_name text, p_value jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  if p_name not in ('count_private_sessions') or jsonb_typeof(p_value) <> 'boolean' then
    raise exception 'lde_bad_setting' using errcode = '22023';
  end if;
  perform lde._lock(o);
  perform lde._ensure_owner(o);
  update lde.owner_state set settings = settings || jsonb_build_object(p_name, p_value), needs_rebuild = true, updated_at = now()
   where owner_id = o;
  perform lde._audit(o, 'set_setting', null, jsonb_build_object('name', p_name));
  return jsonb_build_object('name', p_name, 'value', p_value, 'needs_rebuild', true);
end $$;

-- ---------------------------------------------------------------------
-- Export (portable, paged) and deletion
-- ---------------------------------------------------------------------
create function public.lde_export_page(p_kind text, p_after bigint default 0, p_limit integer default 1000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); lim int := greatest(1, least(coalesce(p_limit, 1000), 5000)); rows jsonb; last_id bigint; bid bigint;
begin
  if p_kind = 'observations' then
    select coalesce(jsonb_agg(j order by id), '[]'), max(id) into rows, last_id from (
      select x.id, jsonb_strip_nulls(jsonb_build_object('id', x.id, 'batch_id', x.batch_id, 'source', x.source_kind,
        'record_key', encode(x.record_key, 'hex'), 'content', x.content, 'ts', x.ts_raw, 'ts_basis', x.ts_basis,
        'start_est', x.start_est, 'start_uncert_s', x.start_uncert_s, 'ms_played', x.ms_played,
        'reason_start', x.reason_start, 'reason_end', x.reason_end, 'skipped', x.skipped, 'shuffle', x.shuffle,
        'offline', x.offline, 'offline_ts_raw', x.offline_ts_raw, 'private_session', x.private_session,
        'platform', x.platform_class, 'country', x.country,
        'artist', st.artist_raw, 'track', st.track_raw, 'album', st.album_raw, 'uri', st.provider_uri, 'duration_ms', st.duration_ms)) j
      from lde.observations x join lde.source_tracks st on st.id = x.source_track_id
      where x.owner_id = o and x.id > coalesce(p_after, 0) order by x.id limit lim) z;
  elsif p_kind = 'listens' then
    select active_build_id into bid from lde.owner_state where owner_id = o;
    select coalesce(jsonb_agg(j order by id), '[]'), max(id) into rows, last_id from (
      select l.id, jsonb_strip_nulls(jsonb_build_object('id', l.id, 'artist', a.display_name, 'title', r.title,
        'ts_start', l.ts_start, 'ts_end', l.ts_end, 'start_uncert_s', l.start_uncert_s, 'ms_played', l.ms_played,
        'qualification', l.qualification, 'flags', l.flags, 'source_mask', l.source_mask)) j
      from lde.listens l join lde.recordings r on r.id = l.recording_id join lde.artists a on a.id = r.artist_id
      where l.build_id = bid and l.id > coalesce(p_after, 0) order by l.id limit lim) z;
  elsif p_kind = 'batches' then
    select coalesce(jsonb_agg(to_jsonb(ib) - 'owner_id' - 'manifest_sha256' || jsonb_build_object('manifest_sha256', encode(ib.manifest_sha256, 'hex')) order by ib.id), '[]'), max(ib.id)
      into rows, last_id from (select * from lde.import_batches where owner_id = o and id > coalesce(p_after, 0) order by id limit lim) ib;
  elsif p_kind = 'decisions' then
    select coalesce(jsonb_agg(to_jsonb(d) - 'owner_id' order by d.id), '[]'), max(d.id)
      into rows, last_id from (select * from lde.decisions where owner_id = o and id > coalesce(p_after, 0) order by id limit lim) d;
  else
    raise exception 'lde_bad_export_kind' using errcode = '22023';
  end if;
  return jsonb_build_object('kind', p_kind, 'rows', rows, 'next', case when jsonb_array_length(rows) = lim then last_id end);
end $$;

-- Delete one source's history (bounded; call until done). Confirm with the source name.
create function public.lde_delete_source(p_source text, p_confirm text, p_max_rows integer default 20000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); src lde.source_kind := lde._source(p_source); n int; gc jsonb;
begin
  if p_confirm is distinct from ('delete ' || p_source) then raise exception 'lde_confirmation_required' using errcode = '22023'; end if;
  perform lde._lock(o);
  update lde.import_batches set status = 'rolling_back' where owner_id = o and source_kind = src and status in ('staging', 'committed');
  n := lde._purge_observations(o, null, src, p_max_rows);
  if exists (select 1 from lde.observations where owner_id = o and source_kind = src) then
    return jsonb_build_object('done', false, 'deleted', n);
  end if;
  delete from lde.import_batches where owner_id = o and source_kind = src;   -- chunks + coverage cascade
  gc := lde._gc_identity(o);
  update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'delete_source', null, jsonb_build_object('source', p_source) || gc);
  return jsonb_build_object('done', true, 'deleted', n, 'needs_rebuild', true);
end $$;

-- Delete every LDE row of the owner (bounded; call until done).
create function public.lde_delete_all(p_confirm text, p_max_rows integer default 20000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); n int; g jsonb;
begin
  if p_confirm is distinct from 'DELETE ALL LISTENING HISTORY' then raise exception 'lde_confirmation_required' using errcode = '22023'; end if;
  perform lde._lock(o);
  update lde.owner_state set active_build_id = null where owner_id = o;
  update lde.builds set status = 'retired' where owner_id = o and status in ('active', 'building');
  g := public.lde_build_gc(p_max_rows);
  if not (g ->> 'done')::boolean then return jsonb_build_object('done', false, 'phase', 'builds'); end if;
  update lde.import_batches set status = 'rolling_back' where owner_id = o and status in ('staging', 'committed');
  n := lde._purge_observations(o, null, null, p_max_rows);
  if exists (select 1 from lde.observations where owner_id = o) then return jsonb_build_object('done', false, 'phase', 'observations', 'deleted', n); end if;
  delete from lde.import_batches where owner_id = o;
  delete from lde.source_tracks where owner_id = o;
  delete from lde.recordings where owner_id = o;
  delete from lde.artists where owner_id = o;
  delete from lde.decisions where owner_id = o;
  delete from lde.audit where owner_id = o;
  delete from lde.owner_state where owner_id = o;
  perform lde._audit(o, 'delete_all', null, null);   -- the only row left: that a deletion happened
  return jsonb_build_object('done', true);
end $$;

-- ---------------------------------------------------------------------
-- Privileges: internal helpers unreachable; RPCs for `authenticated` only
-- ---------------------------------------------------------------------
do $$
declare
  f record;
  others text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','service_role'));
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'lde' loop
    execute format('revoke all on function %s from public', f.sig);
    execute format('revoke all on function %s from %s', f.sig, (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role')));
  end loop;
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'lde\_%' loop
    execute format('revoke all on function %s from public', f.sig);
    if others is not null then execute format('revoke all on function %s from %s', f.sig, others); end if;
    execute format('grant execute on function %s to authenticated', f.sig);
  end loop;
end $$;

commit;
