-- Companion history sync: read-only status (counts and times only).
--
-- Run in the Supabase SQL editor before, during and after activation
-- (docs/lde/HISTORY_SYNC_ACTIVATION.md). It changes nothing and returns one
-- JSON object with no artist, track, label, token or device id, so its
-- output can be pasted into a PR or an issue without exposing listening data.
--
-- Before activation every number is 0 (the same posture lde-deploy-verify.sql
-- checks as lde4b_ingestion_disabled). After activation, expect
-- owners_with_ingestion_on = 1, active_devices = 1, companion_plays growing
-- and hours_since_last_upload below about 12 (uploads run every 6 hours when
-- the battery and the network allow).
select json_build_object(
  'owners_with_ingestion_on', (select count(*) from lde.owner_state where device_ingest_enabled),
  'active_devices',           (select count(*) from lde.ingest_devices where revoked_at is null),
  'revoked_devices',          (select count(*) from lde.ingest_devices where revoked_at is not null),
  'pairing_codes',            (select count(*) from lde.pairing_codes),
  'companion_plays',          (select count(*) from lde.observations where source_kind = 'companion'),
  'plays_accepted',           (select coalesce(sum(plays_accepted), 0) from lde.ingest_devices),
  'plays_duplicate',          (select coalesce(sum(plays_duplicate), 0) from lde.ingest_devices),
  'plays_rejected',           (select coalesce(sum(plays_rejected), 0) from lde.ingest_devices),
  'uploads',                  (select coalesce(sum(uploads), 0) from lde.ingest_devices),
  'last_upload_at',           (select max(last_upload_at) from lde.ingest_devices),
  'hours_since_last_upload',  (select round((extract(epoch from now() - max(last_upload_at)) / 3600)::numeric, 1) from lde.ingest_devices),
  'last_ingest_change',       (select json_build_object('action', action, 'at', at) from lde.audit
                                where action in ('device_ingest_on', 'device_ingest_off', 'device_ingest_off_sql')
                                order by id desc limit 1)
);
