# LDE production deployment runbook (LDE.1a + LDE.1b)

Status: **ready, awaiting the owner's backup and explicit approval. Not applied.**

This runbook applies the three prepared migrations to the live `concerts`
project. After it, the Listening Vault exists **empty**: no import, no
continuous capture, no client calls the `lde_*` RPCs, and owner sign-in is
not yet enabled (that is a separate, later step, LISTENING_VAULT.md step 5).

| Step | Migration | Effect | Reversible by |
|---|---|---|---|
| 1 | `20261206090000_lde1a_harden_ambient_control_rls.sql` | RLS on `private.ambient_control`, no API table grants | `alter table private.ambient_control disable row level security;` |
| 2 | `20261206090100_lde1a_legacy_trigger_search_path.sql` | Pins `search_path = ''` on `touch_updated_at()` and `stamp_status_change()` | `alter function public.touch_updated_at() reset search_path; alter function public.stamp_status_change() reset search_path;` |
| 3 | `20261206100000_lde1b_listening_vault.sql` | Creates the private `lde` schema and the 19 owner-only `public.lde_*` RPCs, empty | `supabase/ops/lde1b-rollback.sql` (one transaction; tested to restore the step-2 state exactly) |

Each file is one transaction (`begin; … commit;`): it applies completely or
not at all.

## Pre-flight (done, 7 December 2026, read-only)

Run against production with `supabase/ops/lde-deploy-verify.sql`:

| Check | Result |
|---|---|
| Detected stage | `baseline`, `ok: true` |
| PostgreSQL | 17.6 |
| Database size | 11.67 MB |
| `lde` schema / `lde_*` RPCs | absent / 0 |
| Relay and ambient function bodies (md5) | identical to the 6 December fingerprint: **no drift** |
| Relay execute grants | `anon` + `service_role` only |
| `private` schema usable by API roles | no |
| `private.ambient_control` RLS | **off** (step 1 pending) |
| Legacy trigger `search_path` | unpinned (step 2 pending) |
| Security advisors | same findings as the baseline: two `search_path` WARNs (fixed by step 2), the known anon/authenticated SECURITY DEFINER WARNs on the relay/ambient RPCs (by design; D-5), leaked-password protection off (D-9), two INFO `rls_enabled_no_policy` on private tables (by design) |
| `authenticated` holds TEMP on the database | **yes**, so the temporary-object hardening in LDE.1b is relevant in production |

**Correction to SCHEMA_BASELINE_AND_DRIFT.md D-1.** `supabase_migrations.schema_migrations`
is **not** empty. It records seven migrations from 13–14 August 2026
(`phase1b2_*` relay migrations and the two `ambient_*` migrations). None of
them is an LDE migration. The function bodies they produced match the
baseline, so nothing else changes. Applying the LDE files through the SQL
editor does not add history rows; applying them with the Supabase CLI or the
MCP `apply_migration` tool would.

## Gate 0 — encrypted backup (required; do not skip)

Follow BACKUP_RESTORE.md, "Taking a backup of production", **on the owner's
own computer**:

```sh
cd ~
read -rs LDE_DATABASE_URL; export LDE_DATABASE_URL         # Session pooler URI, port 5432
read -rs LDE_BACKUP_PASSPHRASE; export LDE_BACKUP_PASSPHRASE
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs backup --out ~/lm-backups/2026-12-07-predeploy.ldebak
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs verify --in ~/lm-backups/2026-12-07-predeploy.ldebak
unset LDE_DATABASE_URL LDE_BACKUP_PASSPHRASE
```

The gate passes when:
- `verify` reports a valid authentication tag and a matching manifest hash;
- the manifest row counts are `private.transport_devices = 4`,
  `private.current_playback = 1`, `private.ambient_control = 1` and all
  `public` application tables `0`, as in the pre-flight above;
- the `.ldebak` file and its passphrase are stored outside the repository
  (the tool refuses to write inside a git working tree).

**Why this could not be done from the cloud agent session (7 December 2026).**
All three prerequisites are missing there:
1. **Credentials.** `LDE_DATABASE_URL` (the database password) and
   `LDE_BACKUP_PASSPHRASE` are not available, and obtaining or changing
   credentials is out of scope.
2. **Network.** The session's egress is an HTTPS proxy. The Session pooler
   host does not even resolve, so no PostgreSQL connection on port 5432 is
   possible.
3. **Client tools.** The local `pg_dump` is 16.15. The tool requires ≥ 17.6
   and refuses an older `pg_dump`, correctly, because a 16 client cannot
   dump a 17 server.

The Supabase management connection used for the read-only checks cannot
produce a `pg_dump` archive, so it is not a substitute for the backup.

## Gate 1 — dashboard checks (owner)

- Dashboard → Project Settings → API → **Exposed schemas**: confirm that
  neither `private` nor `lde` is listed (normally only `public`, plus
  `graphql_public`). The step-3 security model assumes this.
- Pick a quiet moment: steps 1–3 take seconds and cause no downtime. The relay
  keeps working throughout.

## Steps (after Gate 0 passes and approval is given)

How to apply: paste each file **in full** into the Dashboard SQL editor and
run it, in order. Alternatively, run `psql "$LDE_DATABASE_URL" -v ON_ERROR_STOP=1 -f <file>`
from the owner's computer. Do **not** run the files through a tool that wraps
them in an extra transaction: each file manages its own `begin`/`commit`.

After **each** step, run `supabase/ops/lde-deploy-verify.sql` (read-only) and
continue only if `ok` is `true` and `stage` is the one listed.

### Step 1 — ambient control RLS
- Apply `20261206090000_lde1a_harden_ambient_control_rls.sql`.
- Expect `stage: "step1"`, `ok: true`.
- Functional check: toggle the ambient remote from the web, confirm the phone
  acknowledges it, and confirm the relay still shows phone playback on the web.
- If anything misbehaves, roll back with
  `alter table private.ambient_control disable row level security;` and
  stop.

### Step 2 — legacy trigger `search_path`
- Apply `20261206090100_lde1a_legacy_trigger_search_path.sql`.
- Expect `stage: "step2"`, `ok: true`.
- The two functions are triggers on the empty legacy `public` tables. No app
  path uses them, so there is no functional check beyond the verify script.
- Rollback: `alter function public.touch_updated_at() reset search_path;`
  and `alter function public.stamp_status_change() reset search_path;`.

### Step 3 — Listening Vault (empty)
- Apply `20261206100000_lde1b_listening_vault.sql`.
- Expect `stage: "step3"`, `ok: true`. This checks:
  - the `lde` schema exists, and API roles have no USAGE on it and no table
    grants;
  - RLS is on for every `lde` table;
  - there are 19 `lde_*` RPCs, each SECURITY DEFINER with
    `search_path = pg_catalog, pg_temp` and executable by `authenticated`
    only;
  - internal helpers cannot be executed by API roles;
  - the vault is empty;
  - the relay and ambient bodies and grants are unchanged.
- Then:
  - run `supabase/ops/capacity-check.sql`: the database stays under 13 MB
    (the empty schema adds well under 1 MB);
  - check the security advisors: the two `search_path` WARNs are gone, there
    are no new ERROR or WARN findings for `lde` objects, and the
    `authenticated` SECURITY DEFINER findings may now also list the 19
    `lde_*` RPCs, which is by design (owner-only RPCs);
  - repeat the relay and ambient functional check.
- Rollback: run `supabase/ops/lde1b-rollback.sql`. The schema is empty, so
  this destroys nothing.

## What deployment does **not** do

- It enables no Auth provider and creates no session. With no signed-in
  session, every `lde_*` RPC returns `lde_not_authenticated`.
- It imports nothing and turns on no capture. It does not change the Android
  Companion, the relay or the Mirror.
- It changes no credentials and no PostgREST settings.

## Approval requested

Once Gate 0 has passed, the owner is asked to approve, explicitly:
1. applying steps 1, 2 and 3 above, in order, stopping at the first failed
   verification;
2. who applies them:
   - **(a)** the owner, in the SQL editor (recommended; matches D-1 practice
     and keeps the files' own transactions);
   - **(b)** Claude, through the Supabase connection, one step at a time,
     with the verify script after each step. Each file would be submitted
     without its outer `begin;`/`commit;`, because the tool supplies the
     transaction.
