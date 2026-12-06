-- =====================================================================
-- LDE.1a — Pin search_path on the two legacy trigger functions
-- (NOT APPLIED; owner applies).
--
-- Finding: Supabase advisor "function_search_path_mutable" (WARN) on
-- public.touch_updated_at and public.stamp_status_change. Both bodies only
-- use NEW/OLD and now() (pg_catalog), so an empty search_path cannot change
-- their behaviour. They fire only on public.concerts (0 rows, unused by the
-- app). Verified by scripts/lde/db/baseline.test.mjs (status stamping and
-- updated_at touching behave identically after the change).
--
-- Rollback: alter function ... reset search_path;
-- =====================================================================
begin;
alter function public.touch_updated_at()    set search_path = '';
alter function public.stamp_status_change() set search_path = '';
commit;
