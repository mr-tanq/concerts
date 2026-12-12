-- =====================================================================
-- Trim pg_cron run history for every LDE job. OWNER APPROVAL REQUIRED;
-- not part of any migration. Prepared 2026-12-12, not applied.
--
-- lde-auto-trim (supabase/ops/lde-auto-schedule.sql) deletes the run
-- history of lde-auto-process and lde-auto-trim only. lde-similarity-refresh
-- runs every 3 minutes (about 480 rows a day) and its history is never
-- deleted. This re-schedules lde-auto-trim in place (same name, same
-- time) to cover every job whose name starts with "lde-".
-- Rollback: run supabase/ops/lde-auto-schedule.sql again.
-- =====================================================================
do $$
begin
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not enabled';
  end if;
end $$;

select cron.schedule('lde-auto-trim', '17 3 * * *',
  $$delete from cron.job_run_details where jobid in (select jobid from cron.job where jobname like 'lde-%') and end_time < now() - interval '7 days'$$);

select jobname, schedule, command, active from cron.job where jobname = 'lde-auto-trim';
