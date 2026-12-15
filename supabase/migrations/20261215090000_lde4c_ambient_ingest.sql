-- =====================================================================
-- LDE.4c: songs recognized by the Companion's Ambient mode reach the Vault
--
-- Owner decision (15 December 2026): music recognized around the phone
-- (radio, TV, a room) counts like any other listening, with no marker in
-- the statistics. The Companion records it as the source 'ambient_android'
-- (docs/lde/COMPANION_RECORDER.md, "Ambient"). This migration:
--   1. lets lde_device_upload accept 'ambient_android' (app 4 in
--      lde.companion_observations.app; 1-3 are unchanged);
--   2. stores ambient plays with q1's natural-end code (reason_end 1):
--      recognition never states a track length and the owner cannot skip
--      music in the room, so a song heard for 30 s is qualified, one heard
--      for less is not (every qualifier already reads reason_end 1 so);
--   3. names app 4 in lde_listening_history.
-- Nothing else changes: no table, column, index or row; other sources are
-- validated, stored and qualified exactly as before. Both functions are
-- the LDE.4b / LDE.6c bodies with only the lines above changed.
-- Rollback: supabase/ops/lde4c-rollback.sql (stored ambient plays stay).
-- =====================================================================
begin;

create or replace function public.lde_device_upload(p_device uuid, p_token text, p_plays jsonb) returns jsonb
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
  apps constant text[] := array['spotify_android', 'youtube_music_android', 'youtube_android', 'ambient_android'];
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
    -- LDE.4c: an ambient play (app 4) is music heard in the room, which the
    -- owner cannot skip, and recognition states no length: it carries q1's
    -- natural-end code (reason_end 1), so heard for 30 s it counts, like
    -- any other listening (owner decision, 15 Dec 2026).
    insert into lde.observations (owner_id, batch_id, source_kind, record_key, source_track_id, content, ts_raw, ts_basis,
                                  start_est, start_uncert_s, ms_played, private_session, reason_end)
    select o, bid, 'companion', t.rk, st.id, t.content, t.ts, 'start', t.ts, null::integer, t.ms, null::boolean,
           case when t.app = 4 then 1::smallint end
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


create or replace function public.lde_listening_history(
  p_cursor   text    default null,
  p_limit    integer default 50,
  p_from     date    default null,
  p_to       date    default null,
  p_sources  text[]  default null,
  p_timezone text    default 'UTC'
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  v_limit integer;
  v_sources lde.source_kind[];
  c_t timestamptz;
  c_id bigint;
  lo timestamptz;
  hi timestamptz;
  ab lde.builds;
  v_items jsonb;
  v_days jsonb;
  v_next text;
  v_curs text[];
  v_page_days date[];
  ends constant text[] := array['TRACK_CHANGE', 'REPEAT', 'STOPPED', 'SESSION_GONE', 'PAUSE_TIMEOUT',
                                'STALE_NO_END', 'PROCESS_DEATH', 'DEVICE_RESTART'];
  apps constant text[] := array['spotify_android', 'youtube_music_android', 'youtube_android', 'ambient_android'];
begin
  -- Validation: every argument is bounded; anything odd is refused, never guessed.
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'lde_bad_limit' using errcode = '22023'; end if;
  v_limit := p_limit;
  if p_timezone is null or length(p_timezone) > 64 or p_timezone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$'
     or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    raise exception 'lde_bad_timezone' using errcode = '22023';
  end if;
  if (p_from is not null and (p_from < date '2000-01-01' or p_from > date '2100-01-01'))
     or (p_to is not null and (p_to < date '2000-01-01' or p_to > date '2100-01-01'))
     or (p_from is not null and p_to is not null and p_from > p_to) then
    raise exception 'lde_bad_range' using errcode = '22023';
  end if;
  if p_sources is not null then
    if cardinality(p_sources) not between 1 and 4
       or exists (select 1 from unnest(p_sources) s where s is null or not (s = any(enum_range(null::lde.source_kind)::text[]))) then
      raise exception 'lde_bad_source' using errcode = '22023';
    end if;
    v_sources := p_sources::lde.source_kind[];
  end if;
  if p_cursor is not null then
    if length(p_cursor) > 40 or p_cursor !~ '^-?[0-9]{1,17}:[0-9]{1,18}$' then
      raise exception 'lde_bad_cursor' using errcode = '22023';
    end if;
    c_t := timestamptz 'epoch' + (split_part(p_cursor, ':', 1) || ' microseconds')::interval;
    c_id := split_part(p_cursor, ':', 2)::bigint;
  end if;

  -- Local-date bounds, as instants.
  lo := case when p_from is not null then p_from::timestamp at time zone p_timezone end;
  hi := case when p_to is not null then (p_to + 1)::timestamp at time zone p_timezone end;

  select b.* into ab from lde.owner_state s join lde.builds b on b.id = s.active_build_id and b.owner_id = o
  where s.owner_id = o;

  -- One page, newest first: keyset (t_sort, id) on observations_owner_time,
  -- one row more than asked to know whether another page exists. Only
  -- committed batches: a batch still staging, or being rolled back, is not
  -- history.
  select coalesce(jsonb_agg(q.item order by q.ord), '[]'::jsonb),
         coalesce(array_agg(q.cur order by q.ord), '{}'),
         coalesce(array_agg(q.local_day order by q.ord), '{}')
    into v_items, v_curs, v_page_days
  from (
    select row_number() over (order by x.t_sort desc, x.id desc) as ord,
           (extract(epoch from x.t_sort) * 1000000)::bigint || ':' || x.id as cur,
           (x.t_sort at time zone p_timezone)::date as local_day,
           jsonb_build_object(
             'id', x.id,
             't', x.t_sort,
             't_end', coalesce(co.ts_end, case when x.ts_basis = 'end' then x.ts_raw end),
             'day', (x.t_sort at time zone p_timezone)::date,
             'utc_offset_min', co.utc_offset_min,
             'ms_played', x.ms_played,
             'duration_ms', st.duration_ms,
             'artist', st.artist_raw,
             'track', st.track_raw,
             'album', st.album_raw,
             'content', x.content,
             'source', x.source_kind,
             'app', case when co.app between 1 and 4 then apps[co.app] end,
             'skipped', x.skipped,
             'private_session', x.private_session,
             'offline', x.offline,
             'end_reason', case when co.end_reason between 0 and 7 then ends[co.end_reason + 1] end,
             'companion_flags', co.flags,
             'provisional', lde._history_q1(x.source_kind, x.ms_played, st.duration_ms, x.reason_end),
             'canonical', case
               when exists (select 1 from lde.decisions d where d.owner_id = o and d.revoked_at is null
                              and d.kind = 'exclude_observation' and (d.payload ->> 'observation_id') = x.id::text)
                 then jsonb_build_object('state', 'excluded')
               when ab.id is null or not (x.batch_id = any(ab.batch_ids))
                 then jsonb_build_object('state', 'pending')
               when l.id is not null
                 then jsonb_build_object('state', 'listen', 'qualification', l.qualification, 'flags', l.flags)
               when e.observation_id is not null
                 then jsonb_build_object('state', 'evidence', 'role', case e.role when 2 then 'corroborating' else 'other' end)
               else jsonb_build_object('state', 'not_counted') end) as item
    from (
      select x.* from lde.observations x
      join lde.import_batches ib on ib.id = x.batch_id and ib.status = 'committed'
      where x.owner_id = o
        and (lo is null or x.t_sort >= lo) and (hi is null or x.t_sort < hi)
        and (v_sources is null or x.source_kind = any(v_sources))
        and (c_t is null or (x.t_sort, x.id) < (c_t, c_id))
      order by x.t_sort desc, x.id desc
      limit v_limit + 1
    ) x
    join lde.source_tracks st on st.id = x.source_track_id
    left join lde.companion_observations co on co.observation_id = x.id
    left join lde.listens l on ab.id is not null and l.build_id = ab.id and l.id = x.id
    left join lde.listen_evidence e on ab.id is not null and e.build_id = ab.id and e.observation_id = x.id and e.role <> 3
  ) q;

  if jsonb_array_length(v_items) > v_limit then
    v_next := v_curs[v_limit];
    v_items := v_items - v_limit;              -- drop the look-ahead row (0-based index)
    v_page_days := v_page_days[1:v_limit];
  end if;

  -- Daily totals for every local day on this page, over the WHOLE day (not
  -- just the rows on the page), with the same source filter. These are RAW
  -- OBSERVATION counts with PROVISIONAL (live q1) qualifications, never
  -- reconciled listening statistics: 'basis' says so on every row. Time is
  -- the sum of MEASURED play time only; when no play of the day has a
  -- measured time it is null (unknown), never 0, and 'unmeasured_plays'
  -- counts the plays without one (Last.fm scrobbles, for example).
  select coalesce(jsonb_agg(jsonb_build_object(
           'day', t.local_day, 'basis', 'raw_observations_provisional',
           'raw_plays', t.plays, 'music', t.music,
           'measured_ms', t.ms, 'measured_plays', t.measured, 'unmeasured_plays', t.plays - t.measured,
           'provisional_qualified', t.qualified, 'provisional_skipped_or_short', t.short,
           'provisional_source_asserted', t.asserted, 'provisional_indeterminate', t.indeterminate) order by t.local_day desc), '[]'::jsonb)
    into v_days
  from (
    select d.local_day, count(x.id) as plays,
           sum(x.ms_played) as ms,                                   -- null when nothing was measured
           count(x.ms_played) as measured,
           -- Four disjoint provisional groups (a skipped play is always in "skipped or short").
           count(*) filter (where q.q = 'qualified' and x.skipped is not true) as qualified,
           count(*) filter (where x.skipped is true or q.q = 'not_qualified') as short,
           count(*) filter (where q.q = 'source_asserted' and x.skipped is not true) as asserted,
           count(*) filter (where q.q = 'indeterminate' and x.skipped is not true) as indeterminate,
           count(*) filter (where x.content = 'music') as music
    from (select distinct u as local_day from unnest(v_page_days) u) d
    join lde.observations x on x.owner_id = o
      and x.t_sort >= d.local_day::timestamp at time zone p_timezone
      and x.t_sort < (d.local_day + 1)::timestamp at time zone p_timezone
      and (v_sources is null or x.source_kind = any(v_sources))
    join lde.import_batches ib on ib.id = x.batch_id and ib.status = 'committed'
    join lde.source_tracks st on st.id = x.source_track_id
    cross join lateral (select lde._history_q1(x.source_kind, x.ms_played, st.duration_ms, x.reason_end) as q) q
    group by d.local_day
  ) t;

  return jsonb_build_object(
    'items', v_items,
    'days', v_days,
    'next_cursor', v_next,
    'meta', jsonb_build_object(
      'timezone', p_timezone,
      'limit', v_limit,
      'active_build', case when ab.id is null then null
        else jsonb_build_object('id', ab.id, 'completed_at', ab.completed_at) end,
      'needs_rebuild', coalesce((select s.needs_rebuild from lde.owner_state s where s.owner_id = o), false),
      -- Plays already uploaded or imported that the active build has not reconciled.
      'unreconciled_plays', coalesce((select sum(b.rows_inserted) from lde.import_batches b
        where b.owner_id = o and b.status = 'committed' and (ab.id is null or not (b.id = any(ab.batch_ids)))), 0),
      'latest_sync_at', (select max(d.last_upload_at) from lde.ingest_devices d where d.owner_id = o),
      'sources', coalesce((select jsonb_agg(s order by s) from (select distinct b.source_kind::text as s
        from lde.import_batches b where b.owner_id = o and b.status = 'committed') q), '[]'::jsonb)));
end $$;


do $$
declare roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  execute format('revoke all on function public.lde_device_upload(uuid,text,jsonb) from public, %s', roles);
  execute 'grant execute on function public.lde_device_upload(uuid,text,jsonb) to anon';
  execute 'revoke all on function public.lde_listening_history(text,integer,date,date,text[],text) from public';
  if roles is not null then execute format('revoke all on function public.lde_listening_history(text,integer,date,date,text[],text) from %s', roles); end if;
  execute 'grant execute on function public.lde_listening_history(text,integer,date,date,text[],text) to authenticated';
end $$;

commit;
