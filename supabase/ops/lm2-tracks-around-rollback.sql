-- =====================================================================
-- LM 2.0 rollback: removes lde_artist_tracks_around (tested in
-- scripts/lde/db/tracks-around.test.mjs). The migration stores nothing: no
-- table, no index, no row. Nothing the owner imported, uploaded or decided
-- is touched.
-- =====================================================================
begin;
drop function if exists public.lde_artist_tracks_around(text[], date, integer);
commit;
