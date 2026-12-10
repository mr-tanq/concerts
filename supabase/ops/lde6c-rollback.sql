-- =====================================================================
-- LDE.6c rollback: removes the Listening History RPC and its helper and
-- returns the database to the LDE.6b state (tested in
-- scripts/lde/db/listening-history.test.mjs and
-- scripts/lde/db/deploy-rehearsal.test.mjs: the schema afterwards is
-- identical to a fresh LDE.6b). LDE.6c stores nothing: no table, no index,
-- no row. Nothing the owner imported, uploaded or decided is touched.
-- Run this BEFORE supabase/ops/lde6b-rollback.sql when going further back.
-- =====================================================================
begin;
drop function if exists public.lde_listening_history(text, integer, date, date, text[], text);
drop function if exists lde._history_q1(lde.source_kind, integer, integer, smallint);
commit;
