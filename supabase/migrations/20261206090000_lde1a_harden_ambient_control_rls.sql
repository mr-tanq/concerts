-- =====================================================================
-- LDE.1a — Harden private.ambient_control (NOT APPLIED; owner applies)
--
-- Finding: Supabase security advisor "rls_disabled" (level critical) on
-- private.ambient_control. Verified exposure today: none — anon and
-- authenticated have no USAGE on schema `private` and no table grants, and
-- `private` is not an exposed PostgREST schema. This migration closes the
-- defence-in-depth gap so the table matches its siblings
-- (transport_devices, current_playback): RLS on, zero policies, no grants.
--
-- Compatibility: the five ambient RPCs are SECURITY DEFINER and owned by
-- the table owner (postgres), so they are not subject to RLS (RLS is not
-- FORCEd). Verified in an isolated cluster by
-- scripts/lde/db/baseline.test.mjs (set -> read status -> read -> ack ->
-- provision all return identical results before and after).
--
-- Rollback: alter table private.ambient_control disable row level security;
-- =====================================================================
begin;
alter table private.ambient_control enable row level security;
revoke all on table private.ambient_control from anon, authenticated, public;
commit;
