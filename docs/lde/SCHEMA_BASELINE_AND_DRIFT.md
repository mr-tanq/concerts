# Live schema baseline and drift (LDE.1a)

Captured 6 December 2026 from the live `concerts` project (PostgreSQL 17.6,
eu-west-1, Free plan) by **read-only** catalog inspection: `pg_get_functiondef`,
`pg_get_constraintdef`, `pg_get_indexdef`, `pg_get_triggerdef`, `pg_policy`,
`information_schema` grants and `has_function_privilege`. No data was read
beyond row counts. Nothing was changed in production.

| Artifact | Purpose |
|---|---|
| `supabase/baseline/20261206_live_schema_baseline.sql` | Reconstruction of the deployed `private` and `public` application schemas. **Never apply it to production.** It is the starting point of every isolated test cluster |
| `supabase/baseline/live-fingerprint.json` | md5 of every function body, execute grants, RLS flags and row counts in production. It contains no data |
| `supabase/tests/supabase_shim.sql` | The parts of Supabase our SQL needs (API roles, `auth.uid()`, `extensions`, default privileges), **for test clusters only** |
| `scripts/lde/db/baseline.test.mjs` | Proves the baseline matches production byte-for-byte (function bodies, grants, RLS), and that the hardening migrations change no behaviour |

## Drift: live vs repository

| # | Finding | Severity | Resolution |
|---|---|---|---|
| D-1 | *Corrected 2026-12-08:* `supabase_migrations.schema_migrations` holds 7 rows from August 2026 (`phase1b2_*`, `ambient_*`) and none since; it was recorded here as **empty**. Production was built by pasting SQL into the dashboard, so no migration history exists | Process | `supabase/migrations/` starts with LDE.1a. The baseline file is the recorded starting point. Migrations are applied by hand through the SQL editor, in filename order, by the owner (see *Deployment* below) |
| D-2 | `private.ambient_control`, its five RPCs (`set_ambient_control`, `read_ambient_control`, `read_ambient_control_status`, `ack_ambient_control`, `provision_ambient_control`) and the legacy `public` model (`artists`, `concerts`, `concert_artists`, `discovery_exclusions`, `concert_status` enum, five `archive_*` views, two trigger functions) have **no SQL in the repository** | High (unreviewable) | Now recorded verbatim in the baseline. Function bodies are byte-identical (md5 test) |
| D-3 | `private.ambient_control` has **RLS disabled**. This is the critical `rls_disabled_in_public`-class advisor finding | Critical (advisor), not reachable today: `anon`/`authenticated` have no USAGE on `private` | Migration `20261206090000_lde1a_harden_ambient_control_rls.sql` enables RLS and revokes table privileges. The definer RPCs run as the table owner and are unaffected. Tested: identical RPC results before and after, and defence in depth if a grant is ever added by mistake |
| D-4 | `provision_ambient_control` inserts `capability = 'control'`, but the live `transport_devices_capability_check` only allows `'write'`/`'read'`, so **provisioning always fails** (SQLSTATE 23514). The web app authorises `set`/`status` with the *read* secret, so this path is dead code | Medium (latent bug) | **Not changed.** Preserving behaviour was required. The test pins the current failure. Fixing it (widening the CHECK, or deleting the function) is an owner decision |
| D-5 | The ambient RPCs are executable by `authenticated` (Supabase's default privileges). The relay RPCs revoke that | Low | Recorded. No `authenticated` sessions exist today. LDE.1b introduces owner sessions, so revoking `authenticated` from the ambient RPCs is recommended as a follow-up once the owner confirms the web app never calls them signed in |
| D-6 | `anon` and `authenticated` hold **ALL** privileges, including TRUNCATE, on the legacy `public` tables (defaults). RLS policies `owner_id = auth.uid()` protect rows, but TRUNCATE is not subject to RLS | Low through the API: PostgREST never issues TRUNCATE. It is a defence-in-depth gap | Tables are empty. **Recommendation:** retire the legacy model (it is not used by the app; `supabase/migration.sql` was a one-time import) or revoke TRUNCATE/REFERENCES/TRIGGER from API roles. Left unchanged here, because it is outside LDE scope and needs an owner decision |
| D-7 | `public.touch_updated_at()` and `public.stamp_status_change()` have a mutable `search_path` (advisor WARN) | Low | Migration `20261206090100_lde1a_legacy_trigger_search_path.sql` pins `search_path = ''`. The bodies only touch `NEW` and call `now()` (`pg_catalog`), so behaviour is unchanged. Tested |
| D-8 | Live relay functions (`publish_playback`, `read_playback`) equal `android-companion/supabase/phase1b2_transport.sql`, apart from comments | — | No drift |
| D-9 | Auth: leaked-password protection is disabled (advisor WARN) | Low | Relevant once owner sign-in exists (LDE.1b). Enable it in Dashboard → Auth when sessions go live |
| D-10 | PostgREST exposed schemas cannot be read from SQL | Verify | **Deployment prerequisite:** confirm in Dashboard → API settings that `private` and `lde` are *not* exposed |
| D-11 | *Found 2026-12-08:* the baseline gave `PUBLIC` EXECUTE on the five ambient RPCs; production grants EXECUTE only to `postgres`, `anon`, `authenticated` and `service_role` | Low (reconstruction) | Baseline corrected (explicit `revoke … from public`). Effective access for the API roles is unchanged; `supabase/ops/lde-deploy-verify.sql` checks it |

## Restore hazard found while testing (affects every Supabase restore)

Supabase sets **default privileges** so that every table or function the
`postgres` role creates in `public` is granted to `anon`, `authenticated`
and `service_role`. `pg_dump` records ACLs relative to PostgreSQL's built-in
default, not relative to those default privileges. A plain `pg_restore`
into a Supabase project would therefore **widen** grants. For example, the
relay RPCs would become callable by `authenticated`.
`scripts/lde/backup/lde-backup.mjs` corrects this: after creating the
objects, and in the same transaction, it revokes the API roles' privileges
on the restored objects, then replays the archive's own ACL. The test
compares exact ACLs of every table, sequence, view and function.

## Deployment of the LDE.1a migrations

These migrations are **prepared, not applied**. The owner applies them in
order in the Supabase SQL editor, then checks:

1. `20261206090000_lde1a_harden_ambient_control_rls.sql`
2. `20261206090100_lde1a_legacy_trigger_search_path.sql`
3. Verify:
   - the ambient remote toggles from the web and the phone acknowledges it;
   - the relay shows phone playback on the web;
   - advisors no longer report `ambient_control` or the two `search_path` warnings;
   - `select relrowsecurity from pg_class where oid = 'private.ambient_control'::regclass` returns `t`.
4. Rollback, if anything misbehaves:
   - `alter table private.ambient_control disable row level security;`
   - `alter function public.touch_updated_at() reset search_path;`
   - `alter function public.stamp_status_change() reset search_path;`
