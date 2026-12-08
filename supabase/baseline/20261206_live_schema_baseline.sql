-- =====================================================================
-- Listening Mirror — LIVE SCHEMA BASELINE (schema only, no data)
--
-- Project: concerts (lsnhmthhtjinyidnojiq), PostgreSQL 17, eu-west-1
-- Captured: 2026-12-06 by read-only catalog inspection
--           (pg_get_functiondef, pg_get_constraintdef, pg_get_indexdef,
--            pg_get_triggerdef, pg_policy, information_schema grants).
-- Scope:    schemas `private` and `public` (the application schemas).
--           Supabase-managed schemas (auth, storage, realtime, vault,
--           extensions, graphql) are out of scope.
--
-- This file is a RECONSTRUCTION of the live state, not a pg_dump and not a
-- migration. It must never be applied to production. Its purposes:
--   1. a reviewable record of what is actually deployed (see
--      docs/lde/SCHEMA_BASELINE_AND_DRIFT.md for differences vs. the repo);
--   2. the starting point that every isolated test cluster loads before
--      applying supabase/migrations/*.sql.
--
-- Fidelity is enforced by scripts/lde/db/baseline.test.mjs: every function
-- body must hash (md5 of pg_proc.prosrc) to the value recorded from
-- production in supabase/baseline/live-fingerprint.json.
--
-- Load order in a test cluster: supabase/tests/supabase_shim.sql, then this.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Schemas
-- ---------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
revoke all on schema private from anon, authenticated;   -- live ACL: {postgres=UC/postgres}

-- ---------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------
create type public.concert_status as enum ('recommended','planned','attended','dismissed','not_attended');

-- ---------------------------------------------------------------------
-- private: relay + ambient remote
-- ---------------------------------------------------------------------
create table private.transport_devices (
  id          uuid        not null default extensions.uuid_generate_v4(),
  label       text        not null,
  secret_hash text        not null,
  capability  text        not null,
  owner_id    uuid        not null,
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz,
  constraint transport_devices_pkey primary key (id),
  constraint transport_devices_capability_check check ((capability = any (array['write'::text, 'read'::text]))),
  constraint transport_devices_owner_id_fkey foreign key (owner_id) references auth.users(id) on delete cascade
);

create table private.current_playback (
  owner_id       uuid        not null,
  schema_version integer     not null,
  device_id      text        not null,
  sequence       bigint      not null,
  state          jsonb,
  captured_at    timestamptz not null,
  received_at    timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint current_playback_pkey primary key (owner_id),
  constraint current_playback_owner_id_fkey foreign key (owner_id) references auth.users(id) on delete cascade
);

-- DRIFT: not in any repository SQL. No foreign key to auth.users, and
-- ROW LEVEL SECURITY IS DISABLED (see migration 20261206090000).
create table private.ambient_control (
  owner_id         uuid        not null,
  desired_enabled  boolean     not null default false,
  command_sequence bigint      not null default 0,
  command_id       uuid        not null default gen_random_uuid(),
  issued_at        timestamptz not null default now(),
  ack_sequence     bigint,
  ack_enabled      boolean,
  ack_device_id    text,
  ack_at           timestamptz,
  updated_at       timestamptz not null default now(),
  constraint ambient_control_pkey primary key (owner_id)
);

revoke all on all tables in schema private from anon, authenticated, public;
alter table private.transport_devices enable row level security;
alter table private.current_playback  enable row level security;
-- private.ambient_control: RLS intentionally left DISABLED here to mirror production.

-- ---------------------------------------------------------------------
-- public: legacy concerts model (DRIFT: not in repository SQL; 0 rows live)
-- ---------------------------------------------------------------------
create table public.artists (
  id               bigint generated always as identity,
  owner_id         uuid        not null default auth.uid(),
  name_key         text        not null,
  display_name     text        not null,
  image_url        text,
  lastfm_playcount integer     not null default 0,
  lastfm_recent    integer     not null default 0,
  manual_boost     integer     not null default 0,
  is_favourite     boolean     not null default false,
  updated_at       timestamptz not null default now(),
  constraint artists_pkey primary key (id),
  constraint artists_owner_id_name_key_key unique (owner_id, name_key)
);

create table public.concerts (
  id            bigint generated always as identity,
  owner_id      uuid        not null default auth.uid(),
  source        text        not null default 'podiuminfo'::text,
  source_id     text,
  status        public.concert_status not null default 'recommended'::public.concert_status,
  title         text,
  event_date    date        not null,
  start_time    time without time zone,
  venue         text,
  city          text,
  country       text,
  is_festival   boolean     not null default false,
  festival_name text,
  image_url     text,
  ticket_url    text,
  source_url    text,
  score         integer,
  match_reason  text,
  rating        smallint,
  notes         text,
  discovered_at timestamptz not null default now(),
  last_seen_at  timestamptz,
  planned_at    timestamptz,
  attended_at   timestamptz,
  dismissed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint concerts_pkey primary key (id),
  constraint concerts_rating_check check (((rating >= 1) and (rating <= 5)))
);
create index concerts_status_idx on public.concerts using btree (owner_id, status);
create index concerts_date_idx   on public.concerts using btree (owner_id, event_date desc);
create index concerts_city_idx   on public.concerts using btree (owner_id, city);
create index concerts_venue_idx  on public.concerts using btree (owner_id, venue);

create table public.concert_artists (
  concert_id bigint  not null,
  artist_id  bigint  not null,
  role       text    not null default 'support'::text,
  position   integer,
  constraint concert_artists_pkey primary key (concert_id, artist_id),
  constraint concert_artists_artist_id_fkey foreign key (artist_id) references public.artists(id) on delete cascade,
  constraint concert_artists_concert_id_fkey foreign key (concert_id) references public.concerts(id) on delete cascade
);
create index concert_artists_artist_idx on public.concert_artists using btree (artist_id);

create table public.discovery_exclusions (
  owner_id   uuid        not null default auth.uid(),
  source     text        not null default 'podiuminfo'::text,
  source_id  text        not null,
  reason     text        not null,
  created_at timestamptz not null default now(),
  constraint discovery_exclusions_pkey primary key (owner_id, source, source_id)
);

alter table public.artists              enable row level security;
alter table public.concerts             enable row level security;
alter table public.concert_artists      enable row level security;
alter table public.discovery_exclusions enable row level security;

create policy artists_own on public.artists
  using ((owner_id = auth.uid())) with check ((owner_id = auth.uid()));
create policy concerts_own on public.concerts
  using ((owner_id = auth.uid())) with check ((owner_id = auth.uid()));
create policy concert_artists_own on public.concert_artists
  using ((exists ( select 1 from public.concerts c where ((c.id = concert_artists.concert_id) and (c.owner_id = auth.uid())))))
  with check ((exists ( select 1 from public.concerts c where ((c.id = concert_artists.concert_id) and (c.owner_id = auth.uid())))));
create policy exclusions_own on public.discovery_exclusions
  using ((owner_id = auth.uid())) with check ((owner_id = auth.uid()));

-- Views (security_invoker, so RLS of the underlying tables applies)
create view public.archive_by_year with (security_invoker = on) as
 SELECT owner_id,
    EXTRACT(year FROM event_date)::integer AS year,
    count(*) AS concerts
   FROM public.concerts
  WHERE status = 'attended'::public.concert_status
  GROUP BY owner_id, (EXTRACT(year FROM event_date)::integer)
  ORDER BY (count(*)) DESC;
create view public.archive_overview with (security_invoker = on) as
 SELECT owner_id,
    count(*) AS total_concerts,
    count(*) FILTER (WHERE is_festival) AS festivals,
    count(DISTINCT venue) AS venues,
    count(DISTINCT city) AS cities,
    min(event_date) AS first_date,
    max(event_date) AS latest_date
   FROM public.concerts
  WHERE status = 'attended'::public.concert_status
  GROUP BY owner_id;
create view public.archive_top_artists with (security_invoker = on) as
 SELECT c.owner_id,
    a.display_name AS artist,
    count(*) AS times_seen
   FROM public.concerts c
     JOIN public.concert_artists ca ON ca.concert_id = c.id
     JOIN public.artists a ON a.id = ca.artist_id
  WHERE c.status = 'attended'::public.concert_status
  GROUP BY c.owner_id, a.display_name
  ORDER BY (count(*)) DESC;
create view public.archive_top_cities with (security_invoker = on) as
 SELECT owner_id,
    city,
    count(*) AS visits
   FROM public.concerts
  WHERE status = 'attended'::public.concert_status AND city IS NOT NULL
  GROUP BY owner_id, city
  ORDER BY (count(*)) DESC;
create view public.archive_top_venues with (security_invoker = on) as
 SELECT owner_id,
    venue,
    count(*) AS visits
   FROM public.concerts
  WHERE status = 'attended'::public.concert_status AND venue IS NOT NULL
  GROUP BY owner_id, venue
  ORDER BY (count(*)) DESC;

-- Legacy trigger functions (bodies reproduced byte-for-byte, including the
-- unusual indentation; DRIFT: no `set search_path`, see migration 20261206090100)
create function public.touch_updated_at()
 returns trigger
 language plpgsql
as $function$
                                                                                                                        begin
                                                                                                                          new.updated_at = now();
                                                                                                                            return new;
                                                                                                                            end $function$;

create function public.stamp_status_change()
 returns trigger
 language plpgsql
as $function$
                                                                                                                              begin
                                                                                                                                if new.status is distinct from old.status then
                                                                                                                                    if new.status = 'planned'   and new.planned_at   is null then new.planned_at   = now(); end if;
                                                                                                                                        if new.status = 'attended'  and new.attended_at  is null then new.attended_at  = now(); end if;
                                                                                                                                            if new.status = 'dismissed' and new.dismissed_at is null then new.dismissed_at = now(); end if;
                                                                                                                                              end if;
                                                                                                                                                return new;
                                                                                                                                                end $function$;

create trigger concerts_stamp before update on public.concerts for each row execute function public.stamp_status_change();
create trigger concerts_touch before update on public.concerts for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------
-- Relay RPCs (live bodies; semantically identical to
-- android-companion/supabase/phase1b2_transport.sql, comments differ)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.publish_playback(p_secret text, p_schema_version integer, p_device_id text, p_sequence bigint, p_state jsonb, p_captured_at timestamp with time zone, p_takeover boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner    uuid;
  v_existing private.current_playback%rowtype;
  v_written  int;
  v_reason   text;
begin
  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability = 'write'
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_secret');
  end if;

  -- Diagnostic only. Under concurrency this snapshot may already be out of
  -- date by the time the upsert runs -- which is exactly why it no longer
  -- gates anything.
  select * into v_existing from private.current_playback c where c.owner_id = v_owner;

  insert into private.current_playback as c
    (owner_id, schema_version, device_id, sequence, state, captured_at, received_at, updated_at)
  values
    (v_owner, p_schema_version, p_device_id, p_sequence, p_state, p_captured_at, now(), now())
  on conflict (owner_id) do update set
    schema_version = excluded.schema_version,
    device_id      = excluded.device_id,
    sequence       = excluded.sequence,
    state          = excluded.state,
    captured_at    = excluded.captured_at,
    received_at    = now(),
    updated_at     = now()
  where
    -- Same device: strictly monotonic sequence, compared against the LOCKED
    -- current row.
    (c.device_id = excluded.device_id and excluded.sequence > c.sequence)
    -- Different device: explicit takeover, or the stored row is already stale.
    or (c.device_id <> excluded.device_id
        and (p_takeover or c.received_at < now() - interval '60 seconds'));

  get diagnostics v_written = row_count;

  if v_written > 0 then
    if v_existing.owner_id is null then
      v_reason := 'first_write';
    elsif v_existing.device_id <> p_device_id then
      v_reason := case when p_takeover then 'explicit_takeover' else 'stale_row_takeover' end;
    else
      v_reason := 'newer_sequence';
    end if;
    return jsonb_build_object('accepted', true, 'reason', v_reason);
  end if;

  -- Rejected by the atomic predicate. Re-read so the reported reason
  -- reflects the row that actually won, not our stale pre-read.
  select * into v_existing from private.current_playback c where c.owner_id = v_owner;
  if v_existing.owner_id is null then
    v_reason := 'rejected';
  elsif v_existing.device_id = p_device_id then
    v_reason := 'stale_sequence';
  else
    v_reason := 'active_other_device';
  end if;
  return jsonb_build_object('accepted', false, 'reason', v_reason);
end;
$function$;

CREATE OR REPLACE FUNCTION public.read_playback(p_secret text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_owner uuid; v_row private.current_playback%rowtype;
begin
  select d.owner_id into v_owner from private.transport_devices d
  where d.capability = 'read' and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash) limit 1;
  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  end if;
  select * into v_row from private.current_playback c where c.owner_id = v_owner;
  if v_row.owner_id is null then
    return jsonb_build_object('ok', true, 'relay_now', now(), 'present', false);
  end if;
  return jsonb_build_object('ok', true, 'relay_now', now(), 'present', true,
    'schema_version', v_row.schema_version, 'device_id', v_row.device_id,
    'sequence', v_row.sequence, 'state', v_row.state,
    'captured_at', v_row.captured_at, 'received_at', v_row.received_at);
end; $function$;

revoke execute on function public.publish_playback(text,int,text,bigint,jsonb,timestamptz,boolean) from public, authenticated;
grant  execute on function public.publish_playback(text,int,text,bigint,jsonb,timestamptz,boolean) to anon, service_role;
revoke execute on function public.read_playback(text) from public, authenticated;
grant  execute on function public.read_playback(text) to anon, service_role;

-- ---------------------------------------------------------------------
-- Ambient remote RPCs (DRIFT: not in repository SQL; executable by anon
-- AND authenticated, unlike the relay RPCs)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ack_ambient_control(p_secret text, p_command_sequence bigint, p_enabled boolean, p_device_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner uuid;
  v_written int;
begin
  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability = 'write'
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  end if;

  update private.ambient_control c
  set ack_sequence = p_command_sequence,
      ack_enabled = p_enabled,
      ack_device_id = p_device_id,
      ack_at = now(),
      updated_at = now()
  where c.owner_id = v_owner
    and p_command_sequence = c.command_sequence;

  get diagnostics v_written = row_count;
  if v_written = 0 then
    return jsonb_build_object('ok', false, 'reason', 'stale_command');
  end if;

  return jsonb_build_object('ok', true, 'reason', 'acked');
end;
$function$;

CREATE OR REPLACE FUNCTION public.provision_ambient_control(p_read_secret text, p_control_secret text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner uuid;
  v_existing int;
begin
  if p_control_secret is null or length(p_control_secret) < 24 then
    return jsonb_build_object('ok', false, 'reason', 'weak_control_secret');
  end if;

  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability = 'read'
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_read_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_read_secret');
  end if;

  select count(*) into v_existing
  from private.transport_devices d
  where d.owner_id = v_owner
    and d.capability = 'control'
    and d.revoked_at is null;

  if v_existing > 0 then
    return jsonb_build_object('ok', false, 'reason', 'control_already_provisioned');
  end if;

  insert into private.transport_devices(label, secret_hash, capability, owner_id)
  values ('mirror ambient control', extensions.crypt(p_control_secret, extensions.gen_salt('bf')), 'control', v_owner);

  insert into private.ambient_control(owner_id)
  values (v_owner)
  on conflict (owner_id) do nothing;

  return jsonb_build_object('ok', true, 'reason', 'provisioned');
end;
$function$;

CREATE OR REPLACE FUNCTION public.read_ambient_control(p_secret text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner uuid;
  v_row private.ambient_control%rowtype;
begin
  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability = 'write'
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  end if;

  select * into v_row from private.ambient_control c where c.owner_id = v_owner;
  if v_row.owner_id is null then
    return jsonb_build_object('ok', true, 'present', false, 'relay_now', now());
  end if;

  return jsonb_build_object(
    'ok', true,
    'present', true,
    'relay_now', now(),
    'desired_enabled', v_row.desired_enabled,
    'command_sequence', v_row.command_sequence,
    'command_id', v_row.command_id,
    'issued_at', v_row.issued_at,
    'ack_sequence', v_row.ack_sequence,
    'ack_enabled', v_row.ack_enabled,
    'ack_device_id', v_row.ack_device_id,
    'ack_at', v_row.ack_at
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.read_ambient_control_status(p_secret text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner uuid;
  v_row private.ambient_control%rowtype;
begin
  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability in ('control','read')
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  end if;

  select * into v_row from private.ambient_control c where c.owner_id = v_owner;
  if v_row.owner_id is null then
    return jsonb_build_object('ok', true, 'present', false, 'relay_now', now());
  end if;

  return jsonb_build_object(
    'ok', true,
    'present', true,
    'relay_now', now(),
    'desired_enabled', v_row.desired_enabled,
    'command_sequence', v_row.command_sequence,
    'command_id', v_row.command_id,
    'issued_at', v_row.issued_at,
    'ack_sequence', v_row.ack_sequence,
    'ack_enabled', v_row.ack_enabled,
    'ack_device_id', v_row.ack_device_id,
    'ack_at', v_row.ack_at
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.set_ambient_control(p_secret text, p_enabled boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_owner uuid;
  v_row private.ambient_control%rowtype;
begin
  select d.owner_id into v_owner
  from private.transport_devices d
  where d.capability in ('control','read')
    and d.revoked_at is null
    and d.secret_hash = extensions.crypt(p_secret, d.secret_hash)
  limit 1;

  if v_owner is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_secret');
  end if;

  insert into private.ambient_control as c
    (owner_id, desired_enabled, command_sequence, command_id, issued_at, updated_at)
  values
    (v_owner, p_enabled, 1, gen_random_uuid(), now(), now())
  on conflict (owner_id) do update set
    desired_enabled = excluded.desired_enabled,
    command_sequence = c.command_sequence + 1,
    command_id = gen_random_uuid(),
    issued_at = now(),
    updated_at = now()
  returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'present', true,
    'desired_enabled', v_row.desired_enabled,
    'command_sequence', v_row.command_sequence,
    'command_id', v_row.command_id,
    'issued_at', v_row.issued_at,
    'ack_sequence', v_row.ack_sequence,
    'ack_enabled', v_row.ack_enabled,
    'ack_device_id', v_row.ack_device_id,
    'ack_at', v_row.ack_at
  );
end;
$function$;

-- Production ACL on the ambient RPCs (re-checked 2026-12-08, pg_proc.proacl):
-- postgres, anon, authenticated and service_role have EXECUTE; PUBLIC does
-- NOT. Effective access for the API roles is unchanged by this revoke.
revoke execute on function public.ack_ambient_control(text,bigint,boolean,text) from public;
revoke execute on function public.provision_ambient_control(text,text) from public;
revoke execute on function public.read_ambient_control(text) from public;
revoke execute on function public.read_ambient_control_status(text) from public;
revoke execute on function public.set_ambient_control(text,boolean) from public;
