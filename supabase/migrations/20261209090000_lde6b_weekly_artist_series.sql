-- =====================================================================
-- LDE.6b — Weekly artist series (Self stories, Insights and the Listening
-- Timeline from the Listening Vault)
--
-- PREPARED, NOT APPLIED. Requires LDE.5 and its follow-up 20261208130000.
-- The owner applies it only with an explicit approval
-- (docs/lde/PRODUCTION_DEPLOYMENT.md, section 10).
--
-- What it adds:
--   proj_week     per projection run: for every artist and WEEK-YEAR, the
--                 counted plays of each week as sparse arrays (week index,
--                 plays, source mask). Partitioned by run like every LDE.5
--                 projection table, dropped with its run.
--   steps         'k:YYYY' one week-year per call (bounded, resumable),
--                 'v' verification (every counted play in exactly one week;
--                 per-artist weekly sums equal the all-time rows). Both are
--                 part of the run's hash chain.
--   RPC           lde_weekly_artist_series(cursor, limit): owner-only,
--                 read-only, paginated by all-time artist rank, bounded by
--                 artists and by weeks per page.
--
-- Week basis (compatibility with the legacy public snapshot, which stores
-- Last.fm's weekly charts): a week runs from Sunday 12:00 UTC to the next
-- Sunday 12:00 UTC and is keyed by that Sunday's date (YYYY-MM-DD). Week-year
-- Y holds the weeks whose Sunday falls in Y, i.e. the event times in
-- [first Sunday of Y 12:00 UTC, first Sunday of Y+1 12:00 UTC). The event
-- time is the observation's t_sort, as everywhere in LDE.5; weeks are UTC,
-- not local (the LDE.5 local-time rules are unchanged for every other read).
--
-- Plays are the LDE.5 plays: qualified + source_asserted listens of the
-- active build, excluding confirmed duplicates and private sessions
-- excluded by the owner's setting (flags 2 and 32). Indeterminate plays are
-- never counted. Matcher m0 does not reconcile sources: the source mask of
-- every week travels with it, so a week with more than one source can be
-- flagged as possible double counting.
--
-- Projection version: new runs are 'p2' (LDE.5 runs were 'p1'). A complete
-- 'p1' run keeps serving every LDE.5 read; the weekly RPC answers
-- available = false for it until the owner projects again (a new 'p2' run
-- replaces it when complete). Production has no projection run.
--
-- Architecture (docs/lde/SELF_INTEGRATION.md, section 11): stored compact
-- rows were chosen over a live query after benchmarking both on the
-- 305,600-observation synthetic history
-- (scripts/lde/bench/weekly-series-benchmark.mjs).
--
-- Privacy and safety: the LDE.5 posture. Table in schema lde with RLS and an
-- owner policy, no grants; the RPC is SECURITY DEFINER for `authenticated`
-- only, scoped by auth.uid(), search_path pinned; internal functions are not
-- executable by API roles; no temp objects.
--
-- Rollback: supabase/ops/lde6b-rollback.sql (tested; restores the LDE.5
-- function bodies byte for byte).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- Table
-- ---------------------------------------------------------------------
create table lde.proj_week (
  run_id    bigint   not null references lde.proj_runs(id) on delete cascade,
  artist_id bigint   not null,
  wyear     smallint not null,     -- week-year: the year of the weeks' Sundays
  wk        smallint[] not null,   -- week index in the week-year (0 = first Sunday of wyear), ascending
  plays     integer[]  not null,   -- counted plays per week (> 0)
  srcs      smallint[] not null,   -- source mask per week (bit i-1 = i-th lde.source_kind)
  total     integer  not null check (total > 0),
  primary key (run_id, artist_id, wyear),
  check (cardinality(wk) > 0 and cardinality(wk) = cardinality(plays) and cardinality(wk) = cardinality(srcs))
) partition by list (run_id);

alter table lde.proj_week enable row level security;
create policy proj_week_owner on lde.proj_week as permissive for all to authenticated
  using (exists (select 1 from lde.proj_runs r where r.id = run_id and r.owner_id = (select auth.uid())))
  with check (exists (select 1 from lde.proj_runs r where r.id = run_id and r.owner_id = (select auth.uid())));
do $$
declare roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  execute 'revoke all on table lde.proj_week from public';
  if roles is not null then execute format('revoke all on table lde.proj_week from %s', roles); end if;
end $$;

-- Partitions of existing runs: none in production; a run created before
-- LDE.6b ('p1') never writes weekly rows, so it needs none.

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

-- New runs get a proj_week partition too (lde._proj_partitions and
-- lde._drop_proj_partitions iterate this list).
create or replace function lde._proj_tables() returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select array['proj_day', 'proj_entity', 'proj_work', 'proj_album', 'proj_affinity', 'mart_wrapped', 'proj_week']
$$;

-- Start of week-year Y: the first Sunday on or after 1 January Y, 12:00 UTC.
create function lde._week_anchor(p_year integer) returns timestamptz
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select ((make_date(p_year, 1, 1) + ((7 - extract(dow from make_date(p_year, 1, 1))::integer) % 7))::timestamp
          + interval '12 hours') at time zone 'UTC'
$$;

-- Most weeks (artist-week pairs) a page of lde_weekly_artist_series returns,
-- and the most artists (a page always holds at least one artist).
create function lde._week_page_pairs() returns integer
language sql immutable set search_path = pg_catalog, pg_temp as $$ select 20000 $$;

-- ---------------------------------------------------------------------
-- Steps
-- ---------------------------------------------------------------------

-- One week-year: the weekly rows of every artist with a counted play. Reads
-- the (owner_id, t_sort) index for the week-year's UTC range only.
create function lde._proj_step_week(pr lde.proj_runs, p_year integer) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_lo timestamptz := lde._week_anchor(p_year); v_hi timestamptz := lde._week_anchor(p_year + 1); v_hash text;
begin
  insert into lde.proj_week (run_id, artist_id, wyear, wk, plays, srcs, total)
  select pr.id, z.artist_id, p_year::smallint, array_agg(z.wk order by z.wk), array_agg(z.n order by z.wk),
         array_agg(z.m order by z.wk), sum(z.n)::integer
  from (
    select r.artist_id, floor(extract(epoch from (x.t_sort - v_lo)) / 604800)::smallint as wk,
           count(*)::integer as n, bit_or(l.source_mask)::smallint as m
    from lde.observations x
    join lde.listens l on l.build_id = pr.build_id and l.id = x.id
    join lde.recordings r on r.id = l.recording_id
    where x.owner_id = pr.owner_id and x.t_sort >= v_lo and x.t_sort < v_hi
      and l.qualification in ('qualified', 'source_asserted') and l.flags & 34 = 0
    group by 1, 2
  ) z
  group by z.artist_id;

  -- Hashed by natural keys (normalised artist names), never generated ids.
  select encode(pg_catalog.sha256(convert_to(coalesce(string_agg(concat_ws('|', a.norm_key, w.wyear, array_to_string(w.wk, ','),
           array_to_string(w.plays, ','), array_to_string(w.srcs, ',')), E'\n' order by a.norm_key collate "C"), ''), 'UTF8')), 'hex')
    into v_hash
  from lde.proj_week w join lde.artists a on a.id = w.artist_id
  where w.run_id = pr.id and w.wyear = p_year;
  return jsonb_build_object('hash', v_hash);
end $$;

-- Verification (after every week-year and the all-time rows): every counted
-- play of the run is in exactly one week, and every artist's weekly sum is
-- its all-time count. A mismatch fails the run (it never completes).
create function lde._proj_step_week_verify(pr lde.proj_runs) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_weekly bigint; v_days bigint; v_bad bigint; v_rows bigint; v_pairs bigint; v_artists bigint; v_cov jsonb;
begin
  select coalesce(sum(w.total), 0), count(*), coalesce(sum(cardinality(w.wk)), 0), count(distinct w.artist_id)
    into v_weekly, v_rows, v_pairs, v_artists
  from lde.proj_week w where w.run_id = pr.id;
  select coalesce(sum(d.qualified + d.source_asserted), 0) into v_days from lde.proj_day d where d.run_id = pr.id;
  select count(*) into v_bad from (
    select coalesce(e.entity_id, w.artist_id) as id
    from (select x.entity_id, x.qualified + x.source_asserted as plays from lde.proj_entity x
          where x.run_id = pr.id and x.year = 0 and x.kind = 1 and x.qualified + x.source_asserted > 0) e
    full join (select y.artist_id, sum(y.total) as plays from lde.proj_week y where y.run_id = pr.id group by y.artist_id) w
      on w.artist_id = e.entity_id
    where e.plays is distinct from w.plays) z;
  if v_weekly <> v_days or v_bad <> 0 then
    return jsonb_build_object('failure', 'invariant_weekly', 'detail', jsonb_build_object(
      'weekly_plays', v_weekly, 'plays', v_days, 'artists_mismatched', v_bad));
  end if;
  -- Declared coverage of the batches IN THIS BUILD, frozen into the run (a
  -- batch committed after the build, or rolled back since, never confirms
  -- anything about this run). Natural keys only (no batch ids), so the hash
  -- stays independent of import order. Only 'complete' periods can confirm
  -- silence; 'partial' and 'unknown' (an observed range) never do.
  select coalesce(jsonb_agg(jsonb_build_object('source', c.source_kind::text,
           'from', lower(c.period), 'to', upper(c.period),
           'from_inclusive', lower_inc(c.period), 'to_inclusive', upper_inc(c.period),
           'completeness', c.completeness, 'basis', c.basis)
         order by c.source_kind::text, lower(c.period), upper(c.period), c.completeness, c.basis), '[]'::jsonb)
    into v_cov
  from lde.coverage c join lde.builds b on b.id = pr.build_id
  where c.owner_id = pr.owner_id and c.batch_id = any(b.batch_ids);
  update lde.proj_runs set metrics = metrics || jsonb_build_object('week_coverage', v_cov) where id = pr.id;
  execute format('analyze lde.%I', 'proj_week_r' || pr.id);   -- planner statistics for the paged reads
  return jsonb_build_object('hash', concat_ws(':', 'weekly', v_weekly, v_rows, v_pairs, v_artists,
    encode(pg_catalog.sha256(convert_to(v_cov::text, 'UTF8')), 'hex')));
end $$;

-- ---------------------------------------------------------------------
-- LDE.5 RPCs extended (bodies otherwise unchanged; the rollback restores
-- the LDE.5 text): new runs are 'p2' and plan the weekly steps.
-- ---------------------------------------------------------------------
create or replace function public.lde_projection_start(p_timezone text) returns jsonb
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

  select * into pr from lde.proj_runs r where r.owner_id = o and r.build_id = b.id and r.timezone = p_timezone and r.version = 'p2'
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
         || array(select 'k:' || yy from unnest(v_years) as yy order by yy)   -- LDE.6b: weekly artist series
         || array['v', 'f'];

  insert into lde.proj_runs (owner_id, build_id, timezone, version, plan, metrics)
  values (o, b.id, p_timezone, 'p2', v_plan, jsonb_build_object('estimate', jsonb_build_object(
    'database_mb', cap -> 'database_mb', 'run_mb', round(est / 1048576.0, 3), 'stop_mb', cap -> 'stop_mb')))
  returning id into rid;
  perform lde._proj_partitions(rid);
  perform lde._audit(o, 'projection_start', rid, jsonb_build_object('build_id', b.id, 'steps', cardinality(v_plan)));
  return jsonb_build_object('run_id', rid, 'noop', false, 'resumed', false, 'status', 'building', 'steps_done', 0,
                            'steps_total', cardinality(v_plan), 'estimate', jsonb_build_object('run_mb', round(est / 1048576.0, 3)));
end $$;

create or replace function public.lde_projection_step(p_run bigint) returns jsonb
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
    when 'k' then lde._proj_step_week(pr, substr(v_step, 3)::integer)
    when 'v' then lde._proj_step_week_verify(pr)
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

-- ---------------------------------------------------------------------
-- Read RPC
-- ---------------------------------------------------------------------

-- Weekly per-artist series of the active build's latest complete run,
-- paginated by all-time artist rank (the order of lde_top: plays, measured
-- time, normalised name). p_cursor is the number of artists already read
-- (0 for the first page); next_cursor is null on the last page. A page
-- holds at most p_limit artists (1-500) and stops before lde._week_page_pairs()
-- weeks (always at least one artist). Each artist's weeks are complete for
-- the run: an artist is never split across pages.
create function public.lde_weekly_artist_series(p_cursor integer default 0, p_limit integer default 200) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  pr lde.proj_runs;
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 500));
  v_max integer := lde._week_page_pairs();
  v_total integer;
  v_page jsonb;
  v_returned integer;
  v_pairs bigint;
  v_years jsonb;
  v_first date; v_last date;
begin
  if p_cursor is null or p_cursor < 0 then raise exception 'lde_bad_cursor' using errcode = '22023'; end if;
  pr := lde._proj_ready(o);
  if not ('v' = any(pr.plan)) then
    -- Projected before LDE.6b: no weekly rows. Never read as zero weeks.
    return jsonb_build_object('available', false, 'reason', 'weekly_not_projected',
      'note', 'This projection has no weekly series: project again to add it.', 'meta', lde._proj_meta(pr));
  end if;

  select count(*) into v_total from lde.proj_entity e
  where e.run_id = pr.id and e.year = 0 and e.kind = 1 and e.qualified + e.source_asserted > 0;
  if p_cursor > v_total then raise exception 'lde_bad_cursor' using errcode = '22023'; end if;

  with ranked as (
    select e.entity_id, a.norm_key, a.display_name, e.qualified + e.source_asserted as plays,
           row_number() over (order by (e.qualified + e.source_asserted) desc, e.ms_measured desc, a.norm_key collate "C") as rn
    from lde.proj_entity e join lde.artists a on a.id = e.entity_id
    where e.run_id = pr.id and e.year = 0 and e.kind = 1 and e.qualified + e.source_asserted > 0
  ), cand as materialized (
    select r.* from ranked r where r.rn > p_cursor and r.rn <= p_cursor + v_limit
  ), pc as (
    -- Weeks per candidate artist: one grouped pass, bounded by the run's partition.
    select w.artist_id, sum(cardinality(w.wk))::bigint as pairs
    from lde.proj_week w where w.run_id = pr.id and w.artist_id in (select c.entity_id from cand c)
    group by w.artist_id
  ), cum as (
    select c.*, coalesce(pc.pairs, 0) as pairs, sum(coalesce(pc.pairs, 0)) over (order by c.rn) as upto
    from cand c left join pc on pc.artist_id = c.entity_id
  ), pick as materialized (
    -- The running sum only grows, so the artists that fit are a prefix of
    -- the ranks; the first artist always fits (a page is never empty).
    select * from cum where cum.rn = p_cursor + 1 or cum.upto <= v_max
  ), wj as (
    select w.artist_id, jsonb_agg(jsonb_build_array(w.wyear, w.wk, w.plays, w.srcs) order by w.wyear) as weeks
    from lde.proj_week w where w.run_id = pr.id and w.artist_id in (select p.entity_id from pick p)
    group by w.artist_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'rank', p.rn, 'key', p.norm_key, 'name', p.display_name, 'plays', p.plays,
           'weeks', coalesce(wj.weeks, '[]'::jsonb))
         order by p.rn), '[]'::jsonb),
         count(*), coalesce(sum(p.pairs), 0)
    into v_page, v_returned, v_pairs
  from pick p left join wj on wj.artist_id = p.entity_id;

  select jsonb_object_agg(y::text, to_char(lde._week_anchor(y) at time zone 'UTC', 'YYYY-MM-DD') order by y) into v_years
  from (select substr(s, 3)::integer as y from unnest(pr.plan) s where s like 'k:%') z;
  select min((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[1]),
         max((lde._week_anchor(w.wyear) at time zone 'UTC')::date + 7 * w.wk[cardinality(w.wk)])
    into v_first, v_last
  from lde.proj_week w where w.run_id = pr.id;

  return jsonb_build_object(
    'available', true,
    'week_basis', jsonb_build_object(
      'start', 'Sunday 12:00 UTC', 'end', 'next Sunday 12:00 UTC (exclusive)', 'key', 'the Sunday''s date, YYYY-MM-DD',
      'week_year', 'the year of the week''s Sunday; week index i of week-year Y starts at week_years[Y] + 7 i days',
      'event_time', 'observation t_sort (estimated start, else the source''s timestamp), UTC',
      'compatibility', 'the weeks of the legacy public snapshot (Last.fm weekly charts)'),
    'week_years', coalesce(v_years, '{}'::jsonb),
    'first_week', v_first, 'last_week', v_last,
    'source_bits', (select jsonb_agg(e.s::text order by e.i) from unnest(enum_range(null::lde.source_kind)) with ordinality as e(s, i)),
    'entities', v_total, 'cursor', p_cursor, 'limit', v_limit, 'max_pairs', v_max,
    'returned', v_returned, 'pairs', v_pairs,
    'next_cursor', case when p_cursor + v_returned < v_total then p_cursor + v_returned end,
    'artists', v_page,
    -- The declared coverage of this run's build, frozen when it was projected.
    'coverage', coalesce(pr.metrics -> 'week_coverage', '[]'::jsonb),
    'meta', lde._proj_meta(pr) || jsonb_build_object('weekly_note',
      'Weeks with no entry for an artist had no counted play by that artist in this run. That is silence only where coverage declares the period complete: an observed range (completeness unknown) or a partial period is not proof that nothing was played. Artists on later pages are not absent: read until next_cursor is null.'));
end $$;

-- ---------------------------------------------------------------------
-- Grants: internal functions not executable by API roles; the RPC for
-- `authenticated` only.
-- ---------------------------------------------------------------------
do $$
declare
  f text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach f in array array['lde._week_anchor(integer)', 'lde._week_page_pairs()', 'lde._proj_step_week(lde.proj_runs,integer)',
                           'lde._proj_step_week_verify(lde.proj_runs)'] loop
    execute format('revoke all on function %s from public', f);
    if roles is not null then execute format('revoke all on function %s from %s', f, roles); end if;
  end loop;
  execute 'revoke all on function public.lde_weekly_artist_series(integer,integer) from public';
  if roles is not null then execute format('revoke all on function public.lde_weekly_artist_series(integer,integer) from %s', roles); end if;
  execute 'grant execute on function public.lde_weekly_artist_series(integer,integer) to authenticated';
end $$;

commit;
