# Deep Listening — data foundation, PR #193

**Draft. Production remains closed pending separate approval.** All numbers below come from synthetic fixtures. No production query, import, migration, configuration change or activation is part of this work.

Start with the [private Termux guide](TERMUX_PREFLIGHT.md). Never attach private reports or examples to an issue or PR.

## Media identity

spotify-ext-2 recognizes book/chapter metadata first, episode/show metadata second, then track plus artist as music. Incomplete unidentified rows remain unknown. Both audio and music video rows follow the same q1, duration, strict matching, ranking, album, Wrapped and concert affinity paths. Container names have no effect on semantic keys. A constant preserves the former audio key slot. Manifest names are anonymous part numbers. A local callback tracks music from Video files for sampling only. Do not mix v1 batches with v2 or resume a v1 manifest with v2. Resolve legacy batches separately with their original approved tooling before starting.

## Canonical contract

The migration 20261215090000_lde_deep_listening.sql extends the repository's 20261211090001 reviewed release. Confirm deployed definitions and grants against that baseline privately before rollout. The operator-only switch lde._deep_configure defaults off and requires m1-reviewed. Its version enters the input fingerprint. No API role gets the switch, matching helper, packed rows or reviewed ledger. The existing authenticated capacity RPC reports only the caller's batch progress plus database sizes.

- Run q1 and the existing reviewed Companion/Last.fm decisions first. Retain the approved Companion primary, role-2 Last.fm evidence and device offset. Never infer a new Companion/Last.fm decision via Spotify.
- strict-v2 examines the same strict recording only. Compare the estimated Spotify start (end minus measured milliseconds) against actual starts. The 2-second maximum is a deliberately narrow release candidate for private calibration. The 120-second search is for ambiguity detection. A 122-second raw neighborhood includes vetoes on either side of UTC windows, including excluded plays. Cross-window candidates stay separate for review.
- Last.fm date.uts remains a scrobble timestamp represented as start by the existing parser. Do not reinterpret a complete export using a small review sample. Spotify supplies end and measured listening time. Subtraction is only an estimated start. Companion has device start, end, flags and measured duration. Pauses can make elapsed time longer, seeking and partial plays can make the listened interval discontinuous, and offline clocks are unverified. Neither a shared endpoint nor a duration alone identifies a playback.
- strict-v2 also checks competing Spotify ends within two seconds of the Last.fm timestamp for the same recording. A repeat can start exactly when the preceding observation ends. In that case the start candidate is vetoed. The 25-day lookback covers the full nonnegative int4 millisecond range across month boundaries and does not widen the acceptance window. An endpoint by itself produces no link. Independent observations are retained. The private sampler exposes endpoint-only cases even outside the ordinary start search. Existing reviewed Companion/Last.fm pairs survive a veto.
- A natural, qualified, online Spotify play with known time can support one source-asserted Last.fm listen or one qualified Spotify Android Companion listen. Check device flags, compatible provider IDs and measured duration agreement within two seconds. A triple requires an already applied reviewed pair and direct agreement with both starts. Repeats, skipped, offline, conflicting and uncertain near-neighbors remain independent. Review items use the existing private queue. Resolving a case requires operator review, never automatic approval from the queue.
- One retained primary, one duration from Spotify and one source bit per contributor. Preserve the primary qualification. Unknown time stays null. No fabricated time, deletion of raw observations or broad artist aliases. The evidence key prevents reuse. Activation validates counts, endpoint types, source membership, duration, identity and uniqueness after a complete staged projection. Hashes incorporate the linked record keys. Metadata reports spotify_links and spotify_review separately from reviewed_pairs. The global cross_source_reconciled flag stays false because partial coverage cannot establish a complete reconciliation.
- Spotify and Companion cases with no measured offset or explicit seek/pause signal cannot be perfectly classified. Start agreement alone cannot establish that no pause occurred. Calibrate on owner-reviewed positives and negatives before enabling. Raw history and source coverage remain factual per-source reads. Canonical totals come from the served build and projections.

## Storage and recovery

Blue/green only. Keep the existing active build and projection while the new generation is staged, perform the invariant-checked swap in one transaction, then reclaim retired partitions. No manual rebuild or replacement fallback. The automatic engine still rebuilds all months on changed input. Chunk resume and transaction checkpoints are independent of this full rebuild.

Deep builds omit the unused legacy agg_daily_artist cache. The existing p2 projections derive their totals from listens. Yearly scratch rows for all-time rollups are stored as ordered, typed arrays by kind in a private per-run partition. All fields are accumulated together, then expanded in lockstep for the same sums, date extrema and source masks. Both scratch formats are readable for in-flight runs. Drop scratch at cleanup. Existing rankings, weekly series, day totals, Wrapped and owner APIs retain their contracts.

The Deep Listening release sets warning, operational stop and critical thresholds to 300/400/425 MiB respectively. The existing build and projection admission checks still apply. Deep processing additionally checks stop between growing automatic units. Stop is an admission threshold, not a physical filesystem quota. A single transaction can still grow the database. Keep independent headroom for variance, other writers and later rebuilds.

## Physical layout for strict-v2

Deep builds group up to 512 ordered canonical rows into typed PostgreSQL arrays per UTC month and build. The array stores every canonical field, including nullable timestamps and uncertainty. It does not reconstruct the served build from mutable input batches. A separate set of up to 512 aggregate rows per run, local year and kind replaces the per-entity heap and B-tree entries in deep projections. Neither layout is shared between generations. Monthly projection and weekly queries prune blocks by UTC month before the original exact time filters. The private security-invoker views lde._canonical and lde._entities union old row storage with block storage. Direct scans of lde.listens or lde.proj_entity alone are incomplete for deep builds.

The migration rebinds an explicit list of reader signatures, retaining the original predicates and grants. Check those functions against deployed definitions in isolation before rollout. New readers must use the private views. Existing non-deep runs continue writing row tables. The migration is still an undeployed draft. Start from the reviewed pre-Deep release on a fresh restore. Do not reapply over an older draft migration.

Each block belongs to a separately droppable RLS partition. No API role gets direct access. Commit uniqueness is checked on expanded canonical IDs before activation and on entity keys before packing. Secondary evidence keeps its observation key. Projection and canonical size accounting includes block leaves and their indexes. A packed active build reserves at least the existing default bytes per listen in server estimates, including when switching back. The operator livePlan coefficients, 15% rehearsal reserve, thresholds and separate approval requirements remain intact.

The trade-off is decompression for reads, especially arbitrary lookup by observation ID. Check latency, spill and transaction deadlines on a representative restore. Separate set joins check membership and non-reuse without expanding the snapshot per evidence record. Old releases that read only row tables cannot serve packed builds. Switch off through the existing private configuration and finish an approved blue/green row rebuild with independent capacity checks before any downgrade. Preserve the encrypted backup.

## Rehearsal

Use a non-root account with PostgreSQL 17 tools and Node 20+. Repeat on PostgreSQL 18 for diagnostics only. The comparison needs the existing Git object 185c7a6. No database URL is used.

```sh
LDE_REQUIRE_PG=1 node --test scripts/lde/db/deep-listening.test.mjs scripts/lde/import/spotify*.test.mjs
for scenario in --high --disjoint --ambiguous; do
  node scripts/lde/bench/deep-listening.mjs --before "$scenario"
  node scripts/lde/bench/deep-listening.mjs "$scenario"
done
LDE_REQUIRE_PG=1 node --test scripts/lde/db/spotify-rehearse.test.mjs
```

The benchmark uses a disposable Unix-socket cluster, set-based inserts for volume and real automatic build, projection, activation and cleanup functions. The RPC test separately exercises the parser, authenticated transport, encrypted backup verification, interrupted upload, retry, identical manifest, altered evidence refusal, later device upload and LIFO undo. The scale run does not measure HTTP, chunk-ledger overhead or a real user's overlap.

PostgreSQL 17.12. Synthetic catalog preseeded with 8,000 artists and 48,000 recordings. 36,000 Last.fm, 3,000 Companion and 48,000 Spotify source tracks. 144,000 Last.fm plus 3,000 Companion plus 228,000 Spotify observations. 96,000 known overlaps. Another 60 device plays trigger a second full rebuild. Samples use pg_database_size in MiB at unit boundaries. They exclude WAL and do not capture every intra-statement allocation.

The synthetic harness samples storage before dropping the old projection and measures packed scratch immediately before its drop. It sums PostgreSQL temporary files per automatic unit using the disposable server log. The private runner instead samples temp_bytes between distinct backend calls, without enabling SQL logging. Treat missing counters as unknown. The synthetic harness uses a fixed simulated current size of 135 MiB and a 30 MiB growth scenario. Its generic model uses unique full metadata tuples without credit for preseeded identities or predicted links. Compare this independently with the measured budget. Every diagnostic reports approval false.

Historical comparison before ordering index inserts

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

## Ordered writes and sensitivity to overlap

Insert listens and yearly/all-time entity projections in primary key order to reduce B-tree page splits without dropping indexes. Same preseeded fixture, now also exercising paged rollback. The disjoint variant shifts Spotify timestamps outside the search window while keeping the same identity distribution.

Before indexing rollback, ordered writes measured 283.75 and 321.63 MiB with 96,000 links, or 290.11 and 330.48 MiB without links. However, the last undo page also removes 48,000 orphan source tracks. Without an index on observations.source_track_id each foreign-key check can scan the surviving history. The migration includes that index and the benchmark prints per-page timings including final identity cleanup. Budget its space during migration and subsequent ingestion, and schedule the index build with a reviewed lock window. See the [PR verification results](https://github.com/mr-tanq/concerts/pull/193) for the indexed runs. Verify hosted transaction deadlines separately.

## Capacity review against 185c7a6

Keep production blocked. All fixtures in this section are synthetic. The measurements include the second full build, retention of the previous generation until swap, another 60 device plays, paged Spotify undo and a recovery build. Compare the four projection hashes and the independent post-rollback digest. Timings are local elapsed times under varying concurrent test load. They do not predict hosted latency.

The annual step aggregates one entity kind at a time. Only the identity, day, qualification, source and milliseconds enter the distinct-day sort. Artists are retained in full. Tracks and albums use the union of two limited rankings with the original C-collated tie keys. The positive-play filter still runs after both limits. Scratch groups by kind and the low three identity bits. Each all-time step reduces eight groups sequentially, with the same identity always in one group. Ordered packing checks uniqueness across 512-item boundaries. Skew and unusually dense years can still spill. The complete year and its aggregates still occupy backend memory.

Activation checks canonical uniqueness on narrow IDs after filtering mandatory fields. The independent total includes invalid rows, so any invalid or repeated ID fails. A separate join rejects reuse of a secondary observation. Indexed raw endpoint probes must validate exactly the full evidence count against the unique canonical keys under the existing lock. No change to strict-v2, reviewed decisions, work_mem, owner predicates or swap boundaries.

### First full build, high overlap

| Maximum temporary writes per unit, MiB | PG17 before | PG17 after | PG18 before | PG18 after |
|---|---:|---:|---:|---:|
| Annual | 56.07 | 12.86 | 56.07 | 10.18 |
| All-time kind | 41.40 | 7.84 | 41.40 | 7.84 |
| Final hash | 18.95 | 18.95 | 13.13 | 13.13 |
| Swap | 59.99 | 18.99 | 59.31 | 18.31 |

The repeated control exposed more activation spill than the earlier 56.07 MiB annual maximum. Compare against the larger value. These are sums of logged bytes within each unit. Do not add independent maxima across units. PG17 packed scratch immediately before cleanup increased from 5.40 to 6.66 MiB. The change trades some stored space for smaller intermediate joins and sorts. Full database peaks include that cost.

### Observation indexes

Run `node scripts/lde/bench/deep-listening.mjs --indexes` separately. The disposable copies compare freshly built indexes with identical predicates and report the median of three EXPLAIN ANALYZE runs. The 128-tenant layout deliberately interleaves owners. The probe covers retrieval only and keeps its relations out of capacity measurements.

| PG17 mixed owners | MiB | Shared blocks | ms |
|---|---:|---:|---:|
| Owner and time | 14.55 | 25 | 0.079 |
| Time alone | 7.65 | 70 | 0.500 |
| Owner and time for music only | 14.55 | 25 | 0.079 |
| Owner and batch | 2.59 | 1,788 | 9.278 |
| Batch alone | 2.61 | 1,789 | 4.452 |
| BRIN batch, 16 pages per range | 0.03 | 4,688 | 40.214 |

Retain the existing indexes. A music-only predicate saves nothing on the music fixture and misses non-music paths. Batch alone saved only 72 KiB on one owner and grew on mixed owners. BRIN was competitive for contiguous batches but expensive under interleaving. The live-shaped incremental fixture uses 8.05 MiB for the primary key, 26.73 for exact owner/source/record-key uniqueness, 2.36 for batch, 18.25 for time and 5.99 for orphan cleanup. The 16-byte source keys occupy 6,000,000 payload bytes. Of 7,394,559 source metadata bytes, 3,142,677 were distinct. Even perfect interning saves at most 4.06 MiB of those payloads before dictionary and reference overhead. Do not truncate keys or assume compression.

### Admission at 400 MiB

Compare unrounded bytes. A warning needs explicit operator review. Both estimates must be below the effective stop, and only a representative PostgreSQL 17 restore can supply comparable rehearsal evidence. PostgreSQL 18 is always diagnostic. A successful rehearsal never grants production approval.

The high-overlap synthetic fixture uses a 135 MiB floor and the same 228,000 incoming and 147,000 existing observations as the comparison. The first build fits the new stop. The following full rebuild exceeds it by 20,745,560 bytes. The private runner prints the following aggregate components of the second estimate, including on refusal.

| Component | Basis | Bytes |
|---|---|---:|
| Database | Current size including already staged rows | 141,557,760 |
| Raw | Remaining observations, identity upper bounds and URI bytes | 97,008,000 |
| Served | 228,000 incoming × 220 | 50,160,000 |
| Staging | 375,000 total × 300 | 112,500,000 |
| Reserve | 15% of raw, served and staging | 38,950,200 |
| Subsequent total | Both generations coexist | 440,175,960 |

The served allowance covers the incremental active generation while staging covers the entire replacement. These costs overlap in time. The separate measured gate adds at least 30 MiB future growth and per-unit spill to its reserved peak. No rounding, overlap estimate or measured compression credit changes the generic gate.

### Independent bounds and next architecture

The generic gate still reserves every unseen identity, all remaining raw rows and derived work on all staged observations. Its first and subsequent peaks are 348.61 and 419.78 MiB. A fully staged 240 MiB synthetic database still fails before commit. Tests also vary identity cardinality and URI width independently. Incremental observation storage was about 336 bytes per added row including indexes, already above the 300-byte base before its margin. The preseeded catalog cannot validate a discount for new artists or recordings. Metadata width, repeated page splits and temporary allocations have no universal bound in this fixture. The benchmark separately prints a stress total adding 30 MiB and observed spill to the generic peak. This sensitivity calculation cannot admit an import.

If both gates cannot pass, prototype immutable owner-scoped monthly segments with a compact exact record-key directory. Preserve every raw field and source key in typed columns with reversible per-segment dictionaries. Keep new writes in an indexed tail. Reference unchanged canonical segments from a new generation manifest only after checking all dependent windows, matcher version, exclusions, review ledger, identity mappings and source coverage. Rebuild affected neighbors including strict-v2 boundary candidates. Publish a complete manifest and projections in one transaction. Pin the previous manifest for undo, including later device activity, and reclaim only unreferenced segments. Test the all-dirty case, restore, interruption, concurrent reads and worst-case identities before deriving any replacement bounds. Reuse alone cannot guarantee a smaller first import. The existing generic peak needs more than 19.78 MiB of defensible reductions even before extra growth and spill.

## Private capacity decision before deployment

Run the Termux script on trusted private storage with an existing encrypted owner backup and the full extracted export. For a noninteractive aggregate run use the same environment as the wrapper and omit --review from the following command.

```sh
node scripts/lde/spotify-rehearse.mjs <archive> <directory> <currentMiB> <growthMiB> --review
```

1. Check archive provenance and age, schema parity, measured live size, role grants, PostgreSQL version/settings, file inventory, per-year totals and private exclusions. The local auth shim models a single owner. Incompatible restores stop the exercise. Use a fresh cluster per trial.
2. Compare restored and post-import observation and identity counts and relation bytes including indexes. Compare actual strict links, reviews, measured time and canonical counts. Record peaks for the enabled baseline, every import chunk, first automatic generation, a later 60-play device update, paged undo and recovery rebuild. Verify the original logical hash, reviewed count and measured time with the later plays retained. Do not assume rollback frees disk.
3. Budget the larger of live and restored size plus the largest increase over restore, 15% extra on that increase, the largest per-unit temporary spill counter increase and a growth allowance of at least 30 MiB. Estimate growth through the next capacity review from observed ingestion, identity growth, derived copies and other schemas. Repeat on a fresh restore and use the worse result. Increase reserves for observed variance. Check temporary disk, WAL, other writers, hosted timeouts and available space independently. Boundary samples can miss transient peaks and cumulative spill counters are an approximation. Unknown headroom blocks activation.
4. Keep both gates. The synthetic 419.78 MiB livePlan estimate exceeds 400 MiB even if the private measurement is smaller. Neither a successful local run nor the 425 MiB emergency threshold authorizes a write. If blocked, profile the largest relations on the restore and benchmark any further compression against both overlap scenarios and rollback before another review. Never override livePlan, split the export to pass it or use replacement mode.

## Private strict-v2 calibration

After the first real-data build in isolation, sample actual linked evidence and nearby independent observations. Use up to eight random examples per stratum, deduplicated across twelve strata (96 prompts maximum). Inspect Last.fm and Companion positives separately, reviewed triples, unlinked candidates within 120 seconds, harder negatives beyond 120 through 600 seconds, repeats, offline plays and music from Video containers. Verify actual media in the export. A container alone cannot prove the medium.

In addition to the original eight groups, startAligned tracks close start candidates, endOnly tracks a Last.fm timestamp at the Spotify end without a close start, competingAnchors flags conflicting evidence, and partial covers short, skipped or non-natural plays. Inspect the signed deltaStartMs and deltaEndMs, source-specific basis, reasonEnd and deviceFlags. Long-duration endpoints use a separate time index. Sources without a reliable start or strict recording stay outside this review. A Video container is only a local sampling hint.

Label the first pair or triple independently using timing, duration, version, playback interruptions and surrounding repeats. Use ? for uncertainty. Compare false merges, missed duplicates and unknowns separately per stratum against the population counts. The unique counters count each reviewed Spotify case once. memberships counts all applicable strata, including memberships outside the drawing pool. overlappingCases counts rows with several memberships. anchors partitions cases into competing, start, end and neither. Overlapping samples cannot be summed into a global error rate. Owner labels are provisional judgments, including those marked missed. They cannot establish precision or recall for the population. Missing starts, unmatched recording identities and longer offsets are outside this sample. Compare coverage with export and identity reports. Investigate gaps, any false merge, systematic misses and uncertain clusters before activation. Preserve the underlying observations and review queue. Add synthetic regressions for error patterns and repeat with a fresh holdout after any change. Small samples cannot prove zero errors. No labels are persisted and no thresholds are tuned automatically.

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
