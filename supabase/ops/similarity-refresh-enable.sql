-- Explicit activation after owner approval and live transport probe.
-- The database-only job is bounded to six provider attempts per tick.
-- Enable only the existing single owner, without putting their UUID in Git.
begin;
do $$
begin
 if (select count(*) from lde.owner_state)<>1 then raise exception 'similarity_owner_review_required'; end if;
 insert into lde.similarity_refresh_config(owner_id,enabled)
 select owner_id,true from lde.owner_state
 on conflict(owner_id) do update set enabled=true,next_tick=now();
end $$;
select cron.schedule('lde-similarity-refresh','*/3 * * * *','select lde.similarity_refresh_tick(6);');
commit;
