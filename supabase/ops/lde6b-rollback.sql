-- =====================================================================
-- LDE.6b rollback: removes the weekly artist series and returns the
-- database to the LDE.5 state (tested in scripts/lde/db/weekly-series.test.mjs
-- and scripts/lde/db/deploy-rehearsal.test.mjs: the schema afterwards is
-- identical to a fresh LDE.5). Weekly rows are derived data: nothing the
-- owner imported, uploaded or decided is touched.
--
-- Projection runs: an unfinished 'p2' run cannot continue under LDE.5 (it
-- plans weekly steps), so it is dropped. A complete 'p2' run keeps serving
-- every LDE.5 read; LDE.5's start then plans a new 'p1' run when asked.
-- Run this BEFORE supabase/ops/lde5-rollback.sql when going further back.
-- =====================================================================
begin;
drop function if exists public.lde_weekly_artist_series(integer, integer);

-- Unfinished runs planned with weekly steps (their partitions included,
-- while lde._proj_tables still lists proj_week).
do $$
declare rid bigint;
begin
  for rid in select id from lde.proj_runs where status <> 'complete' and 'v' = any(plan) order by id loop
    perform lde._drop_proj_run(rid);
  end loop;
end $$;

-- The weekly rows of complete runs go with the table (every partition).
drop table if exists lde.proj_week;

-- LDE.5's original bodies (byte-identical).
create or replace function lde._proj_tables() returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select array['proj_day', 'proj_entity', 'proj_work', 'proj_album', 'proj_affinity', 'mart_wrapped']
$$;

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

drop function if exists lde._proj_step_week_verify(lde.proj_runs);
drop function if exists lde._proj_step_week(lde.proj_runs, integer);
drop function if exists lde._week_page_pairs();
drop function if exists lde._week_anchor(integer);
commit;
