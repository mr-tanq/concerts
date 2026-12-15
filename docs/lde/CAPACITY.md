# Database capacity safeguards (LDE.1a)

The Supabase Free plan allows **500 MB** per database. Past that the project is
put into **read-only mode**, which would also stop the playback relay. LDE
must never push the database there.

| Threshold | Size | Meaning |
|---|---|---|
| ok | < 300 MB | normal |
| **warn** | ≥ 300 MB | plan ahead: prune review items, drop stale builds, or move history to Pro |
| **stop** | ≥ 400 MiB | `lde_capacity_status()` reports `stop`; `lde_import_begin` / `lde_import_put_chunk` / `lde_build_start` refuse (LDE.1b) |
| **critical** | ≥ 425 MB | act now: read-only mode is close |

Production on 6 December 2026: **12 MB**. The LDE.0 estimate for the full
expected history (144k Last.fm, about 180k Spotify, 15k Companion rows) was
about 200 MB with one active build. The LDE.1b synthetic benchmark measures
the as-built schema; see README.md.

## Checking

`supabase/ops/capacity-check.sql` is read-only and safe to run in the SQL
editor. It returns:
- the status and the database size;
- the headroom before `stop`;
- the size of each schema;
- the 10 largest relations (names and sizes only).

`scripts/lde/db/capacity.test.mjs` checks that it runs inside a `READ ONLY`
transaction and that the threshold boundaries are right.

From LDE.1b, an owner session can call `lde_capacity_status()` to get the same
classification. The import client checks it before every chunk.

## Design measures that keep LDE small

- One active build. A rollback is a deterministic rebuild, not a stored copy.
- Text is interned: `source_tracks`, `recordings` and `artists` are stored once,
  and observations reference them by id.
- 16-byte `record_key` (truncated SHA-256), smallint codes, and no owner or build
  columns on derived rows where the parent implies them.
- Raw export files are never stored in Supabase.

## Supabase Free plan behaviour to keep in mind

- Disk usage reported on the dashboard includes WAL and indexes.
  `pg_database_size` is the figure to compare against the 500 MB limit.
- Deleting rows does not shrink the files until autovacuum reuses the space;
  `VACUUM FULL` needs free space equal to the table being rebuilt. Stay well
  below the limits instead of relying on cleanup.
- Projects pause after 7 days with no database activity. The relay's daily
  use prevents this.


The Deep Listening migration changes the default operational stop to 400 MiB. A server with the earlier release can still report 350 MiB. Always honor the lower limit. The read-only capacity report uses the new policy and respects stricter local settings. Check the deployed RPC separately before acting. No production change follows from updating a checkout.
