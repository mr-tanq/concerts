# Deep Listening — data foundation, PR #193

**Draft. Production remains closed pending separate approval.** All numbers below come from synthetic fixtures. No production query, import, migration, configuration change or activation is part of this work.

## Canonical contract

The migration 20261215090000_lde_deep_listening.sql extends the repository's 20261211090001 reviewed release. Confirm deployed definitions and grants against that baseline privately before rollout. The operator-only switch lde._deep_configure defaults off and requires m1-reviewed. Its version enters the input fingerprint. No API role gets the switch, matching helper, packed rows or reviewed ledger. The existing authenticated capacity RPC reports only the caller's batch progress plus database sizes.

- Run q1 and the existing reviewed Companion/Last.fm decisions first. Retain the approved Companion primary, role-2 Last.fm evidence and device offset. Never infer a new Companion/Last.fm decision via Spotify.
- strict-v1 examines the same strict recording only. Compare the estimated Spotify start (end minus measured milliseconds) against actual starts. The 2-second maximum is a deliberately narrow release candidate for private calibration. The 120-second search is for ambiguity detection. A 122-second raw neighborhood includes vetoes on either side of UTC windows, including excluded plays. Cross-window candidates stay separate for review.
- A natural, qualified, online Spotify play with known time can support one source-asserted Last.fm listen or one qualified Spotify Android Companion listen. Check device flags, compatible provider IDs and measured duration agreement within two seconds. A triple requires an already applied reviewed pair and direct agreement with both starts. Repeats, skipped, offline, conflicting and uncertain near-neighbors remain independent. Review items use the existing private queue. Resolving a case requires operator review, never automatic approval from the queue.
- One retained primary, one duration from Spotify and one source bit per contributor. Preserve the primary qualification. Unknown time stays null. No fabricated time, deletion of raw observations or broad artist aliases. The evidence key prevents reuse. Activation validates counts, endpoint types, source membership, duration, identity and uniqueness after a complete staged projection. Hashes incorporate the linked record keys. Metadata reports spotify_links and spotify_review separately from reviewed_pairs. The global cross_source_reconciled flag stays false because partial coverage cannot establish a complete reconciliation.
- Spotify and Companion cases with no measured offset or explicit seek/pause signal cannot be perfectly classified. Start agreement alone cannot establish that no pause occurred. Calibrate on owner-reviewed positives and negatives before enabling. Raw history and source coverage remain factual per-source reads. Canonical totals come from the served build and projections.

## Storage and recovery

Blue/green only. Keep the existing active build and projection while the new generation is staged, perform the invariant-checked swap in one transaction, then reclaim retired partitions. No manual rebuild or replacement fallback. The automatic engine still rebuilds all months on changed input. Chunk resume and transaction checkpoints are independent of this full rebuild.

Deep builds omit the unused legacy agg_daily_artist cache. The existing p2 projections derive their totals from listens. Yearly scratch rows for all-time rollups are stored as ordered, typed arrays by kind in a private per-run partition. All fields are accumulated together, then expanded in lockstep for the same sums, date extrema and source masks. Both scratch formats are readable for in-flight runs. Drop scratch at cleanup. Existing rankings, weekly series, day totals, Wrapped and owner APIs retain their contracts.

Thresholds stay 300/350/425 MiB. The existing build and projection admission checks still apply. Deep processing additionally checks stop between growing automatic units. Stop is an admission threshold, not a physical filesystem quota. A single transaction can still grow the database. Keep independent headroom for variance, other writers and later rebuilds.

## Rehearsal

Use a non-root account with PostgreSQL 17 tools and Node 20+.

```sh
LDE_REQUIRE_PG=1 node --test scripts/lde/db/deep-listening.test.mjs scripts/lde/import/spotify*.test.mjs
node scripts/lde/bench/deep-listening.mjs --legacy
node scripts/lde/bench/deep-listening.mjs
```

The benchmark uses a disposable Unix-socket cluster, set-based inserts for volume and real automatic build, projection, activation and cleanup functions. The RPC test separately exercises the parser, authenticated transport, encrypted backup verification, interrupted upload, retry, identical manifest, altered evidence refusal, later device upload and LIFO undo. The scale run does not measure HTTP, chunk-ledger overhead or a real user's overlap.

PostgreSQL 17.12. Synthetic catalog preseeded with 8,000 artists and 48,000 recordings. 36,000 Last.fm, 3,000 Companion and 48,000 Spotify source tracks. 144,000 Last.fm plus 3,000 Companion plus 228,000 Spotify observations. 96,000 known overlaps. Another 60 device plays trigger a second full rebuild. Samples use pg_database_size in MiB at unit boundaries. They exclude WAL and do not capture every intra-statement allocation.

| Sample (MiB) | m1 control | Deep v1 |
|---|---:|---:|
| Catalog | 22.68 | 22.69 |
| Last.fm loaded | 72.69 | 72.69 |
| Companion loaded | 74.75 | 74.76 |
| Prior projection complete | 123.45 | 120.17 |
| Spotify loaded | 205.50 | 202.26 |
| New build ready for projection | 259.36 | 246.32 |
| Staged projection complete | 301.80 | 288.46 |
| Swap | 301.80 | 288.47 |
| Cleanup unit | 274.58 | 261.25 |
| First generation peak | 349.48 | 288.47 |
| Additional 60 plays loaded | 252.01 | 241.78 |
| Next build ready for projection | 305.79 | 285.72 |
| Next staged projection complete | 348.19 | 327.69 |
| Next swap | 348.19 | 327.70 |
| Next cleanup unit | 307.36 | 287.29 |
| Next generation peak | 395.88 | 327.70 |

Deep post-commit sizes after partition drops were 244.58 and 244.65 MiB. The cleanup unit is measured **inside** its transaction. The first generation produced 279,000 canonical listens and the next 279,060, both with 96,000 Spotify evidence links. The 22.30 MiB margin below stop on the second run is fixture-specific. The storage measurements preceded the additional per-unit stop checks and metadata changes. The smaller RPC tests exercise those controls.

The legacy engine admits some runs below stop which later cross it while growing. Consolidation and omitting the legacy cache alone reached 335.88 MiB initially and 375.52 MiB on the next update. Packing the scratch data addresses that second peak. No thresholds were changed. These fixtures preseed the catalog and differ in identity distribution, repetition, overlap and bloat from any owner's database. Never extrapolate this result as authorization. The live conservative estimate can still refuse a batch of this size.

## Private operator workflow after approval

1. Rehearse restore and compare schemas, ACLs, counts and logical hashes in isolation. Verify deployed migration parity, m1-reviewed decisions, automatic processing and the enabled deep build with complete projections. Ensure the operator can restore the old state and preserve newer device data. No owner switch is enabled by the migration.
2. Extract the export on the owner's device outside Git. Only Streaming_History_Audio_*.json, Streaming_History_Video_*.json and endsong variants are selected. Check expected file counts. Use the same input directory on every invocation. Keep private sessions and country excluded. The dry run is local.

```sh
node scripts/lde/spotify-import.mjs <directory> --current-mb <MiB> --existing-listens <count>
```

3. Review aggregate counts and warning codes, rejected files, repeats, calibration, projected staging, update and rollback budgets. Resolve invalid input and cross-file identical records before attempting upload. The generic offline model never grants approval. A private report must have a new path outside Git. Never publish exports, reports, per-play values, credentials, backup files or manifests.
4. Only after independent sign-off, the CLI accepts --upload together with --backup <encrypted-file> and --reviewed. This attests the operator verified the exact project, owner, backup, restore rehearsal, dry run and deployment approval. The CLI verifies integrity with lde-backup, requires a manifest with the application schemas, private permissions and age at most 24 hours. Project association and restore success require independent attestation. Use LDE_BACKUP_PASSPHRASE, LDE_SUPABASE_URL, LDE_SUPABASE_API_KEY (publishable or anon) and LDE_ACCESS_TOKEN (authenticated owner). No service key or relay secret. CI writes and redirects are refused. --accept-warnings acknowledges nonblocking warnings only.
5. The live gate checks readiness before begin, every five chunks and before commit. Count only missing chunks for additional raw storage, validate received hashes and reserve derived capacity for staged rows plus all committed music. Block unknown state, projected stop or manifest conflict. Each invocation sends at most 25 chunks of at most 1,000 rows. Retry transient calls up to three times. Resume with identical inputs. A staging batch defers new automatic work, so explicitly resume or roll back abandoned batches. Commit once, then let automatic processing handle the build. Validate counts, measured totals, review queue, hashes and another normal update. Verify a fresh post-import backup.
6. For undo, use the same files, --backup, --reviewed and --rollback <Spotify-batch-id> instead of --upload. Reinvoke until done. Each call removes up to 20,000 observations from the newest matching Spotify batch only. Do not remove later Companion uploads. A committed rollback invalidates inputs and requires the next staged rebuild. Verify statistics and surviving decisions against the expected state including later device records. Deletion does not immediately release database files. If processing cannot resume, keep the old served pair, stop further imports and rehearse isolated restore plus replay before any recovery operation.

The enforced backup and warning checks are CLI controls. Database ownership, matcher eligibility, capacity and build invariants are separate server controls. Never bypass a blocked CLI through direct RPCs. No UI, playback, relay or Companion changes belong to this PR.
