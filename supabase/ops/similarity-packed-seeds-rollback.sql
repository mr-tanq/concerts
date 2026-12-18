-- Rollback: restore the exact S6.1b seed query; leave stored data untouched.
-- Requires Deep Listening and S6.1b. Owner-approved deployment/rollback only.
-- No data migration, provider calls, scheduling, configuration or cache writes.
begin;
set local search_path = pg_catalog, pg_temp;
do $seed_patch$
declare
  target regprocedure := 'lde.similarity_refresh_tick(integer)'::regprocedure;
  before_hash constant text := '8f820bb2c8d3ea60100c8990d2b4fc2b';
  after_hash constant text := 'c9538882573aee8c8626b8ff9a3f1bce';
  old_fragment constant text := $old$       select r.artist_id,count(*) as total,
        count(*) filter(where (coalesce(l.ts_start,l.ts_end) at time zone 'UTC')::date>=current_date-89) as recent
       from lde._canonical l
       join lde.recordings r on r.id=l.recording_id and r.owner_id=c.owner_id
       where l.build_id=c.active_build_id
         and l.qualification in ('qualified', 'source_asserted')
         and l.flags & (2 | 32) = 0
       group by r.artist_id$old$;
  new_fragment constant text := $new$       select a.artist_id,sum(a.plays_counted) as total,
        coalesce(sum(a.plays_counted) filter(where a.day_utc>=current_date-89),0) as recent
       from lde.agg_daily_artist a where a.build_id=c.active_build_id
       group by a.artist_id having sum(a.plays_counted)>0$new$;
  prior text;
  definition text;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('lde-similarity-refresh',0)) then
    raise exception 'similarity_refresh_busy';
  end if;
  select prosrc into prior from pg_proc where oid=target;
  if md5(prior) is distinct from before_hash
    or length(prior)-length(replace(prior,old_fragment,''))<>length(old_fragment)
    then raise exception 'similarity_seed_definition_mismatch'; end if;
  if to_regclass('lde._canonical') is null then raise exception 'similarity_seed_canonical_missing'; end if;
  definition:=pg_get_functiondef(target);
  execute replace(definition,old_fragment,new_fragment);
  if (select md5(prosrc) from pg_proc where oid=target) is distinct from after_hash
    then raise exception 'similarity_seed_definition_mismatch'; end if;
end $seed_patch$;
commit;
