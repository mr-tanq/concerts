-- =====================================================================
-- LDE production deployment verification — READ-ONLY.
--
-- One SELECT. Safe to run in the Supabase SQL editor (as postgres) before
-- and after every deployment step. It detects which stage the database is
-- at (baseline, lde1a, lde1b, lde4b, lde5, lde6b, lde6c, lde6d) and checks every invariant that stage
-- must hold. Each row: check, ok, detail. The first row ("ALL") is true only
-- if every other row is.
--
-- Covers: relay and ambient remote unchanged (function bodies, execute
-- grants, RLS), LDE.1a hardening, the vault's RLS and grants, RPC
-- permissions (authenticated-only, two device RPCs anon-only), definer
-- search_path pinning, API schema exposure (nothing new in `public` but
-- lde_* functions; no API access to `lde` or `private`), ingestion off,
-- no paired devices, capacity. Prints names, counts and sizes only: never
-- row contents.
--
-- Tested at every stage, and against deliberately broken states, in
-- scripts/lde/db/deploy-rehearsal.test.mjs. See docs/lde/PRODUCTION_DEPLOYMENT.md.
-- =====================================================================
with
stage as (
  select case
    when to_regprocedure('public.lde_artist_tracks_around(text[],date,integer)') is not null then 'lm2t'
    when to_regclass('lde.auto_state') is not null then 'lde6d'
    when to_regprocedure('public.lde_listening_history(text,integer,date,date,text[],text)') is not null then 'lde6c'
    when to_regclass('lde.proj_week') is not null then 'lde6b'
    when to_regclass('lde.proj_runs') is not null then 'lde5'
    when to_regclass('lde.ingest_devices') is not null then 'lde4b'
    when to_regnamespace('lde') is not null then 'lde1b'
    when (select relrowsecurity from pg_class where oid = 'private.ambient_control'::regclass) then 'lde1a'
    else 'baseline' end as s
),
lvl as (
  select s, case s when 'baseline' then 0 when 'lde1a' then 1 when 'lde1b' then 2 when 'lde4b' then 3 when 'lde5' then 4 when 'lde6b' then 5 when 'lde6c' then 6 when 'lde6d' then 7 else 8 end as n from stage
),
relay_fp(fn, md5) as (values
  ('public.ack_ambient_control', 'b54e880ba5f3c698523d20913b87c234'),
  ('public.provision_ambient_control', '29b1b2619a497ee6265ec6c8ead31d53'),
  ('public.publish_playback', '72510a8622722b3614cf99b8913cce1f'),
  ('public.read_ambient_control', '539cea2911c464c767a81976f19e6544'),
  ('public.read_ambient_control_status', '4d39dbae5986af8cfaf979a1079658d7'),
  ('public.read_playback', '03a604a78eb6bba1aba9a59ac49788cd'),
  ('public.set_ambient_control', '170a42ff000af029ed3ab4d3d6105d0e'),
  ('public.stamp_status_change', 'e94ed12d2999345893e237201722ca24'),
  ('public.touch_updated_at', '61809ad482c215a462d83da18d0e56e7')
),
relay_exec(fn, roles) as (values
  ('public.publish_playback', 'anon,service_role'),
  ('public.read_playback', 'anon,service_role'),
  ('public.ack_ambient_control', 'anon,authenticated,service_role'),
  ('public.provision_ambient_control', 'anon,authenticated,service_role'),
  ('public.read_ambient_control', 'anon,authenticated,service_role'),
  ('public.read_ambient_control_status', 'anon,authenticated,service_role'),
  ('public.set_ambient_control', 'anon,authenticated,service_role')
),
pub_fn as (
  select p.oid, 'public.' || p.proname as fn, p.proname, p.prosecdef, p.proconfig,
    (select string_agg(r, ',' order by r) from unnest(array['anon','authenticated','service_role']) r
      where has_function_privilege(r, p.oid, 'EXECUTE')) as roles,
    exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as to_public
  from pg_proc p where p.pronamespace = 'public'::regnamespace
),
lde_rpc as (select * from pub_fn where proname like 'lde\_%'),
api_roles(r) as (values ('anon'), ('authenticated'), ('service_role')),
lde_rel as (
  select c.oid, c.relname, c.relkind, c.relrowsecurity, c.relispartition
  from pg_class c where c.relnamespace = to_regnamespace('lde') and c.relkind in ('r','p','v','m','S','f')
),
checks(check_name, ok, detail) as (
  select 'stage', true, (select s from stage)

  union all
  select 'relay_function_bodies_unchanged',
    count(*) filter (where md5(p.prosrc) = f.md5) = 9,
    count(*) filter (where md5(p.prosrc) = f.md5) || '/9 match the production fingerprint'
  from relay_fp f left join pg_proc p on p.pronamespace = 'public'::regnamespace and 'public.' || p.proname = f.fn

  union all
  select 'relay_execute_grants_unchanged',
    count(*) filter (where pf.roles = e.roles and not pf.to_public) = 7,
    coalesce(string_agg(e.fn || '=' || coalesce(pf.roles, '-'), '; ') filter (where pf.roles is distinct from e.roles or pf.to_public), 'all 7 as fingerprinted')
  from relay_exec e left join pub_fn pf on pf.fn = e.fn

  union all
  select 'relay_tables_rls',
    bool_and(c.relrowsecurity), string_agg(c.oid::regclass::text || '=' || c.relrowsecurity, ', ' order by c.oid::regclass::text)
  from pg_class c where c.oid in ('private.transport_devices'::regclass, 'private.current_playback'::regclass,
    'public.artists'::regclass, 'public.concerts'::regclass, 'public.concert_artists'::regclass, 'public.discovery_exclusions'::regclass)

  union all
  select 'lde1a_ambient_control_rls',
    (select relrowsecurity from pg_class where oid = 'private.ambient_control'::regclass) = ((select n from lvl) >= 1),
    'rls=' || (select relrowsecurity from pg_class where oid = 'private.ambient_control'::regclass) || ', expected ' || ((select n from lvl) >= 1)

  union all
  select 'lde1a_trigger_search_path',
    count(*) filter (where proconfig is not null) = case when (select n from lvl) >= 1 then 2 else 0 end,
    string_agg(proname || '=' || coalesce(array_to_string(proconfig, ' '), 'unset'), '; ' order by proname)
  from pg_proc where pronamespace = 'public'::regnamespace and proname in ('touch_updated_at', 'stamp_status_change')

  union all
  select 'private_schema_not_api_accessible',
    not bool_or(has_schema_privilege(r, 'private', 'USAGE')), coalesce(string_agg(r, ',') filter (where has_schema_privilege(r, 'private', 'USAGE')), 'no API role has USAGE')
  from api_roles

  union all
  -- API exposure: PostgREST serves `public`. Nothing new may appear there
  -- except functions, and every new function must be an lde_* RPC.
  select 'public_relations_unchanged',
    count(*) = 9 and bool_and(c.relname in ('artists','concerts','concert_artists','discovery_exclusions',
      'archive_by_year','archive_overview','archive_top_artists','archive_top_cities','archive_top_venues')),
    count(*) || ' tables/views in public (expected the 9 legacy ones)'
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','f')

  union all
  select 'public_functions_expected',
    count(*) = 9 + case (select n from lvl) when 2 then 19 when 3 then 26 when 4 then 36 when 5 then 37 when 6 then 38 when 7 then 40 when 8 then 41 else 0 end
      and count(*) filter (where proname like 'lde\_%') = case (select n from lvl) when 2 then 19 when 3 then 26 when 4 then 36 when 5 then 37 when 6 then 38 when 7 then 40 when 8 then 41 else 0 end,
    count(*) || ' functions (' || count(*) filter (where proname like 'lde\_%') || ' lde_*)'
  from pub_fn

  union all
  select 'lde_rpcs_definer_pinned_search_path',
    coalesce(bool_and(prosecdef and coalesce(proconfig @> array['search_path=pg_catalog, pg_temp'], false)), true),
    coalesce(string_agg(proname, ', ') filter (where not (prosecdef and coalesce(proconfig @> array['search_path=pg_catalog, pg_temp'], false))), 'all definer, search_path = pg_catalog, pg_temp')
  from lde_rpc

  union all
  select 'lde_rpc_permissions',
    coalesce(bool_and(not to_public and coalesce(roles, '') =
      case when proname in ('lde_device_pair', 'lde_device_upload') then 'anon' else 'authenticated' end), true),
    coalesce(string_agg(proname || '=' || coalesce(roles, '-') || case when to_public then '+PUBLIC' else '' end, '; ')
      filter (where to_public or coalesce(roles, '') <> case when proname in ('lde_device_pair', 'lde_device_upload') then 'anon' else 'authenticated' end),
      'device RPCs anon only; all others authenticated only; none PUBLIC')
  from lde_rpc

  union all
  select 'lde_schema_not_api_accessible',
    to_regnamespace('lde') is null or not bool_or(has_schema_privilege(r, to_regnamespace('lde'), 'USAGE') or has_schema_privilege(r, to_regnamespace('lde'), 'CREATE')),
    case when to_regnamespace('lde') is null then 'no lde schema yet'
      else coalesce(string_agg(r, ',') filter (where has_schema_privilege(r, to_regnamespace('lde'), 'USAGE') or has_schema_privilege(r, to_regnamespace('lde'), 'CREATE')), 'no API role has USAGE or CREATE') end
  from api_roles

  union all
  select 'lde_no_table_grants_to_api_roles',
    count(*) = 0, coalesce(string_agg(distinct relname, ', '), 'none')
  from lde_rel, api_roles
  where has_table_privilege(r, oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     or (relkind = 'S' and has_sequence_privilege(r, oid, 'USAGE,SELECT,UPDATE'))

  union all
  select 'lde_internal_functions_not_executable',
    count(*) = 0, coalesce(string_agg(distinct p.proname, ', '), 'none executable by API roles or PUBLIC')
  from pg_proc p, api_roles
  where p.pronamespace = to_regnamespace('lde')
    and (has_function_privilege(r, p.oid, 'EXECUTE') or exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0))

  union all
  select 'lde_tables_rls_and_policies',
    coalesce(bool_and(relrowsecurity and (relispartition or exists (select 1 from pg_policy pol where pol.polrelid = lde_rel.oid))), true),
    count(*) filter (where relkind in ('r','p')) || ' tables; missing: ' ||
      coalesce(string_agg(relname, ', ') filter (where not (relrowsecurity and (relispartition or exists (select 1 from pg_policy pol where pol.polrelid = lde_rel.oid)))), 'none')
  from lde_rel where relkind in ('r','p')

  union all
  -- Activation stays off: no owner has device ingestion on, no device is
  -- paired, no pairing code is waiting. Once the owner activates Companion
  -- history sync (docs/lde/HISTORY_SYNC_ACTIVATION.md) this check reports
  -- false BY DESIGN; every other check must still be ok, and
  -- lde-history-sync-status.sql takes its place.
  select 'lde4b_ingestion_disabled',
    (select n from lvl) < 3 or (
      (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.owner_state where device_ingest_enabled', false, true, '')))[1]::text = '0'
      and (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.ingest_devices where revoked_at is null', false, true, '')))[1]::text = '0'
      and (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.pairing_codes', false, true, '')))[1]::text = '0'),
    case when (select n from lvl) < 3 then 'not deployed'
      else 'owners with ingestion on: ' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.owner_state where device_ingest_enabled', false, true, '')))[1]::text
        || ', active devices: ' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.ingest_devices where revoked_at is null', false, true, '')))[1]::text
        || ', pairing codes: ' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.pairing_codes', false, true, '')))[1]::text end

  union all
  select 'lde4b_staging_index_narrowed',
    (select n from lvl) < 2 or pg_get_indexdef(to_regclass('lde.import_batches_one_staging')) like
      case when (select n from lvl) >= 3 then '%WHERE (status = ''staging''::%' else '%WHERE (status = ANY (ARRAY[''staging''::%' end,
    coalesce(substring(pg_get_indexdef(to_regclass('lde.import_batches_one_staging')) from 'WHERE .*$'), 'not deployed')

  union all
  -- LDE.5: freeing a build also frees its projection runs (the helper is
  -- replaced by LDE.5 and restored by its rollback).
  select 'lde5_build_gc_frees_projections',
    (select n from lvl) < 2 or (coalesce((select prosrc like '%proj_runs%' from pg_proc where oid = to_regprocedure('lde._drop_build_partitions(bigint)')), false)
                                = ((select n from lvl) >= 4)),
    case when (select n from lvl) < 2 then 'not deployed' when (select n from lvl) >= 4 then 'builds drop their projection runs' else 'no projections' end

  union all
  -- LDE.5 follow-up (20261208130000): the coverage report reads the run's
  -- day rows and the raw observation counts the finalize step recorded,
  -- instead of correlated subqueries over every raw observation.
  select 'lde5_coverage_report_bounded',
    (select n from lvl) < 4 or coalesce((select prosrc like '%''observations'', (%' from pg_proc
                                         where oid = to_regprocedure('lde._proj_step_finalize(lde.proj_runs)')), false),
    case when (select n from lvl) < 4 then 'not deployed'
      when coalesce((select prosrc like '%''observations'', (%' from pg_proc where oid = to_regprocedure('lde._proj_step_finalize(lde.proj_runs)')), false)
        then 'follow-up applied' else 'apply 20261208130000_lde5_coverage_report_plan.sql' end

  union all
  -- LDE.6b: new projection runs are 'p2', partition and plan the weekly
  -- steps, and the step dispatcher runs them; before LDE.6b, none of this.
  select 'lde6b_weekly_series',
    case when (select n from lvl) < 4 then true
      else coalesce((select prosrc like '%''proj_week''%' from pg_proc where oid = to_regprocedure('lde._proj_tables()')), false) = ((select n from lvl) >= 5)
       and coalesce((select prosrc like '%r.version = ''p2''%' and prosrc like '%''k:''%' from pg_proc where oid = to_regprocedure('public.lde_projection_start(text)')), false) = ((select n from lvl) >= 5)
       and coalesce((select prosrc like '%lde._proj_step_week(pr,%' from pg_proc where oid = to_regprocedure('public.lde_projection_step(bigint)')), false) = ((select n from lvl) >= 5)
       and (to_regprocedure('public.lde_weekly_artist_series(integer,integer)') is not null) = ((select n from lvl) >= 5) end,
    case when (select n from lvl) < 4 then 'not deployed' when (select n from lvl) < 5 then 'not applied (LDE.5 only)'
      else 'weekly series: table, steps, p2 runs and read RPC present' end

  union all
  -- LDE.6c: the history RPC is read-only (STABLE), owner-only, and its q1
  -- helper is internal; before LDE.6c, neither exists.
  select 'lde6c_listening_history',
    case when (select n from lvl) < 5 then true
      else (to_regprocedure('public.lde_listening_history(text,integer,date,date,text[],text)') is not null) = ((select n from lvl) >= 6)
       and (to_regprocedure('lde._history_q1(lde.source_kind,integer,integer,smallint)') is not null) = ((select n from lvl) >= 6)
       and coalesce((select provolatile = 's' and prosrc like '%lde._owner()%'
                     from pg_proc where oid = to_regprocedure('public.lde_listening_history(text,integer,date,date,text[],text)')), true) end,
    case when (select n from lvl) < 5 then 'not deployed' when (select n from lvl) < 6 then 'not applied (LDE.6b only)'
      else 'history RPC present, read-only, owner-only' end

  union all
  -- LDE.6d: the automatic processing objects exist (and the tick is a
  -- procedure no API role can run); before LDE.6d, none of them.
  select 'lde6d_auto_processing',
    case when (select n from lvl) < 6 then true
      else (to_regclass('lde.auto_config') is not null and to_regclass('lde.auto_log') is not null) = ((select n from lvl) >= 7)
       and (to_regprocedure('lde.auto_tick(integer)') is not null) = ((select n from lvl) >= 7)
       and (to_regprocedure('public.lde_auto_status()') is not null) = ((select n from lvl) >= 7)
       and coalesce((select prokind = 'p' and not prosecdef and proconfig is null from pg_proc where oid = to_regprocedure('lde.auto_tick(integer)')), true) end,
    case when (select n from lvl) < 6 then 'not deployed' when (select n from lvl) < 7 then 'not applied (LDE.6c only)'
      else 'tick procedure, controls and status present' end

  union all
  -- Informational: is automatic processing scheduled, and for how many
  -- owners is it on? Off (no job, 0 owners) until the owner activates it
  -- (docs/lde/AUTO_PROCESSING.md); on by design afterwards.
  select 'lde6d_auto_schedule',
    true,
    case when to_regclass('lde.auto_config') is null then 'not deployed'
      else 'cron job: ' || case when to_regclass('cron.job') is null then 'pg_cron not installed'
        else coalesce((xpath('/row/s/text()', query_to_xml('select string_agg(schedule || case when active then '''' else '' (inactive)'' end, '', '') as s from cron.job where jobname = ''lde-auto-process''', false, true, '')))[1]::text, 'none') end
        || '; owners enabled: ' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.auto_config where enabled', false, true, '')))[1]::text
        || '; halted: ' || (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.auto_state where halted', false, true, '')))[1]::text end

  union all
  select 'lde5_projection_runs',
    true,
    case when to_regclass('lde.proj_runs') is null then 'not deployed'
      else (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.proj_runs', false, true, '')))[1]::text || ' projection runs' end

  union all
  -- Informational: no real history is imported as part of deployment.
  select 'lde_history_rows',
    true,
    case when to_regclass('lde.observations') is null then 'not deployed'
      else (xpath('/row/c/text()', query_to_xml('select count(*) as c from lde.observations', false, true, '')))[1]::text || ' observation rows' end

  union all
  select 'capacity',
    pg_database_size(current_database()) < 300::bigint * 1048576,
    round(pg_database_size(current_database()) / 1048576.0, 1) || ' MB (warn at 300, imports stop at ' || case when to_regprocedure('lde._capacity()') is null then '400 (policy)'
      else (xpath('/row/c/text()', query_to_xml($q$select lde._capacity()->>'stop_mb' as c$q$, false, true, '')))[1]::text end || ', Free plan limit 500)'

  union all
  select 'server_version', current_setting('server_version_num')::int >= 150000, current_setting('server_version')

  union all
  select 'migration_history', true,
    case when to_regclass('supabase_migrations.schema_migrations') is null then 'no migration table'
      else (xpath('/row/c/text()', query_to_xml('select count(*) as c from supabase_migrations.schema_migrations', false, true, '')))[1]::text || ' recorded' end
)
select 'ALL' as check_name, bool_and(ok) as ok, count(*) filter (where not ok) || ' failing' as detail from checks
union all
select * from checks;
