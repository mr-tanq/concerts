# Listening Vault (LDE.1b)

Migration: `supabase/migrations/20261206100000_lde1b_listening_vault.sql`.
Status: **prepared, not applied**. The vault ships **empty**: no historical
import and no continuous capture are active.

## Layers

| Layer | Tables | Rules |
|---|---|---|
| Provenance | `import_batches`, `import_chunks`, `coverage`, `audit` | One batch per set of files, idempotent on the manifest hash. Chunks make an import resumable. Audit rows hold counts only |
| Source observations | `observations` (+ interned `source_tracks`) | One row per accepted source record. Immutable. `unique(owner, source, record_key)`; `record_key` is 16 bytes, computed by the parser from the retained fields plus an occurrence ordinal, so identical repeated rows stay separate |
| Identity | `artists`, `recordings` | Per owner, with no shared catalogue. `recordings.norm_key` keeps version text (a remaster is a different recording from the original); `work_key` only groups versions. Merges are exact, after normalisation (NFKD, accents and case folded, quotes and dashes unified). Nothing is fuzzy |
| Reconciliation | `builds`, `listens`, `listen_evidence`, `review_items`, `decisions` | Versioned (matcher `m0`, qualifier `q1`) and deterministic. Exactly one active build. Owner decisions survive rebuilds and can be revoked |
| Projections | `agg_daily_artist` | Per build, per UTC day and artist: counted, indeterminate, not-qualified and excluded plays, and ms played |

### Timestamp semantics (never invented)

| Source | `ts_raw` | `ts_basis` | `start_est` | `start_uncert_s` |
|---|---|---|---|---|
| Spotify, online | stream **end** | `end` | `ts − ms_played`, an **estimate**; the listen is flagged `start_estimated` (16) | **null (unknown)** |
| Spotify, offline | as given (the meaning of the sync time is unverified) | `end` | `ts − ms_played`, estimate; flagged `offline` (8) | **null (unknown)** |
| Spotify, `ms_played` missing | as given | `end` | **null** | null |
| Last.fm (format pending) | play start, per the API; to be confirmed on the export | `start` | `ts` | **null (unknown)** |

`start_uncert_s` is a bound in seconds, and **null means unknown**. It is null
for every source today. `ms_played` counts audio played, not wall-clock time:
pauses, seeks and buffering make the true start of an end-based record earlier
than `ts − ms_played` by an amount nobody has measured. An earlier draft
stored ±2 s for online Spotify plays; nothing supported that number, so it was
removed. LDE.3 may set a bound per source once it is calibrated on real
overlapping Spotify and Last.fm data. Until then, estimated starts are
labelled as estimates (flag 16) and never as accurate to a stated precision.

`offline_ts_raw` is stored exactly as given. Listens carry `ts_start` and
`ts_end` only where the source provides them or they can be derived.

### Qualification q1

Facts only. M is ms played; D is a duration the source **stated**.

| Evidence | Result |
|---|---|
| D and M known | `qualified` if D ≥ 30 s and M ≥ min(D/2, 240 s); otherwise `not_qualified` |
| M known, D unknown | M ≥ 240 s → `qualified`; M < 30 s → `not_qualified`; natural end (`trackdone`) → `qualified`; anything else → **`indeterminate`** |
| M unknown, Last.fm | `source_asserted` |
| M unknown, other source | `indeterminate` |

"Plays" means `qualified` + `source_asserted`. `indeterminate` is always
reported separately.

### Matcher m0 and duplicates

- One observation gives one listen. There is **no cross-source merging**:
  Spotify and Last.fm plays of the same event stay as two listens until LDE.3c
  calibrates a cross-source rule on the real overlap period.
- Repeated plays are always kept: a track on repeat gives N listens.
- A **same-source near-duplicate** is a second record of the same recording
  that starts less than 30 s after the previous one *and* overlaps the
  previous play. It is **flagged** (`duplicate_suspect`, bit 1), produces a
  review item, and **stays counted**. Only an owner `duplicate_confirm`
  decision stops it being counted; `duplicate_dismiss` clears the flag.
  Revoking a decision and rebuilding restores the earlier build exactly. This
  is tested by comparing hashes.
- Private-session plays are stored only if the owner opted in at import. The
  parser drops them by default, and **the server enforces it too**: a batch
  begun without `include_private: true` refuses any chunk containing a
  private-session row (`lde_private_session_not_allowed`), and nothing from
  that chunk is stored. Stored private plays are flagged (4). They are not
  counted (32) unless the setting `count_private_sessions` is on.

### Evidence storage

In m0, a listen's primary evidence is its own observation:
`listens.id = observation id`. That link is implied and is **not stored**.
`listen_evidence` holds only the links that are not this identity link:
- duplicate suspects (role 3), now;
- corroborating cross-source observations (role 2), from LDE.3c.

The benchmark showed that this saves about 31 MB per build.

### Rebuild modes and capacity

| Mode | Behaviour | Peak |
|---|---|---|
| `blue_green` | The old build keeps serving until the new one is activated | two builds |
| `replace` | The active build is retired first, and the first `lde_build_step` frees it before any new rows are added. Projections are unavailable until activation; observations are never at risk | one build |
| `auto` (default) | Uses `replace` whenever blue/green's **projected** peak would reach the warn threshold (300 MB) | — |

**Capacity projection** (`lde_build_start` returns it as `estimate`):
- Sizes are measured on the **leaf partitions**: heap, indexes and TOAST
  (`lde._build_bytes`). `pg_total_relation_size` on a partitioned parent is 0.
  The first version summed the parents, so it always estimated 0 and `auto`
  never switched to replace.
- The new build is projected as (music observations) × (bytes per listen)
  × 1.1. Bytes per listen come from the active build's measured size, or from
  a conservative 200 bytes for a first build (the benchmark measured about
  165).
- The projected peak is the database size plus the new build for blue/green,
  or the database size minus the active build plus the new build for replace.
- **No build starts if its projected peak reaches the stop threshold**
  (`lde_capacity_projected_stop`). The refusal happens before anything is
  retired or created.
- While a build grows, each step stops at the critical threshold
  (`lde_capacity_critical`). The build stays `building` and resumes once space
  is freed.
- `lde_capacity_status()` also reports `active_build_mb` and `builds_mb`.
- `supabase/ops/capacity-check.sql` rolls each partition (with its indexes)
  up into its table.

**Resuming.** If a build is interrupted (the client crashed, the network
dropped, or the critical guard fired), call `lde_build_start` again. When the
inputs are unchanged (same committed batches, decisions, settings, matcher
and qualifier), it returns the **same** build with `resumed: true`, its
original mode and `windows_done`. Stepping continues from the next window.
Each window commits atomically with its counter and window hash, so nothing
is redone or counted twice, and the result is identical to an uninterrupted
build. If the inputs changed, the unfinished build could never activate, so
it is marked `failed` (`superseded`) and a new one starts.

`listens`, `listen_evidence` and `agg_daily_artist` are **partitioned by
build**. Freeing a retired build drops its three partitions: this is O(1), and
the disk space goes back at once. Deleting the rows instead would leave dead
space that only autovacuum makes reusable, and the benchmark showed the file
footprint creeping up with every rebuild.

Builds are deterministic derivations of the observations. Rollback therefore
means rebuilding, not keeping a copy, and replace mode loses nothing.

### Build invariants (checked by `lde_build_activate`)

1. Every eligible music observation becomes exactly one listen
   (`listens.id` is the observation id, unique per build).
2. m0 has no cross-source merges. The only evidence rows are one per flagged
   duplicate suspect.
3. The build's input fingerprint (committed batches, active decisions,
   settings, versions) is unchanged since the build started. Otherwise the
   build is refused (`lde_build_input_changed`).
4. A content hash of the listens (`listens_hash`) is stored. It does not
   depend on surrogate ids, chunking or insertion order, so it is
   deterministic.

## API (owner session; `authenticated` only)

All functions are `SECURITY DEFINER` with `search_path = pg_catalog, pg_temp`. They act only on
the caller's own rows (`auth.uid()`), and none takes an owner id. Errors are
short codes (`lde_*`) with counts. Every call is a bounded unit of work, so it
fits PostgREST's 8 s timeout for `authenticated`; timings are in the
benchmark below.

| Function | Purpose |
|---|---|
| `lde_capacity_status()` | ok / warn / stop / critical, plus sizes |
| `lde_import_begin(source, parser_version, manifest, manifest_sha256, rows_expected, chunks_expected, options)` | Starts or resumes a batch. Only one batch per source can be in flight |
| `lde_import_put_chunk(batch, chunk_no, chunk_sha256, rows)` | Accepts ≤ 1,000 rows. The hash is checked over the row keys. Replaying a chunk is a no-op; different content for the same chunk number is refused |
| `lde_import_status(batch)` / `lde_import_list()` | Counts and the missing chunk numbers (for resuming) |
| `lde_import_commit(batch)` | Requires every chunk. Records coverage. Marks that a rebuild is needed |
| `lde_import_rollback(batch, max_rows)` | Newest batch per source only (LIFO). Bounded; call until `done` |
| `lde_build_start(mode)` / `lde_build_step(build)` / `lde_build_activate(build)` / `lde_build_gc()` | Rebuild one UTC month per step, check the invariants, swap the active build, then drop the retired build's partitions |
| `lde_summary()` / `lde_review_list(after, limit)` | Status and the review queue |
| `lde_decide(kind, observation_id)` / `lde_decision_revoke(id)` | `exclude_observation`, `duplicate_confirm`, `duplicate_dismiss` |
| `lde_set_setting(name, value)` | Currently only `count_private_sessions` |
| `lde_export_page(kind, after, limit)` | Paged JSON of `observations`, `listens`, `batches` or `decisions` |
| `lde_delete_source(source, 'delete <source>', max_rows)` / `lde_delete_all('DELETE ALL LISTENING HISTORY', max_rows)` | Bounded and complete. Deleting the auth user cascades everything |

Not included yet:
- Companion device credentials (`ingest_devices`, pairing codes): added by LDE.4b, see [HISTORY_SYNC.md](HISTORY_SYNC.md);
- the cross-source matcher: LDE.3c;
- an affinity projection: LDE.5, private.

### Temporary objects and `search_path`

Any session can create objects in its own `pg_temp`. When `pg_temp` is not
named in `search_path`, PostgreSQL searches it **first** for relation and type
names. The first version had two exploitable consequences, both reproduced in
tests:

- `lde_import_put_chunk` and `lde_build_step` used
  `create temporary table if not exists pg_temp.…`. A caller could create
  that table first, with a trigger. The definer function would then use the
  caller's table, and the trigger ran **as the function owner**.
- With `search_path = ''`, a caller's `pg_temp.text` or `pg_temp.jsonb`
  shadowed the built-in type in casts inside definer functions.

The fixes:
- no `lde` function creates or reads a temporary object; per-call working sets
  are plpgsql arrays of `lde.chunk_row` / `lde.step_row`;
- every function pins `search_path = pg_catalog, pg_temp`, with `pg_temp`
  explicitly last;
- catalog references are schema-qualified (`pg_catalog.pg_roles`).

`hardening.test.mjs` plants hostile temp tables with triggers, shadowing types
and shadowing catalog views in the caller's session, then runs a whole import
and build. It also checks statically that no `lde` function body mentions a
temporary object.

### Server-side data minimisation

The parser drops sensitive fields, but the server does not rely on it:

| Input | Server rule |
|---|---|
| Row fields | Closed list: `key, ts, ts_basis, content, ms_played, artist, track, album, uri, duration_ms, reason_start, reason_end, skipped, shuffle, offline, offline_ts_raw, private_session, platform, country`. Anything else (IP address, user agent, username, account country, raw platform string, …) is refused with `lde_unexpected_fields`; only a count is reported, never field names or values |
| `private_session = true` | Refused unless the batch's options have `include_private: true` |
| `country` | Stored only if the batch's options have `keep_country: true`; dropped otherwise |
| Options | Closed set of booleans: `include_private`, `keep_country`, `declared_complete` (`lde_bad_options`) |
| Manifest | Only `parser`, `options` (`includePrivate`, `keepCountry`), `chunkSize` and `files[{name, sha256, records, bytes}]`. File names are base names with no path separators or control characters (`lde_bad_manifest`). The manifest's declared choices must equal the options the server enforces (`lde_options_mismatch`) |

## Verification

`scripts/lde/db/vault.test.mjs` (20 subtests) and `scripts/lde/db/hardening.test.mjs`
(16 subtests: capacity, resume, temporary objects, server-side enforcement,
start uncertainty). Every hardening subtest fails against the pre-hardening
code.

- **Posture.** RLS is on for every `lde` table, each with an owner policy;
  per-build partitions inherit the same posture. API
  roles have no schema usage and no table grants. Internal helpers cannot be
  executed by API roles. Every `lde_*` RPC is a definer function with a pinned
  `search_path`, executable by `authenticated` only (not anon, service_role or
  PUBLIC).
- **Relay and ambient remote untouched.** Function bodies match the production
  fingerprint, grants are identical, and publish and read still work.
- **Isolation.** User B gets `lde_batch_not_found` or `lde_*_not_found` from
  every RPC aimed at A's objects, and empty exports. Even with an accidental
  table grant, RLS shows each user only their own rows.
- **Idempotency.** Re-begin, chunk replay and re-import are all tested. A chunk
  conflict is refused. An overlapping newer export inserts only the new rows.
- **Resume.** Out-of-order chunks report the missing ones; commit refuses an
  incomplete batch.
- **Validation.** Bad keys, impossible dates, wrong types, unknown content,
  future timestamps, duplicate keys and hash mismatches are rejected, and no
  error echoes a value.
- **Rollback.** LIFO is enforced and deletion is bounded. After rollback and a
  rebuild, the listens hash and the identity tables are **identical** to the
  state before the import. Retired builds are garbage-collected.
- **Determinism.** The same rows in a different order and chunking give the
  same hash.
- **Other checks:**
  - a build whose input changed before activation is refused;
  - the q1 truth table holds;
  - no start or end time is invented;
  - repeats are kept (including the same track years apart; this was an int
    overflow found by the benchmark);
  - near-duplicates are flagged, counted and reversible;
  - private-session handling is correct;
  - export is complete;
  - delete_source and delete_all are complete and leave other users intact;
  - deleting the auth user cascades;
  - the capacity guard stops imports and builds while export keeps working
    (thresholds near the current size are tested in `hardening.test.mjs`);
  - audit rows contain no text.
- **Rollback script.** After `supabase/ops/lde1b-rollback.sql`, the database is identical to the LDE.1a state (function bodies, RLS, ACLs).
- **Restore.** `backup-restore.test.mjs` restores a vault with an active build:
  the same `listens_hash` comes back and the RPCs remain owner-only.

## Production deployment prerequisites (LDE.1b)

1. LDE.1a is deployed and verified, and a fresh encrypted backup has been
   taken.
2. In Dashboard → API settings, confirm that **exposed schemas** do not
   include `lde` or `private`.
3. Apply `20261206100000_lde1b_listening_vault.sql` in the SQL editor. It runs
   in one transaction.
4. Check the following:
   - advisors show no new findings;
   - the posture queries from `vault.test.mjs` give the same results;
   - the relay works on phone and web;
   - `supabase/ops/capacity-check.sql` shows a change of under 1 MB.
5. Sign-in for the owner: enable an Auth provider for the existing user (email
   OTP or magic link) and turn on leaked-password protection. No client uses
   the RPCs until the LDE.2a importer is run by the owner.
6. Rollback: `supabase/ops/lde1b-rollback.sql` drops every `public.lde_*`
   function and the `lde` schema, in one transaction. A test proves that
   afterwards the database is identical to the LDE.1a state. It is
   destructive once data exists, so take a backup first.
