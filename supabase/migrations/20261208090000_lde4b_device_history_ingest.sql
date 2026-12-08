-- =====================================================================
-- LDE.4b — Companion listening history ingestion (device pairing and
-- idempotent batch uploads into the Listening Vault)
--
-- PREPARED, NOT APPLIED. Requires LDE.1b. The owner applies it only after
-- the Companion's real-device validation, a fresh encrypted backup, the
-- production Vault deployment and an explicit approval (docs/lde/HISTORY_SYNC.md).
-- Even when applied, nothing is ingested until the owner (1) pairs a device
-- and (2) enables device ingestion with lde_device_ingest_set.
--
-- Security model:
--   * a separate credential: lde.ingest_devices, capability 'history_write'
--     only. It is unrelated to the relay's private.transport_devices; a relay
--     secret cannot upload history, a history token cannot publish or read
--     the relay;
--   * the device creates a 256-bit random token itself and sends only its
--     SHA-256 at pairing; the server stores only that hash. Every upload
--     proves possession of the token. (bcrypt is not needed for a 256-bit
--     random secret, and a hash lookup is O(1) under anon's short timeout);
--   * pairing needs a one-time code (100 random bits, 10 minutes, single
--     use) that only the signed-in owner can create;
--   * owner RPCs (lde_device_pairing_code, _list, _revoke, _ingest_set,
--     _delete_history) are for `authenticated` only and scoped by auth.uid();
--     the two device RPCs (lde_device_pair, lde_device_upload) are for `anon`
--     only and take no owner id: the owner comes from the code or token;
--   * every failed authentication gives the same error (lde_device_unauthorized
--     / lde_pairing_invalid), so a caller learns nothing about which part failed;
--   * uploads carry a closed list of fields, validated as text before any
--     cast; errors and per-item acknowledgements carry codes and counts,
--     never listening data;
--   * idempotency: an observation's record_key is the play's client_play_id
--     (a random UUID, 16 bytes), unique per owner and source. A retried batch
--     acknowledges already-stored plays as 'duplicate'.
--
-- The relay, the ambient remote and every LDE.1b function are unchanged.
-- Rollback: supabase/ops/lde4b-rollback.sql (tested).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
create table lde.ingest_devices (
  id              uuid primary key default gen_random_uuid(),
  owner_id        uuid not null references auth.users(id) on delete cascade,
  label           text not null check (length(label) between 1 and 40),
  capability      text not null default 'history_write' check (capability = 'history_write'),
  token_sha256    bytea not null unique check (length(token_sha256) = 32),
  created_at      timestamptz not null default now(),
  last_upload_at  timestamptz,
  uploads         bigint not null default 0,
  plays_accepted  bigint not null default 0,
  plays_duplicate bigint not null default 0,
  plays_rejected  bigint not null default 0,
  last_device_seq bigint,
  revoked_at      timestamptz
);
create index ingest_devices_owner on lde.ingest_devices (owner_id);

-- At most one live pairing code per owner. Only its hash is stored.
create table lde.pairing_codes (
  owner_id    uuid primary key references auth.users(id) on delete cascade,
  code_sha256 bytea not null unique check (length(code_sha256) = 32),
  label       text not null check (length(label) between 1 and 40),
  expires_at  timestamptz not null
);

-- What only the Companion knows about a play, beside its observation.
create table lde.companion_observations (
  observation_id bigint primary key references lde.observations(id) on delete cascade,
  owner_id       uuid not null references auth.users(id) on delete cascade,
  device_id      uuid references lde.ingest_devices(id) on delete set null,
  device_seq     bigint not null,
  app            smallint not null,   -- 1 spotify_android, 2 youtube_music_android, 3 youtube_android
  ts_end         timestamptz not null,
  utc_offset_min smallint not null,
  end_reason     smallint not null,   -- index into the Companion's EndReason names (see lde_device_upload)
  flags          integer not null     -- the Companion's PlayFlags bits, verbatim
);

-- Ingestion is off until the owner turns it on (kept outside `settings`,
-- so switching it does not change the build fingerprint).
alter table lde.owner_state add column device_ingest_enabled boolean not null default false;
-- Which device uploaded a batch (provenance; kept if the device is revoked).
alter table lde.import_batches add column ingest_device_id uuid references lde.ingest_devices(id) on delete set null;

-- LDE.1b's "one batch in flight per source" index also covered
-- 'rolling_back', so lde_delete_source / lde_delete_all failed with a
-- unique violation as soon as a source had two committed batches (they mark
-- every batch 'rolling_back'). Companion uploads create many batches, so
-- the index now covers 'staging' only. lde_import_begin still refuses to
-- start while a batch of the source is rolling back (its explicit check).
drop index lde.import_batches_one_staging;
create unique index import_batches_one_staging on lde.import_batches (owner_id, source_kind) where status = 'staging';

-- Per-call working set for uploads (a plpgsql array, never a temp table).
create type lde.device_item as (
  ord int, id uuid, status text, code text, rk bytea, ts timestamptz, ts_end timestamptz, ms int,
  content lde.content_kind, artist text, track text, album text, uri text, duration_ms int,
  seq bigint, app smallint, utc_offset smallint, end_reason smallint, flags int,
  st_hash bytea, artist_norm text, track_norm text);

-- RLS + owner policies, no grants (same posture as every lde table).
do $$
declare t text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach t in array array['ingest_devices', 'pairing_codes', 'companion_observations'] loop
    execute format('alter table lde.%I enable row level security', t);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id)',
                   t || '_owner', t);
    execute format('revoke all on table lde.%I from public, %s', t, roles);
  end loop;
end $$;

-- ---------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------

-- The device behind a token, or one uniform refusal.
create function lde._device(p_device uuid, p_token text) returns lde.ingest_devices
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare d lde.ingest_devices;
begin
  if p_device is null or p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'lde_device_unauthorized' using errcode = '42501';
  end if;
  select * into d from lde.ingest_devices
   where id = p_device and token_sha256 = pg_catalog.sha256(decode(p_token, 'hex'))
     and revoked_at is null and capability = 'history_write'
   for update;   -- one upload per device at a time
  if not found then raise exception 'lde_device_unauthorized' using errcode = '42501'; end if;
  return d;
end $$;

-- Pairing codes: Crockford base32, 20 symbols = 100 random bits.
-- Typing is forgiving: case, spaces and dashes are ignored, O/I/L read as 0/1/1.
create function lde._pairing_norm(p_code text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select translate(upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g')), 'OIL', '011')
$$;

-- ---------------------------------------------------------------------
-- Owner RPCs (authenticated only)
-- ---------------------------------------------------------------------

create function public.lde_device_pairing_code(p_label text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  raw bytea;
  code text;
  alpha constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  exp timestamptz := now() + interval '10 minutes';
begin
  if p_label is null or p_label !~ '^[A-Za-z0-9 ._-]{1,40}$' then raise exception 'lde_bad_label' using errcode = '22023'; end if;
  perform lde._lock(o);
  perform lde._ensure_owner(o);
  if (select count(*) from lde.ingest_devices where owner_id = o and revoked_at is null) >= 5 then
    raise exception 'lde_device_limit' using errcode = '55000';
  end if;
  -- gen_random_uuid() draws from the server's strong random source.
  raw := pg_catalog.sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()));
  select string_agg(substr(alpha, (get_byte(raw, i) & 31) + 1, 1), '' order by i) into code from generate_series(0, 19) i;
  insert into lde.pairing_codes (owner_id, code_sha256, label, expires_at)
  values (o, pg_catalog.sha256(convert_to(code, 'UTF8')), p_label, exp)
  on conflict (owner_id) do update set code_sha256 = excluded.code_sha256, label = excluded.label, expires_at = excluded.expires_at;
  perform lde._audit(o, 'device_pairing_code', null, null);
  return jsonb_build_object(
    'code', substr(code, 1, 5) || '-' || substr(code, 6, 5) || '-' || substr(code, 11, 5) || '-' || substr(code, 16, 5),
    'expires_at', exp);
end $$;

create function public.lde_device_list() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  return jsonb_build_object(
    'ingest_enabled', coalesce((select device_ingest_enabled from lde.owner_state where owner_id = o), false),
    'pairing_code_expires_at', (select expires_at from lde.pairing_codes where owner_id = o and expires_at > now()),
    'devices', (select coalesce(jsonb_agg(jsonb_build_object(
        'device_id', id, 'label', label, 'capability', capability, 'created_at', created_at,
        'last_upload_at', last_upload_at, 'uploads', uploads, 'plays_accepted', plays_accepted,
        'plays_duplicate', plays_duplicate, 'plays_rejected', plays_rejected, 'revoked_at', revoked_at) order by created_at), '[]')
      from lde.ingest_devices where owner_id = o));
end $$;

-- Revoking stops a device's uploads at once. It deletes no data.
create function public.lde_device_revoke(p_device uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  perform lde._lock(o);
  update lde.ingest_devices set revoked_at = coalesce(revoked_at, now()) where id = p_device and owner_id = o;
  if not found then raise exception 'lde_device_not_found' using errcode = '22023'; end if;
  perform lde._audit(o, 'device_revoke', null, null);
  return jsonb_build_object('device_id', p_device, 'revoked', true);
end $$;

-- Turning ingestion on is an explicit, confirmed owner act; off needs no confirmation.
create function public.lde_device_ingest_set(p_enabled boolean, p_confirm text default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  if p_enabled is null then raise exception 'lde_bad_options' using errcode = '22023'; end if;
  if p_enabled and p_confirm is distinct from 'ENABLE COMPANION HISTORY UPLOADS' then
    raise exception 'lde_confirmation_required' using errcode = '22023';
  end if;
  perform lde._lock(o);
  perform lde._ensure_owner(o);
  update lde.owner_state set device_ingest_enabled = p_enabled, updated_at = now() where owner_id = o;
  perform lde._audit(o, case when p_enabled then 'device_ingest_on' else 'device_ingest_off' end, null, null);
  return jsonb_build_object('ingest_enabled', p_enabled);
end $$;

-- Deletes every Companion-uploaded play (bounded; call until done). Turns
-- ingestion off first, so a device cannot add plays while they are deleted.
create function public.lde_device_delete_history(p_confirm text, p_max_rows integer default 20000) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner(); n int; gc jsonb;
begin
  if p_confirm is distinct from 'delete companion' then raise exception 'lde_confirmation_required' using errcode = '22023'; end if;
  perform lde._lock(o);
  update lde.owner_state set device_ingest_enabled = false, updated_at = now() where owner_id = o;
  update lde.import_batches set status = 'rolling_back' where owner_id = o and source_kind = 'companion' and status in ('staging', 'committed');
  n := lde._purge_observations(o, null, 'companion', p_max_rows);
  if exists (select 1 from lde.observations where owner_id = o and source_kind = 'companion') then
    return jsonb_build_object('done', false, 'deleted', n);
  end if;
  delete from lde.import_batches where owner_id = o and source_kind = 'companion';
  gc := lde._gc_identity(o);
  update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
  perform lde._audit(o, 'device_delete_history', null, gc);
  return jsonb_build_object('done', true, 'deleted', n, 'needs_rebuild', true, 'ingest_enabled', false);
end $$;

-- ---------------------------------------------------------------------
-- Device RPCs (anon only; authenticated by pairing code or device token)
-- ---------------------------------------------------------------------

-- Completes pairing. The device sends the code the owner typed and the
-- SHA-256 of a token it generated; the token itself never travels here.
create function public.lde_device_pair(p_code text, p_token_sha256 text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  norm text := lde._pairing_norm(p_code);
  pc lde.pairing_codes;
  did uuid;
  enabled boolean;
begin
  if norm !~ '^[0-9A-HJKMNP-TV-Z]{20}$' or p_token_sha256 is null or p_token_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'lde_pairing_invalid' using errcode = '42501';
  end if;
  delete from lde.pairing_codes where expires_at <= now();
  select * into pc from lde.pairing_codes where code_sha256 = pg_catalog.sha256(convert_to(norm, 'UTF8')) for update;
  if not found then raise exception 'lde_pairing_invalid' using errcode = '42501'; end if;
  perform lde._lock(pc.owner_id);
  if (select count(*) from lde.ingest_devices where owner_id = pc.owner_id and revoked_at is null) >= 5 then
    raise exception 'lde_device_limit' using errcode = '55000';
  end if;
  if exists (select 1 from lde.ingest_devices where token_sha256 = decode(p_token_sha256, 'hex')) then
    raise exception 'lde_pairing_invalid' using errcode = '42501';
  end if;
  insert into lde.ingest_devices (owner_id, label, token_sha256)
  values (pc.owner_id, pc.label, decode(p_token_sha256, 'hex')) returning id into did;
  delete from lde.pairing_codes where owner_id = pc.owner_id;   -- single use
  select device_ingest_enabled into enabled from lde.owner_state where owner_id = pc.owner_id;
  perform lde._audit(pc.owner_id, 'device_paired', null, null);
  return jsonb_build_object('device_id', did, 'label', pc.label, 'capability', 'history_write',
                            'ingest_enabled', coalesce(enabled, false));
end $$;

-- Uploads up to 100 finished plays. Every item gets its own acknowledgement:
--   accepted   stored now;
--   duplicate  already stored (a retry) -- the device may remove it too;
--   rejected   permanently invalid (code: invalid | out_of_range | source_not_allowed);
--              the device keeps it aside and does not resend it.
-- Request-level errors (auth, ingestion off, size, capacity, rollback in
-- progress) store nothing and acknowledge nothing: the device retries later.
create function public.lde_device_upload(p_device uuid, p_token text, p_plays jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  d lde.ingest_devices;
  o uuid;
  n integer;
  bid bigint;
  ins integer;
  items lde.device_item[];
  acks jsonb;
  na integer; nd integer; nr integer;
  allowed constant text[] := array['id', 'seq', 'source', 'artist', 'track', 'album', 'media_id', 'duration_ms',
    'played_ms', 'start_ms', 'end_ms', 'utc_offset_min', 'end_reason', 'flags'];
  apps constant text[] := array['spotify_android', 'youtube_music_android', 'youtube_android'];
  reasons constant text[] := array['TRACK_CHANGE', 'REPEAT', 'STOPPED', 'SESSION_GONE', 'PAUSE_TIMEOUT',
    'STALE_NO_END', 'PROCESS_DEATH', 'DEVICE_RESTART'];
begin
  d := lde._device(p_device, p_token);
  o := d.owner_id;
  perform lde._lock(o);
  if not coalesce((select device_ingest_enabled from lde.owner_state where owner_id = o), false) then
    raise exception 'lde_device_ingest_disabled' using errcode = '55000';
  end if;
  if p_plays is null or jsonb_typeof(p_plays) <> 'array' then raise exception 'lde_bad_rows' using errcode = '22023'; end if;
  n := jsonb_array_length(p_plays);
  if n < 1 or n > 100 then raise exception 'lde_bad_chunk_size' using errcode = '22023'; end if;
  if octet_length(p_plays::text) > 262144 then raise exception 'lde_payload_too_large' using errcode = '22023'; end if;
  if exists (select 1 from lde.import_batches where owner_id = o and status = 'rolling_back') then
    raise exception 'lde_rollback_in_progress' using errcode = '55000';
  end if;
  perform lde._require_capacity();

  -- 1. Shape, checked as text before any cast (no error can echo a value).
  -- 2. Values that parse but make no sense: out_of_range.
  -- 3. Sources whose cloud storage was not reviewed: source_not_allowed.
  with e as (
    select x.r, x.ord::int as ord from jsonb_array_elements(p_plays) with ordinality as x(r, ord)
  ), s as (
    select e.ord, e.r,
      (jsonb_typeof(e.r) = 'object'
        and (e.r - allowed) = '{}'::jsonb
        and jsonb_typeof(e.r -> 'id') = 'string'
        and (e.r ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        and jsonb_typeof(e.r -> 'seq') = 'number' and (e.r ->> 'seq') ~ '^[1-9]\d{0,15}$'
        and jsonb_typeof(e.r -> 'source') = 'string' and length(e.r ->> 'source') <= 40
        and jsonb_typeof(e.r -> 'start_ms') = 'number' and (e.r ->> 'start_ms') ~ '^\d{12,13}$'
        and jsonb_typeof(e.r -> 'end_ms') = 'number' and (e.r ->> 'end_ms') ~ '^\d{12,13}$'
        and jsonb_typeof(e.r -> 'played_ms') = 'number' and (e.r ->> 'played_ms') ~ '^\d{1,9}$'
        and (e.r -> 'duration_ms' is null or jsonb_typeof(e.r -> 'duration_ms') = 'null'
             or (jsonb_typeof(e.r -> 'duration_ms') = 'number' and (e.r ->> 'duration_ms') ~ '^[1-9]\d{0,8}$'))
        and jsonb_typeof(e.r -> 'utc_offset_min') = 'number' and (e.r ->> 'utc_offset_min') ~ '^-?\d{1,3}$'
        and jsonb_typeof(e.r -> 'end_reason') = 'string' and (e.r ->> 'end_reason') = any(reasons)
        and jsonb_typeof(e.r -> 'flags') = 'number' and (e.r ->> 'flags') ~ '^\d{1,5}$'
        and (e.r -> 'artist' is null or jsonb_typeof(e.r -> 'artist') in ('null', 'string')) and length(coalesce(e.r ->> 'artist', '')) <= 1000
        and (e.r -> 'track' is null or jsonb_typeof(e.r -> 'track') in ('null', 'string')) and length(coalesce(e.r ->> 'track', '')) <= 1000
        and (e.r -> 'album' is null or jsonb_typeof(e.r -> 'album') in ('null', 'string')) and length(coalesce(e.r ->> 'album', '')) <= 1000
        and (e.r -> 'media_id' is null or jsonb_typeof(e.r -> 'media_id') in ('null', 'string')) and length(coalesce(e.r ->> 'media_id', '')) <= 200
      ) as shape_ok
    from e
  ), p as (
    select s.ord, s.shape_ok,
      case when jsonb_typeof(s.r) = 'object' and jsonb_typeof(s.r -> 'id') = 'string'
             and (s.r ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           then (s.r ->> 'id')::uuid end as id,
      case when s.shape_ok then s.r ->> 'source' end as source,
      case when s.shape_ok then to_timestamp((s.r ->> 'start_ms')::bigint / 1000.0) end as ts,
      case when s.shape_ok then to_timestamp((s.r ->> 'end_ms')::bigint / 1000.0) end as ts_end,
      case when s.shape_ok then (s.r ->> 'played_ms')::int end as ms,
      case when s.shape_ok then (s.r ->> 'duration_ms')::int end as duration_ms,
      case when s.shape_ok then (s.r ->> 'seq')::bigint end as seq,
      case when s.shape_ok then (s.r ->> 'utc_offset_min')::int end as utc_offset,
      case when s.shape_ok then (array_position(reasons, s.r ->> 'end_reason') - 1)::smallint end as end_reason,
      case when s.shape_ok then (s.r ->> 'flags')::int end as flags,
      case when s.shape_ok then nullif(s.r ->> 'artist', '') end as artist,
      case when s.shape_ok then nullif(s.r ->> 'track', '') end as track,
      case when s.shape_ok then nullif(s.r ->> 'album', '') end as album,
      case when s.shape_ok then nullif(s.r ->> 'media_id', '') end as uri
    from s
  ), v as (
    select p.*,
      case
        when not p.shape_ok then 'invalid'
        when p.ts < '2020-01-01'::timestamptz or p.ts > now() + interval '1 day'
          or p.ts_end < p.ts or p.ts_end - p.ts > interval '1 day'
          or p.ms > extract(epoch from (p.ts_end - p.ts)) * 1000 + 5000
          or p.duration_ms > 86400000
          or p.utc_offset not between -840 and 840
          or p.flags > 65535 then 'out_of_range'
        when not (p.source = any(apps)) then 'source_not_allowed'
      end as reject_code,
      -- a later copy of the same id in this request is a duplicate of the first
      p.id is not null and row_number() over (partition by p.id order by p.ord) > 1 as repeated
    from p
  )
  select coalesce(array_agg(row(
      v.ord, v.id,
      case when v.reject_code is not null then 'rejected'
           when v.repeated then 'duplicate'
           when exists (select 1 from lde.observations x where x.owner_id = o and x.source_kind = 'companion'
                          and x.record_key = uuid_send(v.id)) then 'duplicate'
           else 'accepted' end,
      v.reject_code,
      case when v.id is not null then uuid_send(v.id) end,
      v.ts, v.ts_end, v.ms,
      -- D4: a YouTube play whose artist is not resolved (flag 128) is kept,
      -- but as video, so the vault never counts it as music.
      case when v.source = 'youtube_android' and (v.flags & 128) = 128 then 'video' else 'music' end::lde.content_kind,
      v.artist, v.track, v.album, v.uri, v.duration_ms, v.seq,
      array_position(apps, v.source)::smallint, v.utc_offset::smallint, v.end_reason, v.flags,
      substring(pg_catalog.sha256(convert_to(concat_ws(chr(31), 'companion',
         coalesce(v.artist, chr(30)), coalesce(v.track, chr(30)), coalesce(v.album, chr(30)), coalesce(v.uri, chr(30)),
         coalesce(v.duration_ms::text, chr(30))), 'UTF8')) from 1 for 16),
      case when v.track is not null then lde.norm_text(v.artist) end,
      case when v.artist is not null then lde.norm_text(v.track) end
    )::lde.device_item order by v.ord), '{}')
    into items
  from v;

  if exists (select 1 from unnest(items) t where t.status = 'accepted') then
    insert into lde.import_batches (owner_id, source_kind, parser_version, manifest_sha256, manifest, options,
                                    rows_expected, chunks_expected, rows_received, status, committed_at,
                                    covered_from, covered_to, ingest_device_id)
    select o, 'companion', 'companion-4b', pg_catalog.sha256(uuid_send(d.id) || string_agg(t.rk, ''::bytea order by t.rk)),
           jsonb_build_object('plays', count(*)), '{}'::jsonb, count(*), 1, count(*), 'committed', now(),
           min(t.ts), max(t.ts), d.id
    from unnest(items) t where t.status = 'accepted'
    returning id into bid;

    -- Identity, exactly as lde_import_put_chunk does it (only music with a full identity).
    insert into lde.artists (owner_id, display_name, norm_key)
    select distinct on (t.artist_norm) o, t.artist, t.artist_norm from unnest(items) t
    where t.status = 'accepted' and t.content = 'music' and t.artist_norm is not null and t.track_norm is not null
    order by t.artist_norm, t.ord
    on conflict (owner_id, norm_key) do nothing;

    insert into lde.recordings (owner_id, artist_id, title, norm_key, work_key)
    select distinct on (a.id, t.track_norm) o, a.id, t.track, t.track_norm, lde.work_key(t.track_norm)
    from unnest(items) t join lde.artists a on a.owner_id = o and a.norm_key = t.artist_norm
    where t.status = 'accepted' and t.content = 'music' and t.track_norm is not null
    order by a.id, t.track_norm, t.ord
    on conflict (owner_id, artist_id, norm_key) do nothing;

    insert into lde.source_tracks (owner_id, source_kind, key_hash, artist_raw, track_raw, album_raw, provider_uri, duration_ms, recording_id)
    select distinct on (t.st_hash) o, 'companion', t.st_hash, t.artist, t.track, t.album, t.uri, t.duration_ms,
           case when t.content = 'music' then rec.id end
    from unnest(items) t
    left join lde.artists a on a.owner_id = o and a.norm_key = t.artist_norm and t.track_norm is not null
    left join lde.recordings rec on rec.owner_id = o and rec.artist_id = a.id and rec.norm_key = t.track_norm
    where t.status = 'accepted'
    order by t.st_hash, t.ord
    on conflict (owner_id, source_kind, key_hash) do nothing;

    -- The Companion observes the start (ts_basis 'start'); private sessions
    -- cannot be detected on Android, so private_session is NULL (unknown).
    insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis,
                                  start_est, start_uncert_s, ms_played, private_session)
    select o, bid, 'companion', t.rk, st.id, t.content, t.ts, 'start', t.ts, null::integer, t.ms, null::boolean
    from unnest(items) t
    join lde.source_tracks st on st.owner_id = o and st.source_kind = 'companion' and st.key_hash = t.st_hash
    where t.status = 'accepted'
    on conflict (owner_id, source_kind, record_key) do nothing;
    get diagnostics ins = row_count;

    insert into lde.companion_observations (observation_id, owner_id, device_id, device_seq, app, ts_end, utc_offset_min, end_reason, flags)
    select x.id, o, d.id, t.seq, t.app, t.ts_end, t.utc_offset, t.end_reason, t.flags
    from unnest(items) t join lde.observations x on x.owner_id = o and x.source_kind = 'companion' and x.record_key = t.rk and x.batch_id = bid
    where t.status = 'accepted';

    update lde.import_batches set rows_inserted = ins, rows_existing = rows_received - ins where id = bid;
    update lde.owner_state set needs_rebuild = true, updated_at = now() where owner_id = o;
  end if;

  -- Acknowledge from what is actually stored now: an item is 'accepted'
  -- only if its observation exists in this batch.
  select jsonb_agg(jsonb_build_object('i', t.ord - 1, 'id', t.id, 's',
           case when t.status = 'accepted' and not exists (select 1 from lde.observations x where x.owner_id = o
                  and x.source_kind = 'companion' and x.record_key = t.rk and x.batch_id = bid) then 'duplicate' else t.status end)
         || case when t.code is not null then jsonb_build_object('c', t.code) else '{}'::jsonb end order by t.ord)
    into acks from unnest(items) t;
  select count(*) filter (where a ->> 's' = 'accepted'), count(*) filter (where a ->> 's' = 'duplicate'),
         count(*) filter (where a ->> 's' = 'rejected')
    into na, nd, nr from jsonb_array_elements(acks) a;

  update lde.ingest_devices set last_upload_at = now(), uploads = uploads + 1,
         plays_accepted = plays_accepted + na, plays_duplicate = plays_duplicate + nd, plays_rejected = plays_rejected + nr,
         last_device_seq = greatest(last_device_seq, (select max(t.seq) from unnest(items) t where t.status <> 'rejected'))
   where id = d.id;
  perform lde._audit(o, 'device_upload', bid, jsonb_build_object('accepted', na, 'duplicate', nd, 'rejected', nr));
  return jsonb_build_object('acks', acks, 'accepted', na, 'duplicate', nd, 'rejected', nr);
end $$;

-- ---------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------
do $$
declare
  f text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach f in array array['lde._device(uuid,text)', 'lde._pairing_norm(text)'] loop
    execute format('revoke all on function %s from public, %s', f, roles);
  end loop;
  foreach f in array array['public.lde_device_pairing_code(text)', 'public.lde_device_list()', 'public.lde_device_revoke(uuid)',
                           'public.lde_device_ingest_set(boolean,text)', 'public.lde_device_delete_history(text,integer)'] loop
    execute format('revoke all on function %s from public, %s', f, roles);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['public.lde_device_pair(text,text)', 'public.lde_device_upload(uuid,text,jsonb)'] loop
    execute format('revoke all on function %s from public, %s', f, roles);
    execute format('grant execute on function %s to anon', f);
  end loop;
end $$;

commit;
