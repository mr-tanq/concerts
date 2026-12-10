-- =====================================================================
-- LDE.6d rollback: removes automatic processing and returns the database
-- to the LDE.6c state (tested in scripts/lde/db/auto-processing.test.mjs
-- and scripts/lde/db/deploy-rehearsal.test.mjs: the schema afterwards is
-- identical to a fresh LDE.6c).
--
-- 1. Unschedules the pg_cron jobs (lde-auto-process, lde-auto-trim), if
--    pg_cron is installed. pg_cron itself stays enabled.
-- 2. Drops projection runs that were STAGED for a build that never became
--    active (they serve nothing). The serving build and its projection are
--    untouched; a staged build that is still 'building' stays, and the
--    engine resumes or supersedes it on the next manual lde_build_start.
-- 3. Drops the tick, the helpers, the two RPCs and the three tables
--    (settings, status and the code-only log; no listening data).
-- Nothing the owner imported, uploaded or decided is touched.
-- =====================================================================
begin;
do $$
begin
  if to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname in ('lde-auto-process', 'lde-auto-trim');
  end if;
end $$;

do $$
declare rid bigint;
begin
  for rid in select r.id from lde.proj_runs r
             where not exists (select 1 from lde.owner_state s where s.owner_id = r.owner_id and s.active_build_id = r.build_id)
             order by r.id loop
    perform lde._drop_proj_run(rid);
  end loop;
end $$;

drop procedure if exists lde.auto_tick(integer);
drop function if exists public.lde_auto_status();
drop function if exists public.lde_auto_configure(boolean, text, integer, integer, integer, text);
drop function if exists lde._auto_configure(uuid, boolean, text, integer, integer, integer, text);
drop function if exists lde._auto_pick(uuid[]);
drop function if exists lde._auto_work(uuid);
drop function if exists lde._auto_fail(uuid, text);
drop function if exists lde._auto_free_builds(uuid);
drop function if exists lde._auto_reset(uuid);
drop function if exists lde._auto_proj_step(bigint);
drop function if exists lde._auto_proj_start(uuid, lde.builds, text);
drop function if exists lde._auto_due(uuid);
drop function if exists lde._auto_proj_version();
drop function if exists lde._auto_log(uuid, text, bigint, bigint, integer, text);
drop function if exists lde._auto_as(uuid);
drop table if exists lde.auto_log;
drop table if exists lde.auto_state;
drop table if exists lde.auto_config;
commit;
