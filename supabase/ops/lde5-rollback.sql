-- =====================================================================
-- LDE.5 rollback: removes the projections and returns the database to the
-- LDE.4b state (tested in scripts/lde/db/projections.test.mjs and
-- scripts/lde/db/deploy-rehearsal.test.mjs). Projections are derived data:
-- nothing the owner imported, uploaded or decided is touched, and they can
-- be recomputed after re-applying LDE.5.
-- =====================================================================
begin;
drop function if exists public.lde_projection_start(text);
drop function if exists public.lde_projection_step(bigint);
drop function if exists public.lde_projection_status();
drop function if exists public.lde_stats(text, date, date);
drop function if exists public.lde_top(text, text, integer, text);
drop function if exists public.lde_habits(integer);
drop function if exists public.lde_discovery(integer);
drop function if exists public.lde_coverage_report();
drop function if exists public.lde_wrapped(integer);
drop function if exists public.lde_affinity_projection(integer);

-- Every run's partitions, then the parents.
do $$
declare rid bigint;
begin
  if to_regclass('lde.proj_runs') is not null then
    for rid in select id from lde.proj_runs order by id loop
      perform lde._drop_proj_partitions(rid);
    end loop;
  end if;
end $$;
-- Functions taking or returning the run's row type go before its table.
drop function if exists lde._proj_step_finalize(lde.proj_runs);
drop function if exists lde._proj_step_wrapped(lde.proj_runs, integer);
drop function if exists lde._proj_step_cleanup(lde.proj_runs);
drop function if exists lde._proj_step_alltime(lde.proj_runs, smallint);
drop function if exists lde._proj_step_year(lde.proj_runs, integer);
drop function if exists lde._proj_step_month(lde.proj_runs, date);
drop function if exists lde._proj_meta(lde.proj_runs);
drop function if exists lde._proj_ready(uuid);
drop table if exists lde.mart_wrapped, lde.proj_affinity, lde.proj_album, lde.proj_work, lde.proj_entity, lde.proj_day;
drop table if exists lde.proj_runs;

-- LDE.1b's original helper (byte-identical body).
create or replace function lde._drop_build_partitions(bid bigint) returns void
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare t text;
begin
  foreach t in array array['listen_evidence', 'agg_daily_artist', 'listens'] loop
    execute format('drop table if exists lde.%I', t || '_b' || bid);
  end loop;
end $$;

drop function if exists lde._proj_overlap_months(bigint, date, date);
drop function if exists lde._proj_stored(bigint, smallint, smallint);
drop function if exists lde._proj_rank(bigint, lde.entity_agg[], integer, text);
drop function if exists lde._proj_entity_hash(bigint, smallint, smallint);
drop function if exists lde._sources(smallint);
drop function if exists lde._proj_entities(lde.proj_row[]);
drop function if exists lde._proj_rows(uuid, bigint, text, timestamp, timestamp);
drop function if exists lde._proj_year_top();
drop function if exists lde._proj_bytes_per_listen();
drop function if exists lde._proj_bytes(bigint);
drop function if exists lde._drop_proj_run(bigint);
drop function if exists lde._drop_proj_partitions(bigint);
drop function if exists lde._proj_partitions(bigint);
drop function if exists lde._proj_tables();
drop type if exists lde.entity_agg;
drop type if exists lde.proj_row;
commit;
