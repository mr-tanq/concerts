-- =====================================================================
-- LDE.5 follow-up — bounded plan for lde_coverage_report
--
-- PREPARED, NOT APPLIED. Apply right after
-- 20261208120000_lde5_projections.sql (or any time after it). It only
-- replaces two function bodies (create or replace: same signatures, owner,
-- grants and settings), so it applies the same whether or not LDE.5 is
-- already applied and whether or not projection runs exist. No table,
-- type, grant or data changes. lde5-rollback.sql still removes everything.
--
-- Root cause (post-merge CI, PostgreSQL 16, 305,600 synthetic
-- observations): lde_coverage_report ran correlated subqueries per source
-- (gap months against the materialised day rows, and a count of every raw
-- observation of the source). The planner estimated 200 groups for the
-- GROUP BY over a CTE, multiplied the subplan costs and reached a total
-- cost of about 2.8 million: far above jit_above_cost (100,000) and the
-- inline and optimise thresholds (500,000). With JIT enabled, compiling 66
-- functions took about 0.56 s of a 0.75 s call locally, and more than 8 s
-- on a cold CI runner, so the call hit the statement timeout. The real
-- work was about 0.18 s, most of it the observation scan, which also grew
-- with the raw history on every read. (Production runs with jit = off, so
-- this exact failure needs JIT; the inflated cost and the per-read scan of
-- raw observations are wrong everywhere.)
--
-- Fix:
--   * lde_coverage_report folds the run's day rows once per (source,
--     local month) and loops over the few sources; gap months come from the
--     month array of each source, so every statement is small and planned
--     with real statistics (the cleanup step analyses the run's partitions);
--   * raw observation counts are computed once, by the finalize step, and
--     kept in the run's metrics; a run completed before this migration falls
--     back to the old per-source count;
--   * results are identical (scale test: every field against a SQL oracle,
--     and against the previous function body).
-- =====================================================================

begin;

create or replace function lde._proj_step_finalize(pr lde.proj_runs) returns jsonb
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

  -- Raw observation counts per source and content kind of the build's
  -- batches, for lde_coverage_report (counted once here, never per read).
  -- Not part of the hash: they describe the input, not the projection.
  update lde.proj_runs r set metrics = r.metrics || jsonb_build_object('observations', (
    select coalesce(jsonb_object_agg(y.sk, y.c), '{}'::jsonb) from (
      select z.source_kind::text as sk, jsonb_object_agg(z.content::text, z.n) as c from (
        select x.source_kind, x.content, count(*) as n from lde.observations x
        where x.owner_id = pr.owner_id and x.batch_id = any((select b.batch_ids from lde.builds b where b.id = pr.build_id)::bigint[])
        group by x.source_kind, x.content) z
      group by z.source_kind) y))
  where r.id = pr.id;

  return jsonb_build_object('hash', v_hash, 'totals', v_totals);
end $$;

-- Coverage, provenance and gaps per source, from the run's day rows.
create or replace function public.lde_coverage_report() returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  pr lde.proj_runs;
  b lde.builds;
  s record;
  v_sources jsonb := '{}'::jsonb;
  v_obs jsonb;
  v_cov jsonb;
  v_gaps jsonb;
begin
  pr := lde._proj_ready(o);
  select * into b from lde.builds x where x.id = pr.build_id;

  -- One pass over the run's day rows: per source and local month, then per
  -- source (a few rows each way).
  for s in
    with sm as (
      select d.source_kind, date_trunc('month', d.local_day::timestamp)::date as m,
             min(d.local_day) as fd, max(d.local_day) as ld,
             sum(d.qualified) as q, sum(d.source_asserted) as sa, sum(d.indeterminate) as ind, sum(d.not_qualified) as nq,
             sum(d.excluded_private) as xp, sum(d.excluded_duplicate) as xd, sum(d.ms_measured) as ms,
             sum(d.listens_ms_known) as mk, sum(d.listens_ms_unknown) as mu, sum(d.start_estimated) as se, sum(d.device_offset) as dof
      from lde.proj_day d where d.run_id = pr.id
      group by d.source_kind, date_trunc('month', d.local_day::timestamp)
    )
    select sm.source_kind, min(sm.fd) as first_day, max(sm.ld) as last_day,
           sum(sm.q) as q, sum(sm.sa) as sa, sum(sm.ind) as ind, sum(sm.nq) as nq, sum(sm.xp) as xp, sum(sm.xd) as xd,
           sum(sm.ms) as ms, sum(sm.mk) as mk, sum(sm.mu) as mu, sum(sm.se) as se, sum(sm.dof) as dof,
           count(*) as months, array_agg(sm.m order by sm.m) as ms_list
    from sm group by sm.source_kind order by sm.source_kind
  loop
    -- Months without any listen from the source between its first and last
    -- listen: reported, never filled in.
    select coalesce(jsonb_agg(to_char(g.m, 'YYYY-MM') order by g.m), '[]'::jsonb) into v_gaps
    from generate_series(s.ms_list[1]::timestamp, s.ms_list[cardinality(s.ms_list)]::timestamp, interval '1 month') as g(m)
    where g.m::date <> all(s.ms_list);

    v_obs := pr.metrics -> 'observations' -> (s.source_kind::text);
    if v_obs is null then
      -- A run completed before observation counts were recorded.
      select coalesce(jsonb_object_agg(c.content::text, c.n), '{}'::jsonb) into v_obs from (
        select x.content, count(*) as n from lde.observations x
        where x.owner_id = o and x.source_kind = s.source_kind and x.batch_id = any(b.batch_ids)
        group by x.content) c;
    end if;

    select coalesce(jsonb_agg(jsonb_build_object('batch_id', c.batch_id, 'from', lower(c.period), 'to', upper(c.period),
                                                 'completeness', c.completeness, 'basis', c.basis) order by c.batch_id), '[]'::jsonb)
      into v_cov
    from lde.coverage c where c.owner_id = o and c.source_kind = s.source_kind;

    v_sources := v_sources || jsonb_build_object(s.source_kind::text, jsonb_build_object(
      'first_day', s.first_day, 'last_day', s.last_day, 'months_with_listens', s.months, 'gap_months', v_gaps,
      'plays', s.q + s.sa, 'qualified', s.q, 'source_asserted', s.sa, 'indeterminate', s.ind, 'not_qualified', s.nq,
      'excluded', jsonb_build_object('private_session', s.xp, 'duplicate_confirmed', s.xd),
      'listening_ms_measured', s.ms, 'listens_measured', s.mk, 'listens_unmeasured', s.mu,
      'share_measured', case when s.mk + s.mu > 0 then round(s.mk::numeric / (s.mk + s.mu), 4) end,
      'start_estimated', s.se, 'local_time_from_device_offset', s.dof,
      'observations', v_obs,
      'declared_coverage', v_cov));
  end loop;

  return jsonb_build_object(
    'sources', v_sources,
    'months_with_multiple_sources', lde._proj_overlap_months(pr.id, null, null),
    'totals', pr.metrics -> 'totals',
    'unresolved_music_observations', b.metrics -> 'unresolved_music_observations',
    'non_music_observations', b.metrics -> 'non_music_observations',
    'notes', jsonb_build_array(
      'gap_months are months without any listen from that source between its first and last listen; they are reported, never filled in.',
      'observations are raw source records (all content kinds); plays and listens come from the active build.',
      'Companion plays cannot detect private sessions; their private_session is unknown.'))
    || jsonb_build_object('meta', lde._proj_meta(pr));
end $$;

commit;
