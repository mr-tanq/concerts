-- =====================================================================
-- LDE.6d status — READ-ONLY. Safe to run at any time. One row per
-- section; prints schedules, phases, counts, durations and error CODES
-- only — never listening data.
-- =====================================================================
select 'schedule' as section,
       case when to_regclass('cron.job') is null then 'pg_cron not installed'
         else coalesce((xpath('/row/s/text()', query_to_xml(
           'select string_agg(jobname || '' '' || schedule || case when active then '''' else '' (inactive)'' end, ''; '' order by jobname) as s
              from cron.job where jobname in (''lde-auto-process'', ''lde-auto-trim'')', false, true, '')))[1]::text, 'not scheduled') end as detail
union all
select 'recent runs',
       case when to_regclass('cron.job_run_details') is null then 'pg_cron not installed'
         else coalesce((xpath('/row/s/text()', query_to_xml(
           'select string_agg(to_char(d.start_time, ''YYYY-MM-DD HH24:MI'') || '' '' || d.status || '' '' ||
                              coalesce(round(extract(epoch from (d.end_time - d.start_time)) * 1000)::text || '' ms'', ''running''), ''; '' order by d.start_time desc) as s
              from (select d.* from cron.job_run_details d join cron.job j on j.jobid = d.jobid
                    where j.jobname = ''lde-auto-process'' order by d.start_time desc limit 10) d', false, true, '')))[1]::text, 'none') end
union all
select 'owner ' || left(c.owner_id::text, 8),
       format('enabled=%s tz=%s quiet=%s interval=%s max_wait=%s phase=%s halted=%s failures=%s last_error=%s next_attempt=%s last_success=%s last_ms=%s',
              c.enabled, c.timezone, c.quiet_minutes, c.min_interval_minutes, c.max_wait_minutes,
              coalesce(s.phase, 'idle'), coalesce(s.halted, false), coalesce(s.consecutive_failures, 0), s.last_error,
              to_char(s.next_attempt_at, 'YYYY-MM-DD HH24:MI'), to_char(s.last_success_at, 'YYYY-MM-DD HH24:MI'), s.last_duration_ms)
from lde.auto_config c left join lde.auto_state s on s.owner_id = c.owner_id
union all
select 'capacity', (select lde._capacity() ->> 'status') || ', ' || (select lde._capacity() ->> 'database_mb') || ' MB';
