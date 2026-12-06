# Synthetic storage and timing benchmark (LDE.1b)

`scripts/lde/bench/storage-benchmark.mjs` (run 6 December 2026, PostgreSQL 16.15 on a throwaway
local cluster, **synthetic data only**). Every row went through the real RPCs as an authenticated owner
in 1,000-row chunks; builds ran through `lde_build_start/step/activate/gc` exactly as a client would.

```sh
node scripts/lde/bench/storage-benchmark.mjs --scale 1 --json /tmp/bench.json   # as a non-root user
```

**Volumes (scale 1):**
- 180,000 Spotify-shaped observations: end-basis timestamps, `ms_played` known, about 3% podcasts;
- 144,235 Last.fm-shaped observations: start-basis timestamps, no `ms_played`;
- 8,969 artists, 53,548 recordings and 85,779 source tracks, with realistic string lengths;
- listening generated in sessions, with Zipf-like artist popularity, across 2008–2026 (217 monthly windows).

## Storage

Sizes include tables, indexes and TOAST. The empty project baseline is 8.8 MB.

| State | Database | `lde` schema | Largest relations |
|---|---|---|---|
| After import (observations + identity) | 143.0 MB | 133.1 MB | observations 95.9, source_tracks 22.1, recordings 13.1, artists 1.5 |
| **One active build** | **196.1 MB** | 185.3 MB | + listens 39.3, agg_daily_artist 12.1, review_items 0.5 |
| Peak, blue/green rebuild (two builds) | 248.2 MB | 237.4 MB | two sets of build partitions |
| After GC (partition drop) | 196.6 MB | 185.7 MB | space returned immediately |
| After a replace-mode rebuild | 196.7 MB | 185.9 MB | peak stays at one build |
| After 4 rebuilds (steady state) | **196.8 MB** | 185.9 MB | no creep |

Production today is 12 MB. Against the Supabase Free limit (500 MB, read-only past it) and the LDE
thresholds (warn 300, stop 350, critical 425):

- the expected history fits at about **40% of the plan**;
- even the blue/green peak stays below the warn threshold;
- `auto` mode switches to replace rebuilds once a peak would reach 300 MB.

The Companion adds an estimated 8–10 MB a year (architecture §8).

### What the benchmark changed

The first run of the as-built schema exposed three problems. All three were fixed and re-measured.

| Finding | First run | Fix | Now |
|---|---|---|---|
| A play gap of years overflowed `int` in duplicate detection (a **crash**) | `integer out of range` | Compute the gap only for plays less than a day apart; regression test added | fixed |
| Redundant identity evidence rows | 31 MB per build | m0 stores only non-identity evidence | 0.3–0.6 MB |
| Deleting old builds left dead space, so the files crept up | 248 → 266 MB over rebuilds | Derived tables partitioned by build; GC drops partitions | flat at 196.8 MB |
| Activation scanned the whole build | 1,984 ms | Per-window hashes and counters | 220 ms |

The first run used uniformly random plays. That inflated `agg_daily_artist` to 313k rows (38 MB). The
session-shaped generator gives 99.6k rows (12 MB), which is closer to how people actually listen.
Real data may land between the two.

## Timings (per RPC call, this machine)

| Call | p50 | p95 | max |
|---|---|---|---|
| `lde_import_put_chunk` (1,000 Spotify rows) | 106 ms | 122 ms | 134 ms |
| `lde_import_put_chunk` (1,000 Last.fm rows) | 95 ms | 114 ms | 196 ms |
| `lde_build_step` (one month) | 47 ms | 63 ms | 92 ms |
| `lde_build_activate` | — | — | 220 ms |
| `lde_build_gc` (drop one build) | — | — | 1,613 ms |
| `lde_build_start` | — | — | 129 ms |

Totals:
- the full import (324k rows, 325 chunks) took 36 s;
- a full build took about 11 s across 217 calls.

PostgREST's statement timeout for `authenticated` is 8 s. The slowest call here is GC at 1.6 s, which
includes identity garbage collection. Supabase Free runs on shared CPU, so expect 2–4× slower
calls; that still fits within 8 s. **Confirm this on production at the LDE.3a gate** (run
`lde_build_gc` and time it).

## Limits of this measurement

- The names and distributions are synthetic. Real title lengths, the distinct-track ratio and
  duplicate rates will move the numbers by perhaps ±20%. Re-measure with `capacity-check.sql` after
  the real Spotify import (LDE.3a).
- It ran on PostgreSQL 16, while production runs 17.6. On-disk sizes are comparable.
- The "Last.fm-shaped" rows exist only to measure volume. No Last.fm parser exists (LDE.2b waits
  for the real export).
- The 2,676 duplicate suspects are an artefact of the generator (short replays within 30 s on the
  Last.fm-shaped source). They show that duplicate suspects are flagged, counted and kept.
