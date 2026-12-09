-- Companion history sync: EMERGENCY PAUSE by SQL.
--
-- Use when the web app's Settings → "Pause uploads now" is not available.
-- Turns ingestion off for every owner and clears pending pairing codes, in
-- one transaction. From the next request on, every upload is refused with
-- lde_device_ingest_disabled; the phone keeps the plays in its outbox and
-- retries later (nothing is lost, nothing is deleted). Paired phones stay
-- paired, so uploads resume when the owner turns ingestion on again in
-- Settings. To also cut off the phones, run lde-history-sync-revoke-all.sql.
--
-- Safe to run more than once. Verify with lde-history-sync-status.sql.
begin;
with paused as (
  update lde.owner_state set device_ingest_enabled = false, updated_at = now()
  where device_ingest_enabled
  returning owner_id
)
insert into lde.audit (owner_id, action) select owner_id, 'device_ingest_off_sql' from paused;
delete from lde.pairing_codes;
commit;
