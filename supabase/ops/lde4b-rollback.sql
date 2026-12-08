-- =====================================================================
-- LDE.4b rollback: removes Companion device ingestion and returns the
-- database to the LDE.1b state (tested in scripts/lde/db/device-ingest.test.mjs).
-- DESTRUCTIVE for Companion uploads: every play uploaded by a device is
-- deleted first (source 'companion'), then the pairing tables. Plays from
-- other sources (Spotify, Last.fm imports) are kept. Take an encrypted
-- backup first (docs/lde/BACKUP_RESTORE.md). If the owner has an active
-- build containing Companion plays, rebuild after the rollback.
-- =====================================================================
begin;
drop function if exists public.lde_device_upload(uuid, text, jsonb);
drop function if exists public.lde_device_pair(text, text);
drop function if exists public.lde_device_delete_history(text, integer);
drop function if exists public.lde_device_ingest_set(boolean, text);
drop function if exists public.lde_device_revoke(uuid);
drop function if exists public.lde_device_list();
drop function if exists public.lde_device_pairing_code(text);
drop function if exists lde._pairing_norm(text);
drop function if exists lde._device(uuid, text);

-- Companion plays and their batches (unbounded here: a one-off maintenance step).
drop table if exists lde.companion_observations;
delete from lde.listen_evidence e using lde.observations x where x.id = e.observation_id and x.source_kind = 'companion';
delete from lde.listens l using lde.observations x where x.id = l.id and x.source_kind = 'companion';
delete from lde.observations where source_kind = 'companion';
delete from lde.import_batches where source_kind = 'companion';
delete from lde.source_tracks where source_kind = 'companion';
update lde.owner_state s set needs_rebuild = true where exists (select 1 from lde.builds b where b.owner_id = s.owner_id);

alter table lde.import_batches drop column if exists ingest_device_id;
alter table lde.owner_state drop column if exists device_ingest_enabled;
drop table if exists lde.pairing_codes;
drop table if exists lde.ingest_devices;
drop type if exists lde.device_item;
drop index if exists lde.import_batches_one_staging;
create unique index import_batches_one_staging on lde.import_batches (owner_id, source_kind)
  where status in ('staging', 'rolling_back');
commit;
