-- =====================================================================
-- LDE.1a rollback: returns the two hardened objects to their pre-LDE.1a
-- state (tested in scripts/lde/db/deploy-rehearsal.test.mjs: afterwards
-- the schema is identical to the recorded production baseline).
-- Non-destructive: no data is touched. Only use it if the relay or the
-- ambient remote misbehaves after LDE.1a; LDE.1b and LDE.4b must be rolled
-- back first (supabase/ops/lde4b-rollback.sql, then lde1b-rollback.sql).
-- =====================================================================
begin;
alter table private.ambient_control disable row level security;
alter function public.touch_updated_at() reset search_path;
alter function public.stamp_status_change() reset search_path;
commit;
