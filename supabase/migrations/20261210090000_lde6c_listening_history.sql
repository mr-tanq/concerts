-- =====================================================================
-- LDE.6c — Listening History (Self)
--
-- PREPARED, NOT APPLIED. Requires LDE.6b (20261209090000). The owner
-- applies it only with an explicit approval
-- (docs/lde/PRODUCTION_DEPLOYMENT.md, section 12).
--
-- What it adds (no table, no index, no data change):
--   lde._history_q1(...)   the q1 qualification rule as a pure expression,
--                          evaluated live on raw observations ("provisional":
--                          what the next build would most likely decide).
--   RPC                    lde_listening_history(cursor, limit, from, to,
--                          sources, timezone): owner-only, read-only,
--                          keyset-paginated, newest first.
--
-- Why a live read and not a projection: the history must show a play the
-- moment the Companion uploads it, before any rebuild or projection runs.
-- Every row comes straight from lde.observations (index
-- observations_owner_time), so a newly committed batch is visible at once.
--
-- Raw versus canonical: each item carries the raw observation and,
-- separately, what the ACTIVE build made of it:
--   canonical.state 'pending'      its batch is not in the active build yet
--                                  (or there is no active build): uploaded,
--                                  not yet reconciled;
--                   'listen'       it is a canonical listen (with the build's
--                                  qualification and listen flags);
--                   'evidence'     it supports another listen (corroborating
--                                  or duplicate suspect);
--                   'excluded'     the owner excluded it by decision;
--                   'not_counted'  reconciled, but no listen (not music, or
--                                  not identified).
-- The provisional qualification never overrides the canonical one; the
-- client shows both, labelled.
--
-- Daily totals are RAW observation counts with provisional qualifications
-- (basis 'raw_observations_provisional'), not reconciled listening
-- statistics: duplicates and cross-source copies are still in them.
-- Unmeasured time is null and counted separately, never shown as zero.
--
-- Privacy: returns only the owner's own rows (lde._owner(), fail-closed);
-- no provider URIs, countries or platforms; nothing is written. The client
-- keeps the response in memory only.
--
-- Rebuilds: none. This migration does not start, schedule or require one.
-- =====================================================================
begin;

-- q1 (lde1b, lde._build_step): the same thresholds, in the same order.
create function lde._history_q1(p_source lde.source_kind, p_ms integer, p_duration integer, p_reason_end smallint)
returns lde.qualification
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_ms is null then case when p_source = 'lastfm_export' then 'source_asserted' else 'indeterminate' end
    when p_duration is not null then
      case when p_duration >= 30000 and p_ms >= least(p_duration / 2, 240000) then 'qualified' else 'not_qualified' end
    when p_ms >= 240000 then 'qualified'
    when p_ms < 30000 then 'not_qualified'
    when p_reason_end = 1 then 'qualified'
    else 'indeterminate'
  end::lde.qualification
$$;

create function public.lde_listening_history(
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
  apps constant text[] := array['spotify_android', 'youtube_music_android', 'youtube_android'];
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
             'app', case when co.app between 1 and 3 then apps[co.app] end,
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

-- ---------------------------------------------------------------------
-- Grants: the helper is internal; the RPC is for `authenticated` only.
-- ---------------------------------------------------------------------
do $$
declare
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  execute 'revoke all on function lde._history_q1(lde.source_kind,integer,integer,smallint) from public';
  if roles is not null then execute format('revoke all on function lde._history_q1(lde.source_kind,integer,integer,smallint) from %s', roles); end if;
  execute 'revoke all on function public.lde_listening_history(text,integer,date,date,text[],text) from public';
  if roles is not null then execute format('revoke all on function public.lde_listening_history(text,integer,date,date,text[],text) from %s', roles); end if;
  execute 'grant execute on function public.lde_listening_history(text,integer,date,date,text[],text) to authenticated';
end $$;

commit;
