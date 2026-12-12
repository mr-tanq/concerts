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
| D-12 | *Found 2026-12-12:* production applied the similarity SQL (S3 cache, private HTTP transport, S4 refresh, S5 hidden suggestions) as four rows in `supabase_migrations.schema_migrations`, and `pg_cron` as one more, but the repository keeps these as `supabase/ops/` files, not in `supabase/migrations/` | Process | Kept in `ops/` on purpose: the DB test harness loads every file in `migrations/` at bootstrap, the `http` extension is not available there, and the similarity tests load these files themselves with a stubbed transport. The ledger below records every applied row and its file; `scripts/lde-production-ledger.test.mjs` pins their hashes |
| D-13 | *Found 2026-12-12:* the Supabase security advisor warns that `lde.auto_tick` has a mutable `search_path` (`function_search_path_mutable`) | Accepted, no change | `lde.auto_tick` is a `SECURITY INVOKER` procedure that commits after every unit of work. PostgreSQL forbids `COMMIT` in a procedure with a `SET` clause ("invalid transaction termination"), so the advisor's fix would stop automatic processing. Instead the body pins `search_path` to `pg_catalog, pg_temp` with `set_config(..., true)` at the start and again at the top of each unit, after the previous commit, and every name it uses is schema-qualified. Execution is revoked from `public`, `anon`, `authenticated` and `service_role`; production showed `proacl = {postgres=X/postgres}`, `prosecdef = false`, `proconfig` empty. Tests: `scripts/lde/db/auto-tick-search-path.test.mjs` (a `SET` clause breaks `COMMIT`; the pins are in place) and `scripts/lde/db/auto-processing.test.mjs` (shape and role denials). Do not attach a `SET` clause to this procedure |

## Production migration ledger (checked 2026-12-12)

Every LDE row in production's `supabase_migrations.schema_migrations`,
the repository file that holds the same SQL, and the MD5 of that SQL.
For each row, the hash of the production statement equals the hash of the file,
so the repository holds exactly what production ran. A file listed here is
**applied**: never edit it. Make a change as a new file, and add its row
here after the owner applies it. `scripts/lde-production-ledger.test.mjs`
fails if an applied file changes.

| Production version | Name | Repository file | MD5 |
|---|---|---|---|
| 20261208180431 | lde1a_harden_ambient_control_rls | `supabase/migrations/20261206090000_lde1a_harden_ambient_control_rls.sql` | `809368485dd442841ab1383a405f9750` |
| 20261208180438 | lde1a_legacy_trigger_search_path | `supabase/migrations/20261206090100_lde1a_legacy_trigger_search_path.sql` | `2c12227e6f3f81e9e8b6d222ad95d601` |
| 20261208180629 | lde1b_listening_vault | `supabase/migrations/20261206100000_lde1b_listening_vault.sql` | `3898dae43bed2ffd0e6f594e171e5260` |
| 20261208180642 | lde4b_device_history_ingest | `supabase/migrations/20261208090000_lde4b_device_history_ingest.sql` | `9f7bbdaad8a11bb03e2a539774294871` |
| 20261208222704 | lde5_projections | `supabase/migrations/20261208120000_lde5_projections.sql` | `38ae130ea5281b2a71e4b2d7ac819462` |
| 20261208222710 | lde5_coverage_report_plan | `supabase/migrations/20261208130000_lde5_coverage_report_plan.sql` | `dcccc1a4ae37281b27813bb414eb2533` |
| 20261209010319 | lde6b_weekly_artist_series | `supabase/migrations/20261209090000_lde6b_weekly_artist_series.sql` | `a269923d839dcd78c7ddc1a42502f947` |
| 20261210014957 | lde6c_listening_history | `supabase/migrations/20261210090000_lde6c_listening_history.sql` | `463367e4d37f1f3b41fedfc6847323ad` |
| 20261210105450 | lde6d_auto_processing | `supabase/migrations/20261211090000_lde6d_auto_processing.sql` | `7ae95d17fad7e080eaf157182829f3e5` |
| 20261210105840 | lde6d_enable_pg_cron | *(no file: one statement, `create extension if not exists pg_cron;`)* | — |
| 20261211071406 | lde3c_reviewed_matcher | `supabase/migrations/20261211090001_lde3c_reviewed_matcher.sql` | `153bc209ac86b345708d4deb1c40ea38` |
| 20261212002518 | lde_similarity_cache_s3 | `supabase/ops/similarity-cache-deploy.sql` | `044a989b68ce166ee0f31183d5af86df` |
| 20261212004648 | lde_similarity_refresh_private_http | `supabase/ops/similarity-refresh-http.sql` | `7e8d8ed9c5c77b071c16c80bb08f7ef5` |
| 20261212004658 | lde_similarity_refresh_core | `supabase/ops/similarity-refresh-core.sql` | `85ac6f511566b5e05110f37c258809c2` |
| 20261212013426 | lde_similarity_hidden_s5 | `supabase/ops/similarity-hidden-deploy.sql` | `f88030a546cd99d8d58f731110105bb9` |
| 20261212210758 | lde_similarity_identity_s6_http | `supabase/ops/similarity-identity-s6-http.sql` | `fc6c409c256a24f525bcd94ec1eaf840` |
| 20261212210922 | lde_similarity_identity_s6 | `supabase/ops/similarity-identity-s6.sql` | `67c3bca746001d7d7d28cecd237984d8` |

**Operations applied outside the migration history** (not rows in
`schema_migrations`; checked in `cron.job` and the owner tables):

| Operation | File | State on 2026-12-12 |
|---|---|---|
| LDE.6d key 1: jobs `lde-auto-process` (every 5 min) and `lde-auto-trim` (daily 03:17 UTC) | `supabase/ops/lde-auto-schedule.sql` | Scheduled, active |
| LDE.6d key 2: owner switch | `supabase/ops/lde-auto-owner.sql` / `lde_auto_configure` | Enabled |
| Similarity refresh: owner config and job `lde-similarity-refresh` (every 3 min) | `supabase/ops/similarity-refresh-enable.sql` | Enabled, active |
| Cron history trim widened to every `lde-*` job | `supabase/ops/cron-trim-all-lde.sql` | Deployed and verified by the owner (12 Dec 2026). Do not apply again |

Before the trim was widened, `lde-auto-trim` deleted the run history of only
its own two jobs, and the history of `lde-similarity-refresh` (about 480 runs
a day) was never deleted.

**Similarity S6, applied 12 December 2026** (owner approval, fresh verified
backup): `similarity-identity-s6-http.sql` then `similarity-identity-s6.sql`
(ledger rows above). The refresh was paused during the change and resumed
after verification; its first S6 tick was set to start after the existing
MusicBrainz/ListenBrainz pause ended (13 December, 00:52 UTC). Rollback:
`supabase/ops/similarity-identity-s6-rollback.sql`
([SIMILARITY_ENGINE.md](SIMILARITY_ENGINE.md), *S6*).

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
