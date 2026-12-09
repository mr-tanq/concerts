-- Companion history sync: revoke EVERY paired phone by SQL.
--
-- Stronger than the emergency pause: each phone's credential stops working
-- at once (lde_device_unauthorized) and the phone must be paired again with
-- a new code. Deletes no plays. Run lde-history-sync-emergency-pause.sql
-- first. Safe to run more than once.
begin;
with revoked as (
  update lde.ingest_devices set revoked_at = now()
  where revoked_at is null
  returning owner_id
)
insert into lde.audit (owner_id, action) select distinct owner_id, 'device_revoke_sql' from revoked;
delete from lde.pairing_codes;
commit;
