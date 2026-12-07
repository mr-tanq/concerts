-- =====================================================================
-- LDE.1b rollback: removes the Listening Vault completely.
-- DESTRUCTIVE: deletes every LDE row. Take an encrypted backup first
-- (docs/lde/BACKUP_RESTORE.md). Leaves the relay, the ambient remote and
-- the LDE.1a hardening untouched (tested in scripts/lde/db/vault.test.mjs).
-- =====================================================================
begin;
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
           where p.pronamespace = 'public'::regnamespace and p.proname like 'lde\_%' loop
    execute format('drop function %s', f.sig);
  end loop;
end $$;
drop schema if exists lde cascade;
commit;
