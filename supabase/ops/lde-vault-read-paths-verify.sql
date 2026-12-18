-- =====================================================================
-- Vault read paths (20261218090000_lde_vault_read_paths.sql): verification
-- for the operator. Read-only: every statement runs in a READ ONLY
-- transaction that is rolled back. Nothing is written, nothing is printed
-- but fingerprints, counts and digests (no listening data leaves the
-- database).
--
-- 1. BEFORE the migration, run sections A and B. Keep B's digest.
-- 2. Apply the migration (only after approval and a verified backup).
-- 3. AFTER, run sections C and B again. B's digest must be identical;
--    if it is not, run supabase/ops/lde-vault-read-paths-rollback.sql.
--
-- B reads as the owner exactly as the app does: lde_stats, lde_top for
-- every kind, several periods, limits and both orders, lde_coverage_report,
-- lde_wrapped for two years and every page of lde_weekly_artist_series at
-- 500 artists per page (the pages the current app reads). It takes about
-- up to a minute before the migration and a few seconds after.
-- =====================================================================

-- A. Preflight: the deployed bodies the migration edits (18 December 2026).
begin read only;
select
  md5(pg_get_functiondef('lde._proj_rank(bigint,lde.entity_agg[],integer,text)'::regprocedure)) = 'a63375fd11c86608da9d0733c916f9b8' as rank_is_baseline,
  md5(pg_get_functiondef('public.lde_weekly_artist_series(integer,integer)'::regprocedure)) = '1a543422cfe51e134a3b640883ec8f82' as weekly_is_baseline,
  position('least(coalesce(p_limit, 200), 500)' in pg_get_functiondef('public.lde_weekly_artist_series(integer,integer)'::regprocedure)) > 0 as weekly_cap_500;
rollback;

-- B. Digest of every read (run before AND after; the two must be equal).
begin read only;
select set_config('request.jwt.claims',
  json_build_object('sub', (select owner_id from lde.owner_state where active_build_id is not null order by owner_id limit 1), 'role', 'authenticated')::text, true) is not null as owner_claims_set;
with recursive
reads(k, v) as (
  select 'stats ' || g, public.lde_stats(g, null, null)::text from unnest(array['all', 'year']) g
  union all select 'coverage', public.lde_coverage_report()::text
  union all select format('top %s %s %s %s', kind, period, lim, ord), public.lde_top(kind, period, lim, ord)::text
    from unnest(array['artist', 'track', 'album']) kind,
         unnest(array['all', to_char(now(), 'YYYY'), to_char(now() - interval '1 year', 'YYYY'), to_char(now() - interval '1 month', 'YYYY-MM')]) period,
         unnest(array[8, 12, 50, 200, 500]) lim,
         unnest(array['plays', 'ms']) ord
  union all select 'wrapped ' || y, public.lde_wrapped(y)::text
    from unnest(array[extract(year from now())::int - 1, extract(year from now())::int - 2]) y
),
weekly(i, cur, page) as (
  select 0, 0, null::jsonb
  union all
  select w.i + 1, (p.j ->> 'next_cursor')::int, p.j
  from weekly w cross join lateral (select public.lde_weekly_artist_series(w.cur, 500) as j) p
  where w.cur is not null and w.i < 200
)
select (select count(*) from reads) as reads,
       (select count(*) from weekly where page is not null) as weekly_pages,
       md5((select string_agg(k || '=' || v, chr(10) order by k) from reads)
           || (select string_agg(page::text, chr(10) order by i) from weekly where page is not null)) as digest;
rollback;

-- C. Postflight: the new bodies are in place, grants unchanged.
begin read only;
select
  position('rank() over' in pg_get_functiondef('lde._proj_rank(bigint,lde.entity_agg[],integer,text)'::regprocedure)) > 0 as rank_is_new,
  position('least(coalesce(p_limit, 200), 2000)' in pg_get_functiondef('public.lde_weekly_artist_series(integer,integer)'::regprocedure)) > 0 as weekly_cap_2000,
  position('group by w.wyear' in pg_get_functiondef('public.lde_weekly_artist_series(integer,integer)'::regprocedure)) > 0 as weekly_extremes_per_year,
  not has_function_privilege('authenticated', 'lde._proj_rank(bigint,lde.entity_agg[],integer,text)', 'execute') as rank_not_api,
  not has_function_privilege('anon', 'public.lde_weekly_artist_series(integer,integer)', 'execute') as weekly_not_anon,
  has_function_privilege('authenticated', 'public.lde_weekly_artist_series(integer,integer)', 'execute') as weekly_owner_rpc;
rollback;
