-- =====================================================================
-- LDE.6d: schedule automatic processing (key 1 of 2). OWNER APPROVAL
-- REQUIRED; not part of any migration. See docs/lde/AUTO_PROCESSING.md.
--
-- Prerequisites:
--   * migration 20261211090000_lde6d_auto_processing.sql is applied;
--   * the pg_cron extension is enabled (Supabase dashboard: Database ->
--     Extensions -> pg_cron; free on every plan).
--
-- Creates two jobs (idempotent: re-running updates them in place):
--   lde-auto-process   every 5 minutes: CALL lde.auto_tick(20000), at most
--                      20 s of work per run, one bounded unit per commit.
--   lde-auto-trim      daily 03:17 UTC: deletes this feature's pg_cron run
--                      history older than 7 days (only these two jobs).
-- Nothing happens until an owner also enables processing (key 2,
-- lde-auto-owner.sql or lde_auto_configure): a tick with no enabled owner
-- reads two small tables and ends.
-- Emergency stop: supabase/ops/lde-auto-unschedule.sql.
-- =====================================================================
do $$
begin
  if to_regprocedure('lde.auto_tick(integer)') is null then
    raise exception 'LDE.6d is not applied: run 20261211090000_lde6d_auto_processing.sql first';
  end if;
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not enabled: Database -> Extensions -> pg_cron, then run this again';
  end if;
end $$;

select cron.schedule('lde-auto-process', '*/5 * * * *', 'call lde.auto_tick(20000)');
select cron.schedule('lde-auto-trim', '17 3 * * *',
  $$delete from cron.job_run_details where jobid in (select jobid from cron.job where jobname in ('lde-auto-process', 'lde-auto-trim')) and end_time < now() - interval '7 days'$$);

select jobname, schedule, command, active from cron.job where jobname in ('lde-auto-process', 'lde-auto-trim') order by jobname;
