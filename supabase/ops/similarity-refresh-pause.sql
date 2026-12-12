-- Pause only the similarity job; preserve successful cache and all listens.
begin;
update lde.similarity_refresh_config set enabled=false;
select cron.unschedule(jobid) from cron.job where jobname='lde-similarity-refresh';
commit;
