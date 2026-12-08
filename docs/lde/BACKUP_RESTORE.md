# Private backup, export and restore (LDE.1a)

The Supabase Free plan has **no dashboard backups**. The owner keeps their own,
on their own device, encrypted. Nothing here ever runs in GitHub Actions
against the real database, and no backup or export file may enter this
(public) repository.

Tool: `scripts/lde/backup/lde-backup.mjs`. It has no dependencies beyond Node 20+
and the PostgreSQL client tools.

| Command | What it does |
|---|---|
| `backup --out <file> [--schemas private,public,lde]` | `pg_dump -Fc --no-owner` of the application schemas, encrypted with AES-256-GCM (key from scrypt). Writes `<file>` and `<file>.manifest.json` (sizes, sha256, per-table row counts; no data). Both are mode 0600 |
| `verify --in <file>` | Decrypts in memory, checks the authentication tag and the manifest hash, and lists the archive (`pg_restore --list`) |
| `restore --in <file> --confirm-database <name> [--allow-existing]` | Restores in **one transaction**: objects, then a reset of what Supabase's default privileges granted, then the archive's own grants. Afterwards it compares row counts with the manifest |

## Guards (enforced by the tool and tested)

- The connection string and passphrase come only from the environment
  (`LDE_DATABASE_URL`, `LDE_BACKUP_PASSPHRASE`), never from argv. The
  passphrase must be at least 16 characters and is stored nowhere.
- The tool refuses to read or write a backup inside any git working tree.
- With `CI=true` it refuses any database that is not a local Unix socket.
- Restore requires `--confirm-database` with the target's actual name. It
  refuses a non-empty target unless `--allow-existing` is given.
- Output is counts, sizes and hashes only. Tool errors are reduced to one line,
  with URLs and COPY context removed.
- The decrypted archive touches disk only in a private temporary directory,
  which is deleted afterwards.

`.gitignore` ignores `*.ldebak`, `*.ldebak.manifest.json`, `/backups/` and
`/private-imports/`. `scripts/lde-privacy-guard.test.mjs` fails CI if such a
file is ever committed.

## Taking a backup of production (owner, on their own computer)

Prerequisites:
- PostgreSQL **17 or newer** client tools (`pg_dump --version` must be ≥ the
  server's 17.6). The tool refuses an older `pg_dump`. A newer client (for
  example 18) is fine; then restores also need that client or newer (below).
  On Android, Termux's `pkg install nodejs postgresql` works.
- The database password (Dashboard → Project Settings → Database).
- The **Session pooler** connection string (IPv4; the direct host is IPv6-only on
  Free). It looks like:
  `postgresql://postgres.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`.
  Do not use the transaction pooler (port 6543) for `pg_dump`.

```sh
cd ~                              # anywhere outside the repository
read -rs LDE_DATABASE_URL; export LDE_DATABASE_URL       # paste, Enter
read -rs LDE_BACKUP_PASSPHRASE; export LDE_BACKUP_PASSPHRASE
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs backup --out ~/lm-backups/$(date +%F).ldebak
node /path/to/concerts/scripts/lde/backup/lde-backup.mjs verify --in ~/lm-backups/$(date +%F).ldebak
unset LDE_DATABASE_URL LDE_BACKUP_PASSPHRASE
```

Recommended cadence:
- before applying any migration;
- after every historical import (LDE.3);
- monthly.

Keep at least two generations. Store the passphrase in a password manager.
**A lost passphrase means a lost backup.**

## Restoring

Restore into an **empty** project or database. Restoring over production is
not a supported path.

Client version: an archive can only be read by `pg_restore` at least as new
as the `pg_dump` that wrote it (the manifest's `pgDumpMajor`). `verify` and
`restore` check this first. The target server may be older than the client
(18 client into a 17 server is tested in CI). Planner statistics entries,
which newer clients may write, are skipped on restore.

Prerequisites on the target:
1. Supabase (or the shim, for tests): the roles `anon`, `authenticated`,
   `service_role`, the `extensions` schema with `pgcrypto` and `uuid-ossp`,
   and `auth.users`.
2. **The owner's auth user must exist with the same UUID.** Every
   application table references `auth.users(id)`, and `auth` is not part of
   the backup, because it holds Supabase-managed credentials. On a new
   project:
   - create the user (Dashboard → Auth → Add user);
   - then, if its id differs, either recreate it with the original id
     (`insert into auth.users …` as `postgres`), or edit the archive's
     owner ids.
   *Owner-id remapping is not automated (known limitation).*
3. PostgREST must not expose `private` or `lde`.

```sh
export LDE_DATABASE_URL=...   # the TARGET
export LDE_BACKUP_PASSPHRASE=...
node scripts/lde/backup/lde-backup.mjs restore --in ~/lm-backups/2026-12-06.ldebak --confirm-database postgres
```

After restoring:
- rotate the relay device secrets if the backup could have been exposed. The
  backup holds only bcrypt hashes, but rotating is still prudent;
- run `supabase/ops/capacity-check.sql`;
- check advisors;
- do the live relay check.

## Why grants are reset during restore

Supabase's default privileges grant ALL/EXECUTE to the API roles on every
object `postgres` creates in `public`. `pg_dump` stores ACLs relative to
PostgreSQL's built-in defaults, so a naive restore silently widens access.
See SCHEMA_BASELINE_AND_DRIFT.md. The test
`scripts/lde/db/backup-restore.test.mjs` proves that the restored copy has
exactly the source's ACL on every table, view, sequence and function, and
that the relay works on it.

## Exports (LDE.1b)

`lde_export_page(cursor)` returns the owner's own LDE rows as JSON pages, through
an owner session. It is the portable, provider-independent export. The
encrypted `pg_dump` above is the disaster-recovery backup. The two are
complementary.
