-- =====================================================================
-- LM 2.0 — Setlist You Lived: lde_artist_tracks_around
--
-- PREPARED, NOT APPLIED. Requires LDE.1b (listens, recordings, artists).
-- The owner applies it only with an explicit approval
-- (docs/LISTENING_MIRROR_2_MASTER_SPEC.md, sections 13.1 and 15).
--
-- What it adds (no table, no index, no data change):
--   RPC  lde_artist_tracks_around(artists, night, limit): owner-only,
--        read-only. For the artists of one night and the night's date, the
--        counted plays of each of their songs before the night, in the same
--        number of weeks just before the night, in the night's week and in
--        the weeks after.
--
-- Why: the night page marks the songs of a confirmed setlist you had
-- played before the night, and the songs you have played more since. The
-- weekly series has artists only, not tracks, so the marks need this read.
--
-- Plays are the counted plays of LDE.5/LDE.6b: qualified + source_asserted
-- listens of the ACTIVE build, excluding confirmed duplicates and private
-- sessions excluded by the owner's setting (flags 2 and 32). Indeterminate
-- plays are never counted. Event time is the observation's t_sort, UTC.
--
-- Weeks: the LDE.6b basis (Sunday 12:00 UTC to the next Sunday 12:00 UTC).
-- The night's week is the week that starts on the Sunday on or before the
-- night's date, so an evening concert on a Sunday falls in the week starting
-- that Sunday at 12:00 UTC. weeks_after is the number of whole weeks elapsed after the night's
-- week, at most 8; the "window before" has exactly as many weeks (equal
-- windows, as the Echo). With weeks_after = 0 both windows are empty.
--
-- Songs: grouped by recording work_key (version text removed, so a live or
-- remastered copy counts as the same song for this read only; nothing is
-- merged in the vault). The title is the most played recording's title.
-- Artists: matched exactly on lde.norm_text of the names given, i.e. the
-- vault's own artist key. No fuzzy matching.
--
-- Not decided here: whether the whole history before the night is known.
-- The client decides that from the declared source spans of the weekly
-- series (meta.sourceSpans), the same rule as the Echo, and shows "not
-- played before" only when one source covers the whole prior history.
--
-- Cost: one pass over the active build's listens of these artists'
-- recordings, joined to their observations by primary key. Bounded by
-- p_limit songs in the response. Called once when a past night page opens;
-- the client keeps the answer in memory only.
--
-- Privacy: the owner's own rows only (lde._owner(), fail-closed); titles and
-- counts, no provider URIs, timestamps, devices or countries; nothing is
-- written.
--
-- Rollback: supabase/ops/lm2-tracks-around-rollback.sql (tested).
-- =====================================================================
begin;

create function public.lde_artist_tracks_around(
  p_artists text[],
  p_night   date,
  p_limit   integer default 300
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  v_keys text[];
  v_ids bigint[];
  ab lde.builds;
  ws timestamptz;          -- start of the night's week
  we timestamptz;          -- end of the night's week (exclusive)
  v_after integer;
  v_tracks jsonb;
  v_total integer;
begin
  if p_artists is null or cardinality(p_artists) not between 1 and 8
     or exists (select 1 from unnest(p_artists) a where a is null or length(a) not between 1 and 300) then
    raise exception 'lde_bad_artists' using errcode = '22023';
  end if;
  if p_night is null or p_night < date '2000-01-01' or p_night > current_date + 400 then
    raise exception 'lde_bad_night' using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'lde_bad_limit' using errcode = '22023';
  end if;

  select coalesce(array_agg(distinct k), '{}') into v_keys
  from (select lde.norm_text(a) as k from unnest(p_artists) a) z where k is not null;
  select coalesce(array_agg(a.id), '{}') into v_ids
  from lde.artists a where a.owner_id = o and a.norm_key = any(v_keys);

  select b.* into ab from lde.owner_state s join lde.builds b on b.id = s.active_build_id and b.owner_id = o
  where s.owner_id = o;
  if ab.id is null then
    return jsonb_build_object('available', false, 'reason', 'no_active_build');
  end if;

  ws := ((p_night - extract(dow from p_night)::integer)::timestamp + interval '12 hours') at time zone 'UTC';
  we := ws + interval '7 days';
  v_after := greatest(0, least(8, floor(extract(epoch from (now() - we)) / 604800)::integer));

  with plays as (
    select r.work_key, r.title, x.t_sort
    from lde.recordings r
    join lde.listens l on l.build_id = ab.id and l.recording_id = r.id
    join lde.observations x on x.id = l.id and x.owner_id = o
    where r.owner_id = o and r.artist_id = any(v_ids)
      and l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0
  ), per_title as (
    select p.work_key, p.title, count(*) as n from plays p group by 1, 2
  ), titles as (
    select distinct on (t.work_key) t.work_key, t.title from per_title t
    order by t.work_key, t.n desc, t.title collate "C"
  ), songs as (
    select p.work_key,
           count(*) filter (where p.t_sort < ws) as before,
           count(*) filter (where p.t_sort >= ws - v_after * interval '7 days' and p.t_sort < ws) as window_before,
           count(*) filter (where p.t_sort >= ws and p.t_sort < we) as night_week,
           count(*) filter (where p.t_sort >= we and p.t_sort < we + v_after * interval '7 days') as after,
           count(*) as total
    from plays p group by p.work_key
  ), ranked as (
    select s.*, t.title, row_number() over (order by s.total desc, s.work_key collate "C") as rn, count(*) over () as cnt
    from songs s join titles t on t.work_key = s.work_key
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'title', r.title, 'work_key', r.work_key,
           'plays_before', r.before, 'plays_window_before', r.window_before,
           'plays_night_week', r.night_week, 'plays_after', r.after) order by r.rn), '[]'::jsonb),
         coalesce(max(r.cnt), 0)
    into v_tracks, v_total
  from ranked r where r.rn <= p_limit;

  return jsonb_build_object(
    'available', true,
    'artists_matched', cardinality(v_ids),
    'night_week', (ws at time zone 'UTC')::date,
    'weeks_after', v_after,
    'tracks', v_tracks,
    'songs', v_total,
    'truncated', v_total > p_limit,
    'meta', jsonb_build_object(
      'active_build', jsonb_build_object('id', ab.id, 'completed_at', ab.completed_at),
      'basis', 'counted plays of the active build (qualified + source_asserted, flags 2 and 32 excluded), UTC weeks from Sunday 12:00',
      'note', 'Songs are grouped by work key for this read only. Whether the history before the night is complete is decided by the client from the declared source spans.'));
end $$;

do $$
declare
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  execute 'revoke all on function public.lde_artist_tracks_around(text[],date,integer) from public';
  if roles is not null then execute format('revoke all on function public.lde_artist_tracks_around(text[],date,integer) from %s', roles); end if;
  execute 'grant execute on function public.lde_artist_tracks_around(text[],date,integer) to authenticated';
end $$;

commit;
