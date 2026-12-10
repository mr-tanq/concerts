-- =====================================================================
-- LDE.6d EMERGENCY STOP: removes the automatic processing jobs. Safe at
-- any time, idempotent, touches no data.
--
-- A tick that is running finishes its current unit (at most one build
-- window or projection step) and the next one never starts. Work in
-- progress stays where it is: the previous dataset keeps being served, and
-- re-scheduling (lde-auto-schedule.sql) resumes it. To also stop one
-- owner's processing, set enabled = false (lde-auto-owner.sql).
-- To remove LDE.6d entirely: supabase/ops/lde6d-rollback.sql.
-- =====================================================================
do $$
begin
  if to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname in ('lde-auto-process', 'lde-auto-trim');
  end if;
end $$;

select case when to_regclass('cron.job') is null then 'pg_cron not installed: nothing scheduled'
            else 'automatic processing jobs removed' end as result;
