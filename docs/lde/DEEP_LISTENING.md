# Deep Listening — production readiness

> **Current status:** see the [dated roadmap](ROADMAP.md). The original
> readiness review below preceded activation. A committed Spotify import and an
> active packed build with Deep Listening enabled were verified read-only on
> 18 December. The active qualifier remains q1. This is not authorization for
> any new import, q2 switch or migration; the rehearsal/capacity gates remain.

**Historical readiness review (before activation).** All numbers below come from synthetic fixtures. No new production import, migration, configuration change or activation is approved by this review.

Start with the [private Termux guide](TERMUX_PREFLIGHT.md). Never attach private reports or examples to an issue or PR.

## Media identity

spotify-ext-2 recognizes book/chapter metadata first, episode/show metadata second, then track plus artist as music. Incomplete unidentified rows remain unknown. Both audio and music video rows follow the same q1, duration, strict matching, ranking, album, Wrapped and concert affinity paths. Container names have no effect on semantic keys. A constant preserves the former audio key slot. Manifest names are anonymous part numbers. A local callback tracks music from Video files for sampling only. Do not mix v1 batches with v2 or resume a v1 manifest with v2. Resolve legacy batches separately with their original approved tooling before starting.

## Canonical contract

The migration 20261215090001_lde_deep_listening.sql follows 20261215090000 Ambient ingestion and the 20261211090001 reviewed release. Confirm deployed definitions and grants against that baseline privately before rollout. The operator-only switch lde._deep_configure defaults off and requires m1-reviewed. Its version enters the input fingerprint. No API role gets the switch, matching helper, packed rows or reviewed ledger. The existing authenticated capacity RPC reports only the caller's batch progress plus database sizes.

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

The authoritative [deployment and import procedure](TERMUX_PREFLIGHT.md) requires independent approval for deployment and import. The default stop remains 400 MiB. The critical threshold is 425 MiB and the Free plan limit is 500 MiB. Raising the stop to 450 would cross the critical threshold. Growth, spill, concurrent writes and database bloat still matter.

The previous model reserved 300 bytes per source observation for staging based on the row layout. On PG17 the packed model calculates the maximum of sequential checks. Before building, the server reserves at least 200 bytes per source observation plus 10%. Before projection, the actual new build is already in the database. Add the larger of measured build growth or 64 bytes per observation to the projection allowance of 100 bytes per observation plus 10% and 1 MiB. Use the higher server rates and active or rehearsed bytes per canonical listen when applicable. Retain the larger of those two phases and observed staging growth. Keep the 220-byte incremental served allowance or observed served growth, whichever is larger. Neither the number of matches nor an expected cleanup reduces the estimate.

In the 375,000-observation PG17 high-overlap fixture, incremental build storage was 16,113,664 bytes initially and 15,900,672 on the next generation. These are under 44 bytes per input, compared with the 64-byte floor. Peak incremental staging was 37,076,992 bytes, below the 82,500,000-byte build guard. Disjoint first-build increments were 9,322,496 and 30,673,756 bytes respectively. Floors are empirical. The private PG17 rehearsal increases them for expensive histories and is mandatory. The fixture cannot bound arbitrary cardinality.

| Synthetic baseline and two generations | Bytes |
|---|---:|
| Current database floor | 141,557,760 |
| Remaining raw observations and identities | 97,008,000 |
| Incremental served generation | 50,160,000 |
| Packed staging | 82,500,000 |
| 15% reserve on these three additions | 34,450,200 |
| Subsequent total | 405,675,960 |

The first estimate is 360.41 MiB and the subsequent estimate is 386.88 MiB, down from a legacy subsequent estimate of 419.78. The first estimate retains simultaneous build and projection allowances and reflects the higher server build floor. The independent physical gate includes the larger of restored and current size, measured increase, 15% on that increase, maximum observed unit spill, and at least 30 MiB future growth. The reported stress sum adds growth and spill to the generic estimate as a sensitivity check. Its virtual build allowance is not an allocation concurrent with activation spill. If the private profile shows actual overlapping demand approaching critical, stop and reassess.

Only count an identity already staged when an intact contiguous prefix of the same manifest has been verified against the server and every row was inserted. The RPC interns exact identities before inserting observations. In that case subtract prefix tuple costs from the complete export costs. Otherwise reserve all remaining identities. The measured gate also charges excess live growth relative to that same prefix. Verify unrounded bytes at start, every five chunks and before commit. The generic and physical estimates can each veto admission.

The local PG17 record is authenticated with a key derived from the backup passphrase. It binds the backup manifest and verified archive, owner, export manifest, matcher inputs, timezone, baseline counts, prefix sizes and measured bounds. It contains aggregate costs and a fingerprint and must stay private. It guards against accidental mismatch and tampering by someone without the passphrase. It is not a server authorization token. The backup must still verify within 24 hours. An 18 server is diagnostic only. An 18 client can dump and restore a 17 source into an isolated 17 server. Failing either gate or any integrity check produces no new usable record.

## Private strict-v2 calibration

After the first real-data build in isolation, sample actual linked evidence and nearby independent observations. Use up to eight random examples per stratum, deduplicated across twelve strata (96 prompts maximum). Inspect Last.fm and Companion positives separately, reviewed triples, unlinked candidates within 120 seconds, harder negatives beyond 120 through 600 seconds, repeats, offline plays and music from Video containers. Verify actual media in the export. A container alone cannot prove the medium.

In addition to the original eight groups, startAligned tracks close start candidates, endOnly tracks a Last.fm timestamp at the Spotify end without a close start, competingAnchors flags conflicting evidence, and partial covers short, skipped or non-natural plays. Inspect the signed deltaStartMs and deltaEndMs, source-specific basis, reasonEnd and deviceFlags. Long-duration endpoints use a separate time index. Sources without a reliable start or strict recording stay outside this review. A Video container is only a local sampling hint.

Label the first pair or triple independently using timing, duration, version, playback interruptions and surrounding repeats. Use ? for uncertainty. Compare false merges, missed duplicates and unknowns separately per stratum against the population counts. The unique counters count each reviewed Spotify case once. memberships counts all applicable strata, including memberships outside the drawing pool. overlappingCases counts rows with several memberships. anchors partitions cases into competing, start, end and neither. Overlapping samples cannot be summed into a global error rate. Owner labels are provisional judgments, including those marked missed. They cannot establish precision or recall for the population. Missing starts, unmatched recording identities and longer offsets are outside this sample. Compare coverage with export and identity reports. Investigate gaps, any false merge, systematic misses and uncertain clusters before activation. Preserve the underlying observations and review queue. Add synthetic regressions for error patterns and repeat with a fresh holdout after any change. Small samples cannot prove zero errors. No labels are persisted and no thresholds are tuned automatically.

## Deployment, import and undo

Follow the [single operator procedure](TERMUX_PREFLIGHT.md). Never bypass the CLI by calling a write RPC directly.
