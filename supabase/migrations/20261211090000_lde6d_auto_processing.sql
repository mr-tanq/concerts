-- =====================================================================
-- LDE.6d — Automatic canonical rebuild and projection refresh
--
-- PREPARED, NOT APPLIED. Requires LDE.6c (20261210090000). The owner
-- applies it only with an explicit approval
-- (docs/lde/PRODUCTION_DEPLOYMENT.md, section 13). Applying it changes
-- nothing that runs: processing needs BOTH a scheduled job
-- (supabase/ops/lde-auto-schedule.sql, pg_cron) AND the owner's switch
-- (lde_auto_configure, off by default).
--
-- What it does, entirely inside Postgres (no browser, no phone, no GitHub
-- Actions, no external service): when newly committed observations (or a
-- decision or setting) make the active build stale, it rebuilds the
-- canonical listens and re-projects them with the EXISTING engine, and
-- only then swaps them in, together.
--
--   idle ──due──▶ building ──▶ projecting ──▶ swapping ──▶ cleanup ──▶ idle
--
--   building     lde_build_start('blue_green') + lde_build_step: the LDE.1b
--                engine, unchanged. Never 'replace' mode: the active build
--                is never retired before its replacement is ready. If a
--                blue/green rebuild would reach the capacity stop, the
--                processing waits (status 'capacity') instead.
--   projecting   a STAGED projection run of the new, not yet active build:
--                the LDE.5/6b plan and step functions, unchanged, driven
--                by lde._auto_proj_start/_auto_proj_step. Tested to give
--                the same projection hash as a normal run.
--   swapping     ONE transaction: lde_build_activate (fingerprint and
--                invariant checks, unchanged) makes the new build active;
--                the staged run, complete, is then the one every read
--                serves; other runs are dropped. Until this commit, every
--                read keeps serving the previous build and its projection.
--   cleanup      frees the previous build (lde_build_gc's partition drops,
--                without its identity sweep: see lde._auto_free_builds).
--
-- Batching: work starts only when the inputs changed (build fingerprint),
-- the newest committed batch is at least quiet_minutes old (uploads have
-- settled) and the last automatic rebuild is at least min_interval_minutes
-- old. While a phone keeps uploading, the quiet period could never pass:
-- once the oldest unprocessed batch is max_wait_minutes old, processing
-- starts anyway (min_interval_minutes still applies). A change during staging makes activation refuse (input changed);
-- the next run starts again from the current inputs.
--
-- Execution: lde.auto_tick(budget_ms), a PROCEDURE called by pg_cron.
-- It commits after every unit of work (one build window, one projection
-- step, the swap, the cleanup), so the owner lock that Companion uploads
-- also take is held for one bounded step at a time, never for a tick, and
-- a stopped tick loses at most one unit. A session advisory lock lets only
-- one tick run at a time. Errors are recorded per owner (code only) with
-- exponential backoff; after 8 consecutive failures processing halts for
-- that owner until the owner re-enables it.
--
-- Owner identity: the engine's RPCs take the owner from auth.uid(). The
-- tick runs them for one owner at a time with that owner's id set as the
-- transaction-local JWT subject, and clears it at once. The tick and its
-- helpers are not executable by any API role.
--
-- Privacy: status and log hold ids, counts, phases, durations and error
-- codes only, never listening data. Tables in schema lde with RLS, an
-- owner policy and no grants, like every vault table.
--
-- Rollback: supabase/ops/lde6d-rollback.sql (tested).
-- =====================================================================
begin;

create table lde.auto_config (
  owner_id             uuid primary key references auth.users(id) on delete cascade,
  enabled              boolean not null default false,
  timezone             text,
  quiet_minutes        integer not null default 15 check (quiet_minutes between 0 and 1440),
  min_interval_minutes integer not null default 60 check (min_interval_minutes between 0 and 1440),
  max_wait_minutes integer not null default 240 check (max_wait_minutes between 0 and 2880),
  updated_at           timestamptz not null default now()
);

create table lde.auto_state (
  owner_id             uuid primary key references auth.users(id) on delete cascade,
  phase                text not null default 'idle' check (phase in ('idle', 'building', 'projecting', 'swapping', 'cleanup')),
  build_id             bigint,          -- the staged build (no FK: builds are freed by GC)
  run_id               bigint,          -- the staged projection run
  started_at           timestamptz,
  units                integer not null default 0,
  consecutive_failures integer not null default 0,
  halted               boolean not null default false,
  last_error           text,            -- an error code, never a message with data
  next_attempt_at      timestamptz,
  last_success_at      timestamptz,
  last_success_build_id bigint,
  last_success_run_id  bigint,
  last_duration_ms     integer,
  last_tick_at         timestamptz
);

create table lde.auto_log (
  id        bigint generated always as identity primary key,
  owner_id  uuid not null references auth.users(id) on delete cascade,
  at        timestamptz not null default now(),
  action    text not null check (length(action) <= 40),
  build_id  bigint,
  run_id    bigint,
  ms        integer,
  code      text check (code is null or length(code) <= 60)
);
create index auto_log_owner on lde.auto_log (owner_id, id);

do $$
declare
  t text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach t in array array['auto_config', 'auto_state', 'auto_log'] loop
    execute format('alter table lde.%I enable row level security', t);
    execute format('create policy %I on lde.%I as permissive for all to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()))', t || '_owner', t);
    execute format('revoke all on table lde.%I from public', t);
    if roles is not null then execute format('revoke all on table lde.%I from %s', t, roles); end if;
  end loop;
  if roles is not null then execute format('revoke all on sequence lde.auto_log_id_seq from %s', roles); end if;
end $$;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------

-- Run the engine's RPCs as one owner, in this transaction only.
create function lde._auto_as(o uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  select pg_catalog.set_config('request.jwt.claims', case when o is null then '' else pg_catalog.json_build_object('sub', o, 'role', 'authenticated')::text end, true),
         pg_catalog.set_config('request.jwt.claim.sub', coalesce(o::text, ''), true);
$$;

create function lde._auto_log(o uuid, p_action text, p_build bigint, p_run bigint, p_ms integer, p_code text) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  insert into lde.auto_log (owner_id, action, build_id, run_id, ms, code) values (o, p_action, p_build, p_run, p_ms, p_code);
  -- Keep the last 200 entries per owner.
  delete from lde.auto_log l where l.owner_id = o and l.id <= (
    select l2.id from lde.auto_log l2 where l2.owner_id = o order by l2.id desc offset 200 limit 1);
$$;

-- The projection version the swap must produce (LDE.6b: 'p2').
create function lde._auto_proj_version() returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$ select 'p2' $$;

-- What the processing would do for an owner now, or null (nothing due).
--   'rebuild'  the inputs differ from the active build and batching allows it
--   'project'  the active build is current but has no complete run in the
--              configured time zone
create function lde._auto_due(o uuid) returns text
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  c lde.auto_config;
  s lde.auto_state;
  ab lde.builds;
  newest timestamptz;
begin
  select * into c from lde.auto_config where owner_id = o;
  if not found or not c.enabled or c.timezone is null then return null; end if;
  select * into s from lde.auto_state where owner_id = o;
  if found and (s.halted or s.phase <> 'idle' or coalesce(s.next_attempt_at, '-infinity') > now()) then return null; end if;
  if exists (select 1 from lde.import_batches where owner_id = o and status in ('staging', 'rolling_back')) then return null; end if;
  select b.* into ab from lde.builds b join lde.owner_state st on st.active_build_id = b.id where st.owner_id = o;
  if ab.id is null or ab.input_fingerprint <> lde._fingerprint(o, 'm0', 'q1') then
    if not exists (select 1 from lde.import_batches where owner_id = o and status = 'committed') then return null; end if;
    select max(coalesce(committed_at, created_at)) into newest from lde.import_batches where owner_id = o and status = 'committed';
    if newest > now() - make_interval(mins => c.quiet_minutes)
       and (select min(coalesce(ib.committed_at, ib.created_at)) from lde.import_batches ib
            where ib.owner_id = o and ib.status = 'committed' and (ab.id is null or not (ib.id = any(ab.batch_ids))))
           > now() - make_interval(mins => c.max_wait_minutes) then
      return null;
    end if;
    if ab.id is not null and s.last_success_at is not null and s.last_success_at > now() - make_interval(mins => c.min_interval_minutes) then return null; end if;
    return 'rebuild';
  end if;
  if not exists (select 1 from lde.proj_runs r where r.owner_id = o and r.build_id = ab.id and r.status = 'complete'
                   and r.timezone = c.timezone and r.version = lde._auto_proj_version()) then
    return 'project';
  end if;
  return null;
end $$;

-- A STAGED projection run of a build that may not be active yet. The plan
-- is exactly lde_projection_start's (LDE.6b, version 'p2'); unlike it, the
-- run is not tied to the active build, and nothing serving is dropped.
create function lde._auto_proj_start(o uuid, b lde.builds, p_timezone text) returns lde.proj_runs
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  pr lde.proj_runs;
  v_months date[];
  v_years integer[];
  v_plan text[];
  cap jsonb;
  v_listens bigint;
  est bigint;
  x record;
begin
  perform lde._lock(o);
  select * into pr from lde.proj_runs r where r.owner_id = o and r.build_id = b.id and r.timezone = p_timezone
    and r.version = lde._auto_proj_version() and r.status in ('building', 'complete') order by r.id desc limit 1;
  if found then return pr; end if;

  perform lde._require_capacity();
  cap := lde._capacity();
  -- The projection invariants compare against builds.metrics.listens, which
  -- lde_build_activate normally writes. For a staged (not yet active) build,
  -- record the stored listen count now. Activation re-checks that same count
  -- against the per-window counters and overwrites the key with its own
  -- value, so a disagreement fails activation instead of serving stale data.
  if b.status = 'building' then
    select count(*) into v_listens from lde.listens where build_id = b.id;
    update lde.builds set metrics = metrics || jsonb_build_object('listens', v_listens) where id = b.id
    returning * into b;
  end if;
  v_listens := coalesce((b.metrics ->> 'listens')::bigint, 0);
  est := ceil(v_listens * lde._proj_bytes_per_listen() * 1.1) + 1048576;
  if (cap ->> 'database_bytes')::bigint + est >= (cap ->> 'stop_mb')::numeric * 1048576 then
    raise exception 'lde_capacity_projected_stop' using errcode = '53400';
  end if;
  -- Unfinished runs are useless now (another build or time zone): free them.
  -- Complete runs stay: one of them is what every read serves until the swap.
  for x in select r.id from lde.proj_runs r where r.owner_id = o and r.status <> 'complete' order by r.id loop
    perform lde._drop_proj_run(x.id);
  end loop;

  select coalesce(array_agg(m order by m), '{}') into v_months from (
    select distinct (w + v.d * interval '1 month')::date as m from unnest(b.windows) as w, (values (-1), (0), (1)) as v(d)) z;
  select coalesce(array_agg(yy order by yy), '{}') into v_years from (
    select distinct extract(year from m)::integer as yy from unnest(v_months) as m) z;
  v_plan := array(select 'm:' || to_char(m, 'YYYY-MM-DD') from unnest(v_months) as m order by m)
         || array(select 'y:' || yy from unnest(v_years) as yy order by yy)
         || array['a:1', 'a:2', 'a:3', 'c']
         || array(select 'w:' || yy from unnest(v_years) as yy order by yy)
         || array(select 'k:' || yy from unnest(v_years) as yy order by yy)
         || array['v', 'f'];

  insert into lde.proj_runs (owner_id, build_id, timezone, version, plan, metrics)
  values (o, b.id, p_timezone, lde._auto_proj_version(), v_plan, jsonb_build_object('staged', true, 'estimate', jsonb_build_object(
    'database_mb', cap -> 'database_mb', 'run_mb', round(est / 1048576.0, 3), 'stop_mb', cap -> 'stop_mb')))
  returning * into pr;
  perform lde._proj_partitions(pr.id);
  perform lde._audit(o, 'projection_start', pr.id, jsonb_build_object('build_id', b.id, 'steps', cardinality(v_plan), 'staged', true));
  return pr;
end $$;

-- One step of a staged run: lde_projection_step's dispatcher and
-- bookkeeping, without its "active build" requirement and without
-- dropping the run that is still being served (the swap does that).
create function lde._auto_proj_step(p_run bigint) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  pr lde.proj_runs;
  v_step text;
  res jsonb;
  v_hashes jsonb;
  v_final text;
begin
  select * into pr from lde.proj_runs where id = p_run for update;
  if not found then return jsonb_build_object('missing', true); end if;
  perform lde._lock(pr.owner_id);
  if pr.status = 'complete' then return jsonb_build_object('done', true); end if;
  if pr.status <> 'building' then return jsonb_build_object('failed', true, 'failure', pr.metrics -> 'failure'); end if;
  if lde._capacity() ->> 'status' = 'critical' then raise exception 'lde_capacity_critical' using errcode = '53400'; end if;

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
    perform lde._audit(pr.owner_id, 'projection_failed', pr.id, res -> 'detail');
    return jsonb_build_object('failed', true, 'failure', res -> 'failure');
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
    return jsonb_build_object('done', false, 'steps_done', pr.steps_done + 1, 'steps_total', cardinality(pr.plan));
  end if;

  select encode(pg_catalog.sha256(convert_to(string_agg(h, ',' order by i), 'UTF8')), 'hex') into v_final
  from jsonb_array_elements_text(v_hashes) with ordinality as w(h, i);
  update lde.proj_runs set status = 'complete', completed_at = now(),
    metrics = (metrics - 'step_hashes') || jsonb_build_object('projection_hash', v_final, 'totals', res -> 'totals')
  where id = pr.id;
  update lde.proj_runs set metrics = metrics || jsonb_build_object('bytes', lde._proj_bytes(pr.id)) where id = pr.id;
  perform lde._audit(pr.owner_id, 'projection_complete', pr.id, jsonb_build_object('steps', cardinality(pr.plan), 'staged', true));
  return jsonb_build_object('done', true, 'steps_done', cardinality(pr.plan), 'steps_total', cardinality(pr.plan));
end $$;

-- Back to idle; the staged build and run are left for the engine's own
-- rules (an unfinished build is resumed or superseded by the next start;
-- unfinished runs are dropped by the next projection start; failed builds
-- and their runs are freed by GC).
create function lde._auto_reset(o uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  update lde.auto_state set phase = 'idle', build_id = null, run_id = null, started_at = null, units = 0 where owner_id = o;
$$;

-- Free this owner's retired and failed builds (and their projection runs):
-- lde_build_gc without its identity sweep. Each build is a DROP of its
-- partitions, milliseconds at any size. The sweep (lde._gc_identity) is
-- left to the manual paths that create orphans (import rollback, delete),
-- which already run it: deleting orphan source tracks checks
-- lde.observations per row through an unindexed foreign key, measured at
-- 48 s for 3,000 orphans at 305,600 observations, far too long to hold the
-- owner lock that Companion uploads take. Orphan identity rows change no
-- statistic.
create function lde._auto_free_builds(o uuid) returns integer
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare bid bigint; n integer := 0;
begin
  perform lde._lock(o);
  for bid in select id from lde.builds where owner_id = o and status in ('retired', 'failed') order by id loop
    perform lde._drop_build_partitions(bid);
    delete from lde.builds where id = bid;
    n := n + 1;
  end loop;
  return n;
end $$;

-- Record a failure: backoff 5 min * 2^n (capacity: 6 h), capped at 6 h;
-- halted after 8 consecutive failures (the owner re-enables to resume).
create function lde._auto_fail(o uuid, p_code text) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  update lde.auto_state set
    consecutive_failures = consecutive_failures + 1,
    last_error = p_code,
    halted = consecutive_failures + 1 >= 8,
    next_attempt_at = now() + least(interval '6 hours',
      case when p_code like 'lde_capacity%' then interval '6 hours'
           else interval '5 minutes' * power(2, least(consecutive_failures, 10)) end)
  where owner_id = o;
$$;

-- ONE bounded unit of work for one owner, in the caller's transaction.
-- Never raises: a failure is recorded (code only) with backoff.
create function lde._auto_work(o uuid) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  c lde.auto_config;
  s lde.auto_state;
  b lde.builds;
  pr lde.proj_runs;
  r jsonb;
  due text;
  act text := null;
  t0 timestamptz := clock_timestamp();
  code text;
  ab bigint;
begin
  select * into c from lde.auto_config where owner_id = o;
  insert into lde.auto_state (owner_id) values (o) on conflict (owner_id) do nothing;
  select * into s from lde.auto_state where owner_id = o for update;
  if not c.enabled or s.halted or c.timezone is null then return jsonb_build_object('did', false); end if;
  update lde.auto_state set last_tick_at = now() where owner_id = o;

  begin
    if s.phase = 'idle' then
      due := lde._auto_due(o);
      if due is null then return jsonb_build_object('did', false); end if;
      if due = 'project' then
        select b2.* into b from lde.builds b2 join lde.owner_state st on st.active_build_id = b2.id where st.owner_id = o;
        pr := lde._auto_proj_start(o, b, c.timezone);
        update lde.auto_state set phase = 'projecting', build_id = b.id, run_id = pr.id, started_at = now(), units = 1 where owner_id = o;
        act := 'projection_started';
      else
        perform lde._auto_as(o);
        r := public.lde_build_start('blue_green');
        perform lde._auto_as(null);
        if (r ->> 'noop')::boolean then
          act := 'noop';
        else
          update lde.auto_state set phase = 'building', build_id = (r ->> 'build_id')::bigint, run_id = null,
                 started_at = now(), units = 1 where owner_id = o;
          act := case when (r ->> 'resumed')::boolean then 'build_resumed' else 'build_started' end;
        end if;
      end if;

    elsif s.phase = 'building' then
      select * into b from lde.builds where id = s.build_id and owner_id = o;
      if not found or b.status <> 'building' then
        perform lde._auto_reset(o);
        act := 'build_lost';
        if found and b.status = 'failed' then
          code := coalesce('lde_build_' || (b.metrics ->> 'failure'), 'lde_build_failed');
          perform lde._auto_fail(o, code);
          act := 'failure';
        end if;
      elsif b.windows_done >= cardinality(b.windows) then
        pr := lde._auto_proj_start(o, b, c.timezone);
        update lde.auto_state set phase = 'projecting', run_id = pr.id, units = units + 1 where owner_id = o;
        act := 'projection_started';
      else
        perform lde._auto_as(o);
        r := public.lde_build_step(b.id);
        perform lde._auto_as(null);
        update lde.auto_state set units = units + 1 where owner_id = o;
        act := 'step';
      end if;

    elsif s.phase = 'projecting' then
      r := lde._auto_proj_step(s.run_id);
      if r ? 'missing' then
        perform lde._auto_reset(o);
        act := 'projection_lost';
      elsif (r ->> 'failed')::boolean then
        -- An invariant or step failure is deterministic for these inputs:
        -- back off instead of rebuilding in a loop.
        perform lde._auto_reset(o);
        code := 'lde_projection_' || coalesce(r ->> 'failure', 'failed');
        perform lde._auto_fail(o, code);
        act := 'failure';
      elsif (r ->> 'done')::boolean then
        update lde.auto_state set phase = 'swapping', units = units + 1 where owner_id = o;
        act := 'projection_complete';
      else
        update lde.auto_state set units = units + 1 where owner_id = o;
        act := 'step';
      end if;

    elsif s.phase = 'swapping' then
      select * into pr from lde.proj_runs where id = s.run_id and owner_id = o;
      select * into b from lde.builds where id = s.build_id and owner_id = o;
      if pr.id is null or pr.status <> 'complete' or b.id is null then
        perform lde._auto_reset(o);
        act := 'swap_lost';
      else
        select active_build_id into ab from lde.owner_state where owner_id = o;
        if ab is distinct from b.id then
          -- Refuses if the inputs changed while staging (lde_build_input_changed).
          perform lde._auto_as(o);
          r := public.lde_build_activate(b.id);
          perform lde._auto_as(null);
        end if;
        -- The staged run now serves (complete, of the active build); every
        -- other run goes, as at the end of a normal projection.
        perform lde._drop_proj_run(x.id) from lde.proj_runs x where x.owner_id = o and x.id <> pr.id;
        update lde.auto_state set phase = 'cleanup', units = units + 1, consecutive_failures = 0, last_error = null,
               next_attempt_at = null, last_success_at = now(), last_success_build_id = b.id, last_success_run_id = pr.id,
               last_duration_ms = (extract(epoch from (now() - started_at)) * 1000)::integer
         where owner_id = o;
        act := 'swapped';
      end if;

    else -- cleanup
      perform lde._auto_free_builds(o);
      perform lde._auto_reset(o);
      act := 'cleanup_done';
    end if;

  exception when others then
    perform lde._auto_as(null);
    code := case when sqlerrm ~ '^lde_[a-z_]+$' then sqlerrm else 'sqlstate_' || sqlstate end;
    if code = 'lde_build_input_changed' then
      -- New plays arrived while staging: not a failure. Start again later
      -- from the current inputs (the failed build is freed by GC).
      perform lde._auto_reset(o);
      update lde.auto_state set phase = 'cleanup' where owner_id = o;
      act := 'superseded';
    else
      perform lde._auto_fail(o, code);
      act := 'failure';
    end if;
  end;

  perform lde._auto_as(null);
  if act is not null and act not in ('step') then
    select * into s from lde.auto_state where owner_id = o;
    perform lde._auto_log(o, act, s.build_id, s.run_id, (extract(epoch from (clock_timestamp() - t0)) * 1000)::integer, code);
  end if;
  return jsonb_build_object('did', act is not null and act <> 'noop', 'action', act, 'code', code,
    -- After an interruption, leave this owner for the next tick: no tight
    -- loop inside one tick, whatever goes wrong.
    'yield', act in ('failure', 'superseded', 'build_lost', 'projection_lost', 'swap_lost'));
end $$;

-- The owner to work for next: one with work in progress first, then one
-- whose processing is due. Null when there is nothing to do.
create function lde._auto_pick(p_skip uuid[] default '{}') returns uuid
language sql stable set search_path = pg_catalog, pg_temp as $$
  select c.owner_id from lde.auto_config c left join lde.auto_state s on s.owner_id = c.owner_id
  where c.enabled and c.timezone is not null and not coalesce(s.halted, false) and not (c.owner_id = any(p_skip))
    and coalesce(s.next_attempt_at, '-infinity') <= now()
    and (coalesce(s.phase, 'idle') <> 'idle' or lde._auto_due(c.owner_id) is not null)
  order by (coalesce(s.phase, 'idle') = 'idle'), c.owner_id
  limit 1
$$;

-- ---------------------------------------------------------------------
-- The scheduled entry point (pg_cron: CALL lde.auto_tick();).
-- A PROCEDURE so it can COMMIT after every unit. No SET clause and no
-- SECURITY DEFINER (both forbid transaction control): it runs as its
-- caller, the job owner `postgres`; every name is schema-qualified and the
-- search_path is pinned per transaction. Not executable by API roles.
-- ---------------------------------------------------------------------
create procedure lde.auto_tick(p_budget_ms integer default 20000)
language plpgsql as $$
declare
  t0 timestamptz := pg_catalog.clock_timestamp();
  o uuid;
  r jsonb;
  skip uuid[] := '{}';
  units integer := 0;
begin
  perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  if p_budget_ms is null or p_budget_ms < 0 or p_budget_ms > 300000 then
    raise exception 'lde_bad_budget' using errcode = '22023';
  end if;
  -- One tick at a time (a session lock: it survives the commits below and
  -- is released when the tick ends or its session goes away).
  if not pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended('lde:auto_tick', 0)) then
    return;
  end if;
  loop
    perform pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
    o := lde._auto_pick(skip);
    exit when o is null;
    r := lde._auto_work(o);
    units := units + 1;
    if not coalesce((r ->> 'did')::boolean, false) or coalesce((r ->> 'yield')::boolean, false) then skip := skip || o; end if;
    commit;
    exit when pg_catalog.clock_timestamp() - t0 >= pg_catalog.make_interval(secs => p_budget_ms / 1000.0::float8);
    exit when units >= 10000;
  end loop;
  perform pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended('lde:auto_tick', 0));
end $$;

-- ---------------------------------------------------------------------
-- Owner controls and status (authenticated, owner only)
-- ---------------------------------------------------------------------
create function lde._auto_configure(o uuid, p_enabled boolean, p_timezone text, p_quiet_minutes integer,
                                    p_min_interval_minutes integer, p_max_wait_minutes integer, p_confirm text) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare tz text;
begin
  if p_enabled is null then raise exception 'lde_bad_setting' using errcode = '22023'; end if;
  if p_quiet_minutes is not null and p_quiet_minutes not between 0 and 1440
     or p_min_interval_minutes is not null and p_min_interval_minutes not between 0 and 1440
     or p_max_wait_minutes is not null and p_max_wait_minutes not between 0 and 2880 then
    raise exception 'lde_bad_setting' using errcode = '22023';
  end if;
  if p_timezone is not null and (length(p_timezone) > 64 or p_timezone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$'
     or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone)) then
    raise exception 'lde_bad_timezone' using errcode = '22023';
  end if;
  if p_enabled and p_confirm is distinct from 'ENABLE AUTOMATIC PROCESSING' then
    raise exception 'lde_confirmation_required' using errcode = '22023';
  end if;
  perform lde._lock(o);
  perform lde._ensure_owner(o);
  insert into lde.auto_config (owner_id) values (o) on conflict (owner_id) do nothing;
  insert into lde.auto_state (owner_id) values (o) on conflict (owner_id) do nothing;
  -- Time zone: as given, else as stored, else the one the owner last projected in.
  tz := coalesce(p_timezone, (select timezone from lde.auto_config where owner_id = o),
                 (select r.timezone from lde.proj_runs r where r.owner_id = o and r.status = 'complete' order by r.id desc limit 1));
  if p_enabled and tz is null then raise exception 'lde_timezone_required' using errcode = '22023'; end if;
  update lde.auto_config set enabled = p_enabled, timezone = tz,
         quiet_minutes = coalesce(p_quiet_minutes, quiet_minutes),
         min_interval_minutes = coalesce(p_min_interval_minutes, min_interval_minutes),
         max_wait_minutes = coalesce(p_max_wait_minutes, max_wait_minutes),
         updated_at = now()
   where owner_id = o;
  -- Enabling clears a halt and the backoff (the owner decided to try again).
  if p_enabled then
    update lde.auto_state set halted = false, consecutive_failures = 0, next_attempt_at = null where owner_id = o;
  end if;
  perform lde._auto_log(o, case when p_enabled then 'enabled' else 'disabled' end, null, null, null, null);
  perform lde._audit(o, 'auto_configure', null, jsonb_build_object('enabled', p_enabled));
end $$;

create function public.lde_auto_configure(p_enabled boolean, p_timezone text default null, p_quiet_minutes integer default null,
                                          p_min_interval_minutes integer default null, p_max_wait_minutes integer default null,
                                          p_confirm text default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o uuid := lde._owner();
begin
  perform lde._auto_configure(o, p_enabled, p_timezone, p_quiet_minutes, p_min_interval_minutes, p_max_wait_minutes, p_confirm);
  return public.lde_auto_status();
end $$;

create function public.lde_auto_status() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  o uuid := lde._owner();
  c lde.auto_config;
  s lde.auto_state;
  ab lde.builds;
  b lde.builds;
  pr lde.proj_runs;
  serving lde.proj_runs;
begin
  select * into c from lde.auto_config where owner_id = o;
  select * into s from lde.auto_state where owner_id = o;
  select bb.* into ab from lde.builds bb join lde.owner_state st on st.active_build_id = bb.id where st.owner_id = o;
  if s.build_id is not null then select * into b from lde.builds where id = s.build_id and owner_id = o; end if;
  if s.run_id is not null then select * into pr from lde.proj_runs where id = s.run_id and owner_id = o; end if;
  select r.* into serving from lde.proj_runs r where r.owner_id = o and r.build_id = ab.id and r.status = 'complete' order by r.id desc limit 1;
  return jsonb_build_object(
    'enabled', coalesce(c.enabled, false),
    'timezone', c.timezone,
    'quiet_minutes', coalesce(c.quiet_minutes, 15),
    'min_interval_minutes', coalesce(c.min_interval_minutes, 60),
    'max_wait_minutes', coalesce(c.max_wait_minutes, 240),
    'phase', coalesce(s.phase, 'idle'),
    'halted', coalesce(s.halted, false),
    'due', case when coalesce(c.enabled, false) then lde._auto_due(o) end,
    'inputs_changed', ab.id is null and exists (select 1 from lde.import_batches where owner_id = o and status = 'committed')
                      or ab.input_fingerprint <> lde._fingerprint(o, 'm0', 'q1'),
    'unreconciled_plays', coalesce((select sum(ib.rows_inserted) from lde.import_batches ib
       where ib.owner_id = o and ib.status = 'committed' and (ab.id is null or not (ib.id = any(ab.batch_ids)))), 0),
    'progress', case when coalesce(s.phase, 'idle') = 'idle' then null else jsonb_build_object(
       'started_at', s.started_at, 'units', s.units,
       'build_windows_done', b.windows_done, 'build_windows_total', cardinality(b.windows),
       'projection_steps_done', pr.steps_done, 'projection_steps_total', cardinality(pr.plan)) end,
    'serving', jsonb_build_object('build_id', ab.id, 'build_completed_at', ab.completed_at,
       'projection_run_id', serving.id, 'projection_completed_at', serving.completed_at, 'projection_timezone', serving.timezone),
    'last_success_at', s.last_success_at,
    'last_duration_ms', s.last_duration_ms,
    'consecutive_failures', coalesce(s.consecutive_failures, 0),
    'last_error', s.last_error,
    'next_attempt_at', s.next_attempt_at,
    'last_tick_at', s.last_tick_at,
    'recent', coalesce((select jsonb_agg(jsonb_build_object('at', l.at, 'action', l.action, 'ms', l.ms, 'code', l.code) order by l.id desc)
                        from (select * from lde.auto_log l where l.owner_id = o order by l.id desc limit 20) l), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------
-- Grants: internals and the tick for no API role; the two RPCs for
-- `authenticated` only.
-- ---------------------------------------------------------------------
do $$
declare
  f text;
  roles text := (select string_agg(pg_catalog.quote_ident(rolname), ', ') from pg_catalog.pg_roles where rolname in ('anon','authenticated','service_role'));
begin
  foreach f in array array['function lde._auto_as(uuid)', 'function lde._auto_log(uuid,text,bigint,bigint,integer,text)',
                           'function lde._auto_proj_version()', 'function lde._auto_due(uuid)',
                           'function lde._auto_proj_start(uuid,lde.builds,text)', 'function lde._auto_proj_step(bigint)',
                           'function lde._auto_reset(uuid)', 'function lde._auto_fail(uuid,text)', 'function lde._auto_free_builds(uuid)', 'function lde._auto_work(uuid)', 'function lde._auto_pick(uuid[])',
                           'function lde._auto_configure(uuid,boolean,text,integer,integer,integer,text)', 'procedure lde.auto_tick(integer)'] loop
    execute format('revoke all on %s from public', f);
    if roles is not null then execute format('revoke all on %s from %s', f, roles); end if;
  end loop;
  foreach f in array array['public.lde_auto_configure(boolean,text,integer,integer,integer,text)', 'public.lde_auto_status()'] loop
    execute format('revoke all on function %s from public', f);
    if roles is not null then execute format('revoke all on function %s from %s', f, roles); end if;
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

commit;
