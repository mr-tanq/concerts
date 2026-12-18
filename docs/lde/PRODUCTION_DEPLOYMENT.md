# Listening Vault production deployment (LDE.1a + LDE.1b + LDE.4b + LDE.5 + LDE.6b)

> **Current status:** see the [dated roadmap](ROADMAP.md). The initial empty-vault
> deployment and gate tables below are historical records. The vault is now
> populated and processing; do not replay these initial setup/activation steps.
> Future SQL changes still require separate approval, backup, rehearsal, capacity
> and rollback checks.

Status, 8 December 2026: **deployed.** The owner applied LDE.1a, LDE.1b and
LDE.4b after a verified encrypted backup and the API exposure check. All 21
checks of `lde-deploy-verify.sql` passed at stage `lde4b`. The Mirror and the
Ambient Remote were tested manually afterwards and work. The vault is empty:
ingestion and Companion activation stay off, and nothing has been imported.

LDE.5 (projections) is **deployed** too: the owner applied both LDE.5
migrations after a fresh verified backup, and all 24 checks passed at stage
`lde5`; the Mirror and the Ambient Remote were tested manually afterwards and
work (section 8). Production is at stage `lde5`.

LDE.6 (Self integration, flagged) needs **no migration** and changes nothing
in production: section 9 and [SELF_INTEGRATION.md](SELF_INTEGRATION.md).

LDE.6b (weekly artist series) is **deployed** as reported by the owner (9 December
2026): stage `lde6b`, 25/25 checks of `lde-deploy-verify.sql` true (section 10).

Companion history sync is **prepared for a single-owner activation, not
activated** (section 11 and [HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md)):
production ingestion stays off until gates G1 to G6 are met.

| Gate | State |
|---|---|
| A. Encrypted backup | **Done (owner, 8 December 2026):** created and verified on the owner's phone (Termux), PostgreSQL 18.7 client against the 17.6 server. 51,286 bytes, 7 tables, 6 rows, schemas `private` and `public`; manifest verification passed. This matches section 1: 3 `private` tables with 4 + 1 + 1 rows and 4 empty `public` tables. Restoring it needs PostgreSQL **18 or newer** client tools (section 2) |
| B. API exposure check | **Done** (owner, 8 December 2026): `lde` and `private` are not exposed |
| C. Apply | **Done** (owner, 8 December 2026): stage `lde4b`, 21/21 checks true; relay, Mirror and Ambient Remote verified manually |
| LDE.5 apply | **Done** (owner, 8 December 2026): fresh backup; both migrations; stage `lde5`, 24/24 checks true; Mirror and Ambient Remote verified manually |
| LDE.6 | No migration. Owner sign-in prerequisites in section 9; the flag stays off by default |
| LDE.6b apply | **Reported done** (owner, 9 December 2026): stage `lde6b`, 25/25 checks true |
| Ingestion / Companion activation | Stays off. Activation runbook ready (section 11); gates G1 (real-device validation), G2, G4 and G6 open |

What is deployed:

| Step | Files | Effect |
|---|---|---|
| LDE.1a | `20261206090000_lde1a_harden_ambient_control_rls.sql`, `20261206090100_lde1a_legacy_trigger_search_path.sql` | RLS on `private.ambient_control`; pinned `search_path` on two legacy trigger functions. No behaviour change |
| LDE.1b | `20261206100000_lde1b_listening_vault.sql` | The `lde` schema (empty) and 19 owner-only `lde_*` RPCs |
| LDE.4b | `20261208090000_lde4b_device_history_ingest.sql` | Device pairing and ingestion tables (empty), 7 `lde_device_*` RPCs. Ingestion **off** for every owner; no device can upload |
| LDE.5 | `20261208120000_lde5_projections.sql`, `20261208130000_lde5_coverage_report_plan.sql` | Projection tables (empty; no build exists, so no projection has run) and the owner-only projection RPCs |

What stays off afterwards: owner ingestion (`device_ingest_enabled = false`),
every device (none exist; no pairing code exists), the Companion
(`HistorySyncActivation.ACTIVATION_ALLOWED = false`), and all imports. No
history is uploaded or imported by this deployment.

## 1. Read-only checks already done on production (8 December 2026)

Run through the Supabase connector, read-only (catalog queries and
`supabase/ops/lde-deploy-verify.sql`; nothing was written):

| Check | Result |
|---|---|
| `lde-deploy-verify.sql` | **ALL true**, stage `baseline`, 21 checks |
| Relay and ambient function bodies | 9/9 identical to `live-fingerprint.json` |
| Execute grants and RLS flags | identical to the fingerprint |
| PostgreSQL | 17.6 |
| Database size | 11.7 MB (warn 300, imports stop 350, Free limit 500) |
| Row counts | `auth.users` 1, `transport_devices` 4, `current_playback` 1, `ambient_control` 1 (as fingerprinted) |
| `lde` objects | none (no schema, no `lde*` relations, types or functions) |
| API roles on `private` | no USAGE |
| `public` | the 9 legacy tables and views, 9 functions; nothing else |
| `postgres` settings | `search_path = "$user", public, extensions` (rehearsed with the same) |
| Event triggers | Supabase's standard ones (`pgrst_ddl_watch` reloads the API schema cache after DDL) |
| Migration history | 7 rows (August 2026: `phase1b2_*`, `ambient_*`); none for LDE. This corrects drift note D-1, which said it was empty |
| Security advisors | `function_search_path_mutable` ×2 (fixed by LDE.1a), `anon/authenticated_security_definer_function_executable` for the 7 relay and ambient RPCs (by design), `rls_enabled_no_policy` ×2 on `private` (by design, definer access only), leaked-password protection off |

Correction found while preparing: the recorded baseline gave `PUBLIC`
execute on the five ambient RPCs. Production does not (only the named roles
have it). The baseline now matches production; the API roles' effective
access is unchanged.

(The section 1 results are the pre-deployment state, kept for reference.)

Not checkable from here: which schemas the Data API exposes (section 3), and
the backup (section 2), which needs the owner's database password and runs on
the owner's own computer.

## 2. Step A (owner): a fresh, verified, encrypted backup. Required

No migration is applied without it. The Free plan has no dashboard backups.
Use the existing tool, `scripts/lde/backup/lde-backup.mjs`
([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).

**Why the owner must do this:** the tool needs the database password, which
is not available to Claude and must not be shared in chat, and the backup
belongs on the owner's own device, outside the (public) repository. The
cloud session also only has PostgreSQL 16 client tools; the tool refuses a
`pg_dump` older than the server (17.6).

Prerequisites on the owner's computer:
1. Node 20 or newer, and a clone of this repository (for the script only).
2. PostgreSQL client tools **17 or newer** (`pg_dump --version`):
   - macOS: `brew install postgresql@17`, then
     `export PG_BIN="$(brew --prefix postgresql@17)/bin"` (the tool uses
     `PG_BIN` if set);
   - Windows: the EDB installer for PostgreSQL 17 ("Command Line Tools"
     only), then `set PG_BIN=C:\Program Files\PostgreSQL\17\bin`;
   - Debian/Ubuntu: `sudo apt install postgresql-client-17` from the PGDG
     repository.
   No account, no cost.
3. The database password: Dashboard → Project Settings → Database (reset it
   there only if it is lost; that does not affect the relay, which uses its
   own device secrets).
4. The **Session pooler** connection string: Dashboard → Connect → Session
   pooler (port 5432, IPv4). Not the transaction pooler (6543), not the
   direct host (IPv6 only on Free).
5. A new passphrase of at least 16 characters, saved in a password manager
   first. **A lost passphrase means a lost backup.**

Commands (outside any git repository; nothing is echoed or stored):

```sh
mkdir -p ~/lm-backups && cd ~/lm-backups
read -rs LDE_DATABASE_URL; export LDE_DATABASE_URL          # paste, Enter
read -rs LDE_BACKUP_PASSPHRASE; export LDE_BACKUP_PASSPHRASE
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs backup --out ~/lm-backups/2026-12-08-pre-lde.ldebak
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs verify --in ~/lm-backups/2026-12-08-pre-lde.ldebak
unset LDE_DATABASE_URL LDE_BACKUP_PASSPHRASE
```

The backup is good when:
- `verify` reports the authentication tag and the manifest hash as valid and
  lists the archive;
- the manifest (`.manifest.json`, counts only) shows `private.transport_devices` 4,
  `private.current_playback` 1, `private.ambient_control` 1 (the values in
  section 1);
- a second copy is kept off the computer (for example an encrypted USB drive
  or personal cloud storage; the file is already encrypted).

Report back only "backup verified" and the manifest's row counts and size,
never the connection string, password or passphrase.

**Client and server versions.** A newer client is fine for taking the
backup (`pg_dump` 18 reads a 17 server). The archive can then only be read by
`pg_restore` 18 or newer, whatever the target server's version; the tool says
so clearly if an older one is used. Restoring into a PostgreSQL 17 server
with the 18 client works: tested in CI by
`scripts/lde/db/backup-cross-version.test.mjs` (job `postgres-17-18`), which
backs up a production-shaped synthetic database (7 tables, 6 rows) and a
deployed vault with an active build on a 17 server with the 18 client,
restores both into empty 17 databases, and checks that functions, grants,
RLS, policies and rows are identical, the relay works, and
`lde-deploy-verify.sql` passes. Planner statistics entries (which a 17
server cannot load) are skipped on restore; ANALYZE rebuilds them.

On Android, Termux works: `pkg install nodejs postgresql`, then the same
commands (keep the backup in Termux's home directory or shared storage, not
inside the repository clone).

## 3. Step B (owner): API schema exposure. Required

Dashboard → Project Settings → Data API → **Exposed schemas** must not
contain `lde` or `private` (normally `public` and `graphql_public`). Leave it
as it is; the vault is reached only through the `public.lde_*` RPCs.

Optional cross-check from any terminal, with the publishable key the web app
already uses (read-only):

```sh
curl -s -H "apikey: <publishable key>" -H "Accept-Profile: lde" https://lsnhmthhtjinyidnojiq.supabase.co/rest/v1/
```

Expected: an error `PGRST106` that lists the exposed schemas without `lde`.

## 4. Step C (after approval): apply, verifying after every step

Order is fixed. Each file is one transaction: if anything fails, nothing of
that file is applied (rehearsed). Paste each file whole into the SQL editor
(Dashboard → SQL Editor, runs as `postgres`) and run it, then run
`supabase/ops/lde-deploy-verify.sql` and check the first row says
`ALL | true` and `stage` says the expected stage.

| # | Run | Expected `stage` | Then |
|---|---|---|---|
| 0 | `lde-deploy-verify.sql` | `baseline`, ALL true | Stop if not |
| 1 | LDE.1a file 1, then file 2 (between them one check fails by design) | `lde1a` | Live relay check (below) |
| 2 | LDE.1b | `lde1b` | |
| 3 | LDE.4b | `lde4b` | `lde4b_ingestion_disabled`: 0 / 0 / 0 |

If Claude applies the migrations instead (with the owner's approval, through
the Supabase connector), it applies the same statements and records them in
`supabase_migrations.schema_migrations`. When pasting in the SQL editor, the
history can be recorded afterwards (optional, keeps the history complete):

```sql
insert into supabase_migrations.schema_migrations (version, name) values
  ('20261206090000', 'lde1a_harden_ambient_control_rls'),
  ('20261206090100', 'lde1a_legacy_trigger_search_path'),
  ('20261206100000', 'lde1b_listening_vault'),
  ('20261208090000', 'lde4b_device_history_ingest')
on conflict do nothing;
```

### After the last step

1. **Relay, live:** play something on the phone; the web shows it. Toggle the
   ambient remote on the web; the phone acknowledges.
2. **Capacity:** `supabase/ops/capacity-check.sql` shows `ok`, about 1 MB
   more than before (rehearsed: under 2 MB).
3. **Advisors** (Dashboard → Advisors → Security). Expected changes:
   - gone: the two `function_search_path_mutable` warnings;
   - new, by design: `anon_security_definer_function_executable` for
     `lde_device_pair` and `lde_device_upload` (they authenticate by device
     token; every failure looks the same), and
     `authenticated_security_definer_function_executable` for the 24 other
     `lde_*` RPCs (each checks `auth.uid()` and touches only the caller's
     rows).
   Any other new finding: stop and roll back.
4. Do **not** call `lde_device_ingest_set`, create a pairing code, or import.

## 5. Rollback

Each rollback is one transaction. Then run `lde-deploy-verify.sql` and check
the expected stage. The rehearsal proves the chain ends with a schema
identical to today's production.

| From | Run | Then `stage` | Data |
|---|---|---|---|
| LDE.4b | `supabase/ops/lde4b-rollback.sql` | `lde1b` | Deletes Companion uploads (none exist while activation is off) |
| LDE.1b | `supabase/ops/lde1b-rollback.sql` | `lde1a` | Drops the vault (empty unless imports were run) |
| LDE.1a | `supabase/ops/lde1a-rollback.sql` | `baseline` | None |

Roll back in that order only. A failure after LDE.1a that affects the relay:
roll back everything above it first. To restore from the backup instead, see
[BACKUP_RESTORE.md](BACKUP_RESTORE.md) (into an empty project only).

## 6. Rehearsal (CI)

`scripts/lde/db/deploy-rehearsal.test.mjs`, on the recorded production
baseline with production's `search_path`. CI runs it, and the whole LDE
database suite, twice: on the runner's default PostgreSQL and on
PostgreSQL 17 (production's major version, job `postgres-17-18`):
- the verification passes at baseline and after every step, and runs in a
  READ ONLY transaction;
- the relay and ambient remote give identical results at every stage;
- capacity grows by under 2 MB;
- after deployment, ingestion is off and an upload is refused;
- a migration that fails part-way leaves nothing behind, and then applies;
- the verification catches 14 kinds of unsafe state (grants on `lde`, schema
  usage, RPC permissions, internal helpers, RLS, ingestion on, changed relay
  bodies or grants, a new `public` view, an unpinned `search_path`, `private`
  usage, LDE.1a undone);
- LDE.5 is applied after 4b (stage `lde5`), and the verification catches a
  build GC that would no longer free projections and LDE.5 applied without
  its follow-up;
- rollback 5 → 4b → 1b → 1a returns to a schema identical (`pg_dump -s`) to the
  untouched baseline; re-deployment then works; pasting an applied migration
  again fails without damage.

## 7. Approval

Sections 4–5 ran with the owner's explicit approval, after step A (backup
verified) and step B (exposure checked). The same applies to section 8.

## 8. LDE.5 projections (deployed 8 December 2026)

**Done (owner, 8 December 2026):** both files applied in this order after a
fresh verified backup; the final verification showed stage `lde5` with all 24
checks true, and the Mirror and the Ambient Remote work. The steps are kept
for the record and for a rebuild.

Two files, after LDE.4b, on the same terms: explicit approval, a fresh
verified backup first (section 2), each file one transaction.

| # | Run | Expected `stage` | Then |
|---|---|---|---|
| 0 | `lde-deploy-verify.sql` | `lde4b`, ALL true (now 24 checks; the three LDE.5 checks pass trivially before LDE.5) | Stop if not |
| 1 | `20261208120000_lde5_projections.sql` | `lde5`, only `lde5_coverage_report_bounded` false (by design, until step 2) | Continue |
| 2 | `20261208130000_lde5_coverage_report_plan.sql` | `lde5`, ALL true | Relay live check (section 4); advisors |

Expected advisor change: `authenticated_security_definer_function_executable`
for the 10 new projection RPCs, by design (each checks `auth.uid()`). Capacity
grows by well under 1 MB (empty tables and functions). The vault being
empty, no projection is run; nothing reads the new RPCs until LDE.6.

Rollback: `supabase/ops/lde5-rollback.sql`, then the verification shows stage
`lde4b`. The chain is now 5 → 4b → 1b → 1a, rehearsed in CI to a schema
identical to the original baseline.

History (optional):
`insert into supabase_migrations.schema_migrations (version, name) values ('20261208120000', 'lde5_projections'), ('20261208130000', 'lde5_coverage_report_plan') on conflict do nothing;`

The follow-up only replaces two function bodies, so it applies the same
whether LDE.5 was applied earlier or just now, and running it twice is
harmless (rehearsed). Why it exists: [PROJECTIONS.md](PROJECTIONS.md) §10.

## 9. LDE.6 Self integration (no migration)

LDE.6 is client code only. It reads the existing LDE.5 RPCs
(`lde_projection_status`, `lde_stats`, `lde_top`, `lde_coverage_report`) as
the signed-in owner, through `js/lde/owner-client.js`. Nothing is applied to
production, and `lde-deploy-verify.sql` is unchanged (stage `lde5`).

Owner prerequisites, before using the `shadow` or `lde` mode (not done by
this change; the default mode `off` needs none of them):

- Supabase Auth email sign-in enabled, **new sign-ups disabled**, and the
  owner's existing Auth user able to receive email. The client sends
  `create_user: false`, so it never creates a user.
- **Magic Link with PKCE, Supabase's default email template** (no template
  edit, no custom SMTP; the built-in email service and its rate limits). Since
  9 December 2026 the Settings button emails a sign-in link; the numeric code
  is only a fallback for a template that shows `{{ .Token }}`.
- **URL configuration (done by the owner, 9 December 2026):** Site URL and
  Redirect URLs `https://mr-tanq.github.io/concerts/`. The link returns to
  `https://mr-tanq.github.io/concerts/?lm_vault_auth=<request id>`; Supabase
  accepts it because it is on the Site URL's host. Optional, harmless: also add
  `https://mr-tanq.github.io/concerts/**` to Redirect URLs. Should Supabase ever
  fall back to the bare Site URL, the page still recognises the code (it has no
  Spotify `state`). See [SELF_INTEGRATION.md](SELF_INTEGRATION.md) §3a.
- No new key: the page uses the existing public anon key. Spotify OAuth,
  the relay secret, the GitHub token and Companion credentials are not used.

Rollback: set the mode to `off` in Settings (or open the page with
`#lde=off`). The public snapshot is then the only source, as before.

## 10. LDE.6b weekly artist series (deployed, as reported by the owner on 9 December 2026)

One file, after LDE.5, on the same terms: explicit owner approval, a fresh
verified backup first (section 2), one transaction. Not applied by this
change; nothing in production reads the new RPC until the owner turns the
Self flag on.

| # | Run | Expected `stage` | Then |
|---|---|---|---|
| 0 | `lde-deploy-verify.sql` | `lde5`, ALL true (now 25 checks; `lde6b_weekly_series` passes trivially before LDE.6b) | Stop if not |
| 1 | `20261209090000_lde6b_weekly_artist_series.sql` | `lde6b`, ALL true | Relay live check (section 4); advisors |

Expected advisor change: `authenticated_security_definer_function_executable`
for `lde_weekly_artist_series`, by design (it checks `auth.uid()`). Capacity
grows by well under 1 MB (an empty table and functions). Existing complete
runs keep serving every LDE.5 read; they are projection version `p1` and
answer the weekly RPC with `weekly_not_projected` until the owner projects
again (then `p2`, about 15 bytes per listen more; the start check still
refuses a run that would reach the configured stop (400 MiB with Deep Listening)).

Rollback: `supabase/ops/lde6b-rollback.sql`, then the verification shows
stage `lde5`, ALL true. It drops the RPC, the weekly table and unfinished
`p2` runs, and restores the LDE.5 function bodies byte for byte; complete
runs stay readable. The chain is now 6b → 5 → 4b → 1b → 1a, rehearsed in CI
(`deploy-rehearsal.test.mjs`), with the schema after the 6b rollback
identical to LDE.5's.

History (optional):
`insert into supabase_migrations.schema_migrations (version, name) values ('20261209090000', 'lde6b_weekly_artist_series') on conflict do nothing;`

## 11. Companion history sync activation (prepared, NOT activated)

No migration: LDE.4b's pairing and ingestion RPCs are already deployed. What
remains is an owner procedure, in [HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md):

| Item | Where |
|---|---|
| Gates G1 to G7, with evidence status | runbook section 1 |
| Activation candidate APK (`historySync` build type, CI artifact only, never on `companion-latest`) and install safety | runbook sections 2 and 3 |
| Owner controls: pairing code, paired phones, revoke, pause, enable behind the gates, delete | Settings → Listening Vault → Companion history (runbook section 4) |
| Activation and verification | runbook sections 5 and 6 |
| Emergency pause | Settings → *Pause uploads now*, or `supabase/ops/lde-history-sync-emergency-pause.sql`; revoke every phone with `supabase/ops/lde-history-sync-revoke-all.sql` |
| Read-only status (counts only) | `supabase/ops/lde-history-sync-status.sql` |

**Expected change to the verification after activation:** `lde4b_ingestion_disabled`
reports **false by design** once ingestion is on or a phone is paired. Every
other check must stay true, and `lde-history-sync-status.sql` replaces that
check. After an emergency pause plus revoke-all, the check is true again
(tested in `scripts/lde/db/device-admin.test.mjs`).

Before activation day: take a fresh verified backup (section 2), re-run
`lde-deploy-verify.sql` (ALL true at `lde6b`), and keep the status query's
all-zero output as the baseline.

## 12. LDE.6c listening history (prepared, NOT applied)

One file, after LDE.6b, on the same terms: explicit owner approval, a fresh
verified backup first (section 2), one transaction. It adds no table, no
index and no row: one read-only (`STABLE`) owner-only RPC,
`lde_listening_history`, and its internal helper `lde._history_q1` (the q1
qualification rule as an expression). It starts, schedules and requires no
rebuild.

| # | Run | Expected `stage` | Then |
|---|---|---|---|
| 0 | `lde-deploy-verify.sql` | `lde6b`, ALL true (now 26 checks; `lde6c_listening_history` passes trivially before LDE.6c) | Stop if not |
| 1 | `20261210090000_lde6c_listening_history.sql` | `lde6c`, ALL true (38 `lde_*` RPCs) | Relay live check (section 4); advisors |

With Companion uploads on, `lde4b_ingestion_disabled` is false by design
(section 11); every other check must be true, and
`lde-history-sync-status.sql` stays the check for ingestion.

Expected advisor change: `authenticated_security_definer_function_executable`
for `lde_listening_history`, by design (it checks `auth.uid()` through
`lde._owner()` and fails closed). Capacity: unchanged (functions only).

**Post-deployment verification (owner, read-only):**

1. `lde-deploy-verify.sql`: stage `lde6c`, ALL true (except the
   by-design ingestion row while uploads are on).
2. In the site with `#lde=shadow`, signed in to the vault: Self →
   *Listening history* shows the latest Companion plays as
   *Not yet reconciled*, the *Last Companion sync* time, and day totals
   headed *Raw plays, provisional · not reconciled statistics*. The browser
   network panel shows no request to any host but the site and Supabase
   while the history is open (rows show monograms).
   The *Companion* filter shows as many plays as
   `lde-history-sync-status.sql` counts as accepted (counts only; compare
   numbers, never paste rows anywhere).
3. Signed out, or in a private window: the section asks to sign in and no
   history request is made (browser network panel).
4. Mirror and the Ambient Remote work as before (section 4).

Rollback: `supabase/ops/lde6c-rollback.sql` (drops the RPC and the helper),
then the verification shows stage `lde6b`, ALL true. Nothing stored is
touched. The chain is now 6c → 6b → 5 → 4b → 1b → 1a, rehearsed in CI
(`deploy-rehearsal.test.mjs`), with the schema after the 6c rollback
identical to LDE.6b's (also in `listening-history.test.mjs`).

History (optional):
`insert into supabase_migrations.schema_migrations (version, name) values ('20261210090000', 'lde6c_listening_history') on conflict do nothing;`

## 13. LDE.6d automatic processing (prepared, NOT applied, NOT activated)

Design, behaviour, benchmark and failure handling:
[AUTO_PROCESSING.md](AUTO_PROCESSING.md). It adds three small tables
(settings, status and a code-only log of at most 200 rows per owner), one
procedure `lde.auto_tick` and two owner RPCs (`lde_auto_configure`,
`lde_auto_status`). **The migration schedules nothing and enables nothing.**
Activation needs two separate, explicit owner steps (the two keys), each
reversible on its own.

**Deployment** (after LDE.6c, on the same terms: explicit owner approval, a
fresh verified backup first (section 2), one transaction):

| # | Run | Expected `stage` | Then |
|---|---|---|---|
| 0 | `lde-deploy-verify.sql` | `lde6c`, ALL true (`lde6d_auto_processing` passes trivially before LDE.6d) | Stop if not |
| 1 | `20261211090000_lde6d_auto_processing.sql` | `lde6d`, ALL true (40 `lde_*` RPCs); `lde6d_auto_schedule` reads *pg_cron not installed* (or *none*), *owners enabled: 0* | Relay live check (section 4); advisors |

Expected advisor change: `authenticated_security_definer_function_executable`
for the two RPCs, by design (owner-only through `lde._owner()`, fail
closed). The procedure is not executable by any API role. Capacity:
unchanged (empty tables).

**Activation** (only after a separate approval; either key alone does
nothing):

1. *Key 1, the schedule.* Enable the `pg_cron` extension (Dashboard →
   Database → Extensions; free on every plan), then run
   `supabase/ops/lde-auto-schedule.sql`: a job `lde-auto-process` every
   5 minutes (`call lde.auto_tick(20000)`) and a daily `lde-auto-trim` of
   its own run history. With no owner enabled, a run reads two small
   tables and ends.
2. *Key 2, the owner.* `supabase/ops/lde-auto-owner.sql` (owner id and,
   if Self has never been projected, the time zone filled in), or the
   signed-in owner calls `lde_auto_configure(true, '<time zone>', p_confirm
   => 'ENABLE AUTOMATIC PROCESSING')`.

**Post-activation verification (owner, read-only):**

1. `supabase/ops/lde-auto-status.sql`: the schedule; the last runs all
   `succeeded`, each a few hundred milliseconds when nothing is due; the
   owner's row `enabled=true`, `halted=false`, `failures=0`.
2. After the next Companion upload: within quiet + one tick (default about
   20 minutes; at most `max_wait` 4 hours while uploads keep arriving),
   the status row shows `last_success` and `phase=idle`; Self statistics
   include the new plays; Listening history shows them as canonical.
   Statistics never disappear while it runs (the previous dataset is served
   until the swap).
3. `lde-deploy-verify.sql`: stage `lde6d`, ALL true; `lde6d_auto_schedule`
   shows the schedule and *owners enabled: 1; halted: 0*.
4. Mirror, the Ambient Remote and Companion uploads work as before.

**Emergency stop:** `supabase/ops/lde-auto-unschedule.sql` (removes both
jobs; a running tick finishes its current unit and the next never starts;
nothing is lost and the served dataset stays). Per owner: enabled = false
(`lde-auto-owner.sql` with `v_enable := false`, or `lde_auto_configure(false)`).

**Rollback:** `supabase/ops/lde6d-rollback.sql` unschedules the jobs (if
pg_cron is installed; the extension itself stays), drops staged projection
runs that never became active, then the procedure, functions, RPCs and the
three tables. The served build and projection and everything imported,
uploaded or decided are untouched. The verification then shows stage
`lde6c`, ALL true. The chain is now 6d → 6c → 6b → 5 → 4b → 1b → 1a,
rehearsed in CI (`deploy-rehearsal.test.mjs`), with the schema after the 6d
rollback identical to LDE.6c's (also in `auto-processing.test.mjs`, which
rolls back mid-projection).

History (optional):
`insert into supabase_migrations.schema_migrations (version, name) values ('20261211090000', 'lde6d_auto_processing') on conflict do nothing;`

## 14. LM 2.0 Setlist You Lived: `lde_artist_tracks_around` (prepared, NOT applied)

One file, needing explicit owner approval, a fresh verified backup first (section 2), and one transaction:
`supabase/migrations/20261214090000_lm2_artist_tracks_around.sql`. It adds no table, no index and no row, only one read-only (`STABLE`), owner-only RPC. For the artists of one night (at most 8 names, matched exactly on the vault's `lde.norm_text` key), it returns the counted plays of each song:
- before the night;
- in the same number of weeks just before the night's week;
- in the night's week;
- in up to 8 weeks after it.

Counted plays are those of the active build, using the LDE.6b rules. It starts, schedules and requires no rebuild.

Until it is applied, the night page shows the setlist without marks and says so. The client asks for it only when the preview is on, the vault is ready, and a past night with a confirmed setlist is open.

**Post-deployment verification (owner, read-only):**

```sql
select p.prosecdef, p.provolatile, p.proconfig,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated
from pg_proc p where p.oid = to_regprocedure('public.lde_artist_tracks_around(text[],date,integer)');
-- expected: true, s, {search_path=pg_catalog, pg_temp}, false, true
```

Expected advisor change: `authenticated_security_definer_function_executable` for `lde_artist_tracks_around`. This is by design: the function checks `auth.uid()` through `lde._owner()` and fails closed.

**Rollback:** `supabase/ops/lm2-tracks-around-rollback.sql` (drops the function only; tested in `scripts/lde/db/tracks-around.test.mjs`).

**`lde-deploy-verify.sql`:** the script detects the new stage `lm2t` (41 `lde_*` RPCs from the prepared migrations) and is tested at that stage in the deploy rehearsal and the cross-version backup test. Note: production already has 44 public `lde_*` functions, more than the prepared migrations create. The extra functions come from the similarity migrations, which were applied outside this list. So the function-count row can fail on production regardless of this migration. Reconciling that is a separate task.

## 15. LDE.4c ambient plays (applied 15 December 2026)

**Status:** applied to production on 15 December 2026 with owner approval, after a fresh encrypted backup verified by the owner (53 tables, 954,870 rows). Production function bodies were checked identical to the LDE.4b / LDE.6c bodies before applying, and identical to this file's bodies after (md5 of `prosrc`). Post-deployment checks below passed: `accepts_ambient` true, `anon` true, `authenticated` false for the upload, `authenticated` only for history; the security advisor shows no new finding.

One file, needing explicit owner approval, a fresh verified backup first (section 2), and one transaction:
`supabase/migrations/20261215090000_lde4c_ambient_ingest.sql`. It adds no table, column, index or row. It replaces two function bodies, each with only these lines changed:
- `lde_device_upload` also accepts `ambient_android` (app 4), and stores those plays with `reason_end` 1 (q1's natural end), so a song heard for 30 s counts;
- `lde_listening_history` names app 4.

Other sources are validated, stored and qualified exactly as before. Grants are re-applied unchanged.

**Order.** Apply the migration first, then install the Companion build with LDE.4c. A phone that uploads ambient plays before the migration gets `source_not_allowed` for them. They are set aside on the phone and counted, not lost, but they will not be sent again.

**Post-deployment verification (owner, read-only):**

```sql
select position('ambient_android' in p.prosrc) > 0 as accepts_ambient,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated
from pg_proc p where p.oid = to_regprocedure('public.lde_device_upload(uuid,text,jsonb)');
-- expected: true, true, false
select app, count(*) from lde.companion_observations group by app order by app;
-- after the new Companion has uploaded: app 4 appears
```

**Rollback:** `supabase/ops/lde4c-rollback.sql`. It restores both functions exactly as LDE.4b and LDE.6c defined them, tested in `scripts/lde/db/ambient-ingest.test.mjs`. Ambient plays already stored are kept and keep counting. To remove them, delete the device history.

## 16. Vault read paths (prepared, NOT applied)

**Status:** prepared, not applied. Apply only after explicit owner approval and a fresh verified backup (section 2), in one transaction:
`supabase/migrations/20261218090000_lde_vault_read_paths.sql`.

**What it changes.** Two read functions over the existing projections, packed or row layout alike. Nothing is stored and no data is copied: no table, column, index, row, grant, cron schedule, counting rule or projection step changes.
- `lde._proj_rank`, used by `lde_top`, Wrapped and discovery:
  - before, it looked up the name of every entity in the period (about 54,000 recordings all time) only to break ties by name;
  - now it first ranks on the numbers, keeps every row that can still reach the requested places (all ties of the last place included), and looks up names only for those;
  - same order, same tie-break, same items.
- `lde_weekly_artist_series`:
  - before, it computed the run's first and last week again on every page, one anchor per artist-year row;
  - now it computes them per week-year first, so the values are the same;
  - the artists-per-page cap rises from 500 to 2,000. The weeks-per-page cap (20,000) is unchanged. A client asking for 500 gets exactly the old pages.

**Why.** Measured on a production-shaped synthetic history (341,000 listens; 13,199 / 52,949 / 30,345 all-time artists / tracks / albums), packed build, PostgreSQL 16, median of 5 runs. Script: `scripts/lde/bench/vault-read-benchmark.mjs`.

| Read | Before | After |
|---|---:|---:|
| Weekly series, every page at 500 artists (30 pages) | 26.2 s | 4.5 s |
| Weekly series at 2,000 artists (17 pages; app after this PR) | — | 3.6 s |
| Opening reads, critical path (status, then 7 in parallel, then 4 in parallel) | 755 ms | 297 ms |
| `lde_top` track, all time, 500 | 390 ms | 159 ms |
| `lde_top` album, all time, 8 | 218 ms | 85 ms |
| `lde_top` track, all time, 12, by measured time | 352 ms | 124 ms |

- Every response was compared before and after: 15 reads plus every weekly page, byte-identical jsonb.
- Automatic processing of a 60-play update:
  - took 47.5 s before and 47.3 s after, with the same projection hash;
  - the Wrapped step, which uses `_proj_rank`, went from 1.56 s to 0.93 s;
  - peak database size was 267.2 MiB before and 266.3 MiB after.
- Storage: the migration adds 48 KiB of catalogue (function text) and no relation.
- The synthetic history has 305,278 artist-weeks, against about 63,000 in production. The weekly numbers are therefore conservative.

**Compatibility.**
- Packed (Deep Listening) and row builds read the same way, through `lde._entities` and `lde.proj_week`. Both are tested.
- The qualifier version (q1, or a future q2) is not read by these functions. A q2 build is ranked by the same code.
- Reads stay pinned to `lde._proj_ready` (one complete run of the active build), and every response carries that run's meta. A new projection is still published only by the existing swap transaction, so builds never mix.
- Owner-only: `SECURITY DEFINER` bodies keep `lde._owner()`. Grants are preserved and checked.

**Procedure (owner):**
1. Fresh verified backup (section 2).
2. Run sections A and B of `supabase/ops/lde-vault-read-paths-verify.sql`, which are read-only.
   - A must show `t|t|t`: the deployed bodies are the 18 December baseline.
   - Keep the digest from B.
3. Apply the migration.
4. Run sections C and B again.
   - C must be all true.
   - B must give the same digest as before.
5. Merge or deploy the client change (`WEEKLY.pageLimit` 2,000). An older server answers it with 500-artist pages, so the order of steps 3 and 5 is free.

**Rollback:** `supabase/ops/lde-vault-read-paths-rollback.sql`.
- It restores both bodies byte for byte; the md5 values to check are listed in the file.
- Responses stay identical.
- Tested in `scripts/lde/db/vault-read-paths.test.mjs`, together with:
  - re-applying the migration;
  - refusing an unrecognised deployed body;
  - the same projection hash for a projection made after the migration.
