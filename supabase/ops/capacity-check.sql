-- =====================================================================
-- LDE.1a capacity check — READ-ONLY. Safe to run in the Supabase SQL
-- editor or via psql at any time. Returns one JSON document:
--   status        ok | warn | stop | critical
--   database_mb   pg_database_size(current_database())
--   thresholds    the policy below (Supabase Free: 500 MB, then read-only)
--   schemas       size per schema (tables + indexes + toast)
--   largest       the 10 largest tables; a partitioned table is reported
--                 once, as the sum of all its partitions (with indexes)
--
-- Policy (docs/lde/CAPACITY.md):
--   warn      >= 300 MB  plan: prune, compact, or move history off Free
--   stop      >= 400 MB  LDE imports refuse to start (lde_capacity_status)
--   critical  >= 425 MB  imminent read-only mode; act now
-- Prints sizes and relation names only — never row contents.
-- =====================================================================
with t as (
  select 300::bigint as warn_mb, least(400, nullif(current_setting('lde.capacity_stop_mb',true),'')::numeric) as stop_mb, 425::bigint as critical_mb, 500::bigint as plan_limit_mb
), db as (
  select pg_database_size(current_database()) as bytes
), rels as (
  -- Every relation with storage, attributed to its logical table: a leaf
  -- partition counts toward its partitioned root. pg_total_relation_size of
  -- a partitioned PARENT is 0, so a partitioned table's size must be summed
  -- over its leaves (each leaf's size includes its indexes and TOAST).
  select c.oid, c.relkind, coalesce(pg_partition_root(c.oid), c.oid) as table_oid, pg_total_relation_size(c.oid) as bytes
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r','m','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'
), tables as (
  select tn.nspname as schema, tc.relname as name, sum(r.bytes) as bytes,
         count(*) filter (where r.oid <> r.table_oid) as partitions
  from rels r join pg_class tc on tc.oid = r.table_oid join pg_namespace tn on tn.oid = tc.relnamespace
  group by tn.nspname, tc.relname
)
select json_build_object(
  'status', case
      when db.bytes >= t.critical_mb * 1048576 then 'critical'
      when db.bytes >= t.stop_mb * 1048576 then 'stop'
      when db.bytes >= t.warn_mb * 1048576 then 'warn'
      else 'ok' end,
  'database_mb', round(db.bytes / 1048576.0, 1),
  'headroom_to_stop_mb', round((t.stop_mb * 1048576 - db.bytes) / 1048576.0, 1),
  'thresholds', json_build_object('warn_mb', t.warn_mb, 'stop_mb', t.stop_mb, 'critical_mb', t.critical_mb, 'plan_limit_mb', t.plan_limit_mb),
  'schemas', (select json_object_agg(schema, round(s / 1048576.0, 2)) from (select schema, sum(bytes) s from tables group by schema) x),
  'largest', (select json_agg(json_build_object('relation', schema || '.' || name, 'mb', round(bytes / 1048576.0, 2), 'partitions', partitions) order by bytes desc)
              from (select * from tables order by bytes desc limit 10) y)
)
from db, t;
