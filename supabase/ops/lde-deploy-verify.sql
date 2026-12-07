-- =====================================================================
-- LDE production deployment check — READ-ONLY. Safe to run at any time in
-- the Supabase SQL editor, via psql, or inside `begin transaction read only`.
--
-- Run it BEFORE step 1 and AFTER every step of docs/lde/PRODUCTION_DEPLOYMENT.md.
-- It returns one JSON document:
--   stage    baseline | step1 | step2 | step3 | unexpected
--   ok       true when every check that applies to the detected stage passes
--   checks   [{id, step, ok, got}]; step 0 = must hold at every stage
--
-- It reads catalog metadata, md5 hashes of function bodies and row COUNTS
-- only, never row contents. Expected hashes are the live fingerprint
-- captured on 6 December 2026 (supabase/baseline/live-fingerprint.json) and
-- re-confirmed unchanged on 7 December 2026.
-- =====================================================================
with
fp(fn, md5) as (values
  ('public.publish_playback',            '72510a8622722b3614cf99b8913cce1f'),
  ('public.read_playback',               '03a604a78eb6bba1aba9a59ac49788cd'),
  ('public.set_ambient_control',         '170a42ff000af029ed3ab4d3d6105d0e'),
  ('public.read_ambient_control',        '539cea2911c464c767a81976f19e6544'),
  ('public.read_ambient_control_status', '4d39dbae5986af8cfaf979a1079658d7'),
  ('public.ack_ambient_control',         'b54e880ba5f3c698523d20913b87c234'),
  ('public.provision_ambient_control',   '29b1b2619a497ee6265ec6c8ead31d53'),
  ('public.touch_updated_at',            '61809ad482c215a462d83da18d0e56e7'),
  ('public.stamp_status_change',         'e94ed12d2999345893e237201722ca24')
),
live as (
  select n.nspname || '.' || p.proname as fn, md5(p.prosrc) as md5
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname || '.' || p.proname in (select fn from fp)
),
api(r) as (values ('anon'), ('authenticated'), ('service_role')),
lde_fns as (
  select p.oid, p.proname, p.prosecdef, p.proconfig
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname like 'lde\_%'
),
lde_tables as (
  select c.oid, c.relname, c.relrowsecurity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'lde' and c.relkind in ('r', 'p')
),
s as (
  select
    (select relrowsecurity from pg_class where oid = 'private.ambient_control'::regclass) as ambient_rls,
    exists (select 1 from api where has_table_privilege(api.r, 'private.ambient_control', 'SELECT,INSERT,UPDATE,DELETE')) as ambient_api_grant,
    (select bool_and(coalesce(p.proconfig, '{}') = '{"search_path=\"\""}') from pg_proc p
       where p.oid in ('public.touch_updated_at()'::regprocedure, 'public.stamp_status_change()'::regprocedure)) as triggers_pinned,
    (select bool_and(p.proconfig is null) from pg_proc p
       where p.oid in ('public.touch_updated_at()'::regprocedure, 'public.stamp_status_change()'::regprocedure)) as triggers_unpinned,
    exists (select 1 from pg_namespace where nspname = 'lde') as lde_schema,
    (select count(*) from lde_fns) as lde_rpcs
),
checks(id, step, ok, got) as (
  -- step 0: invariants (every stage)
  select 'postgres_17', 0, current_setting('server_version_num')::int >= 170000, to_jsonb(current_setting('server_version'))
  union all
  select 'relay_and_ambient_bodies_unchanged', 0,
         (select count(*) from fp join live using (fn) where fp.md5 = live.md5) = (select count(*) from fp),
         (select coalesce(jsonb_agg(fp.fn), '[]') from fp left join live using (fn) where live.md5 is distinct from fp.md5)
  union all
  select 'relay_execute_anon_and_service_only', 0,
         (select bool_and(has_function_privilege('anon', p.oid, 'EXECUTE') and has_function_privilege('service_role', p.oid, 'EXECUTE')
                          and not has_function_privilege('authenticated', p.oid, 'EXECUTE'))
          from pg_proc p where p.oid in ('public.publish_playback(text,integer,text,bigint,jsonb,timestamptz,boolean)'::regprocedure,
                                         'public.read_playback(text)'::regprocedure)),
         null
  union all
  select 'private_schema_not_usable_by_api', 0,
         not exists (select 1 from api where has_schema_privilege(api.r, 'private', 'USAGE')), null
  union all
  select 'relay_rows_present', 0,
         (select count(*) from private.transport_devices) > 0,
         jsonb_build_object('transport_devices', (select count(*) from private.transport_devices),
                            'current_playback', (select count(*) from private.current_playback),
                            'ambient_control', (select count(*) from private.ambient_control))
  union all
  select 'database_below_warn_300mb', 0, pg_database_size(current_database()) < 300::bigint * 1048576,
         to_jsonb(round(pg_database_size(current_database()) / 1048576.0, 2))
  -- step 1: private.ambient_control RLS on, no API grants
  union all select 'ambient_control_rls_enabled', 1, s.ambient_rls, to_jsonb(s.ambient_rls) from s
  union all select 'ambient_control_no_api_table_grants', 1, not s.ambient_api_grant, to_jsonb(s.ambient_api_grant) from s
  -- step 2: legacy triggers pinned
  union all select 'legacy_triggers_search_path_pinned', 2, coalesce(s.triggers_pinned, false), null from s
  -- step 3: Listening Vault posture (empty, owner-only)
  union all select 'lde_schema_exists', 3, s.lde_schema, null from s
  union all select 'lde_rpc_count_19', 3, s.lde_rpcs = 19, to_jsonb(s.lde_rpcs) from s
  union all
  select 'lde_rpcs_definer_pinned_authenticated_only', 3,
         -- coalesce per row: a NULL proconfig must count as a failure, and bool_and skips NULLs
         coalesce((select bool_and(coalesce(f.prosecdef and f.proconfig = '{"search_path=pg_catalog, pg_temp"}'
                    and has_function_privilege('authenticated', f.oid, 'EXECUTE')
                    and not has_function_privilege('anon', f.oid, 'EXECUTE')
                    and not has_function_privilege('service_role', f.oid, 'EXECUTE'), false)) from lde_fns f), false),
         (select coalesce(jsonb_agg(f.proname), '[]') from lde_fns f where not coalesce(f.prosecdef and f.proconfig = '{"search_path=pg_catalog, pg_temp"}'
                    and has_function_privilege('authenticated', f.oid, 'EXECUTE') and not has_function_privilege('anon', f.oid, 'EXECUTE')
                    and not has_function_privilege('service_role', f.oid, 'EXECUTE'), false))
  union all
  select 'lde_schema_not_usable_by_api', 3,
         -- CASE guarantees has_schema_privilege never sees a missing schema
         (select case when s.lde_schema then not exists (select 1 from api where has_schema_privilege(api.r, 'lde', 'USAGE')) else false end from s), null
  union all
  select 'lde_rls_on_every_table', 3,
         (select count(*) from lde_tables) >= 15 and not exists (select 1 from lde_tables where not relrowsecurity),
         (select coalesce(jsonb_agg(relname), '[]') from lde_tables where not relrowsecurity)
  union all
  select 'lde_no_table_grants_to_api', 3,
         (select s.lde_schema from s) and not exists (select 1 from information_schema.role_table_grants
                    where table_schema = 'lde' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')), null
  union all
  select 'lde_helpers_not_executable_by_api', 3,
         (select s.lde_schema from s) and not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'lde' and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))), null
  union all
  -- exact counts via query_to_xml, evaluated only once the schema exists
  select 'lde_ships_empty', 3, coalesce((x.n = 0), false), to_jsonb(x.n)
  from s, lateral (select case when s.lde_schema then
         (xpath('//row/n/text()', query_to_xml('select (select count(*) from lde.observations) + (select count(*) from lde.import_batches)
                                               + (select count(*) from lde.builds) as n', false, false, '')))[1]::text::bigint end as n) x
),
stage as (
  select case
    when not s.ambient_rls and s.triggers_unpinned and not s.lde_schema then 'baseline'
    when s.ambient_rls and s.triggers_unpinned and not s.lde_schema then 'step1'
    when s.ambient_rls and s.triggers_pinned and not s.lde_schema then 'step2'
    when s.ambient_rls and s.triggers_pinned and s.lde_schema then 'step3'
    else 'unexpected' end as name,
    case when not s.ambient_rls and s.triggers_unpinned and not s.lde_schema then 0
         when s.ambient_rls and s.triggers_unpinned and not s.lde_schema then 1
         when s.ambient_rls and s.triggers_pinned and not s.lde_schema then 2
         when s.ambient_rls and s.triggers_pinned and s.lde_schema then 3 else 99 end as n
  from s
)
select jsonb_build_object(
  'stage', stage.name,
  'ok', stage.n <> 99 and not exists (select 1 from checks where checks.step <= stage.n and not coalesce(checks.ok, false)),
  'checks', (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', id, 'step', step,
                 'ok', case when step <= stage.n then ok end, 'pending', step > stage.n, 'got', got)) order by step, id) from checks)
) as lde_deploy_verify
from stage;
