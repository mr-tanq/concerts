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
| After import (observations + identity) | 139.5 MB | 130.5 MB | observations 93.3, source_tracks 22.1, recordings 13.1, artists 1.5 |
| **One active build** | **192.0 MB** | 182.9 MB | + listens 39.4, agg_daily_artist 12.1, review_items 0.5 |
| Peak, blue/green rebuild (two builds) | 244.2 MB | 235.0 MB | two sets of build partitions |
| After GC (partition drop) | 192.5 MB | 183.3 MB | space returned immediately |
| After a replace-mode rebuild | 192.6 MB | 183.4 MB | peak stays at one build |
| After 4 rebuilds (steady state) | **192.6 MB** | 183.4 MB | no creep |

Re-run after the pre-merge hardening pass (`bench-5`, same generator and scale). The earlier run
measured 196.1 MB for one build and 248.2 MB at the blue/green peak; the difference is run-to-run
noise in the observations heap. One build's partitions (heap + indexes + TOAST) are about 52 MB.

**Capacity projection check.** The hardened `lde_build_start` projects a rebuild as
measured bytes per listen × listens × 1.1. Here that is about 52 × 1.1 ≈ 57 MB, so the projected
blue/green peak is about 249 MB against the measured 244.2 MB: it errs high by 2%. For a first
build (no measurement yet), the default of 200 bytes per listen projects about 69 MB against
the actual 52 MB. `auto` chose blue/green because the projected peak stayed below 300 MB. In
the first version, the estimate summed the partitioned parents (always 0), so `auto` would have
chosen blue/green at any size.

Production today is 12 MB. Against the Supabase Free limit (500 MB, read-only past it) and the LDE
thresholds (warn 300, stop 350, critical 425):

- the expected history fits at about **40% of the plan**;
- even the blue/green peak stays below the warn threshold;
- `auto` mode switches to replace rebuilds once a **projected** peak would reach 300 MB, and no
  build starts whose projected peak would reach 350 MB (tested near the thresholds in
  `scripts/lde/db/hardening.test.mjs`).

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
| `lde_import_put_chunk` (1,000 Spotify rows) | 101 ms | 128 ms | 210 ms |
| `lde_import_put_chunk` (1,000 Last.fm rows) | 88 ms | 113 ms | 161 ms |
| `lde_build_step` (one month) | 43 ms | 63 ms | 76 ms |
| `lde_build_step`, replace mode | 42 ms | 63 ms | 127 ms |
| `lde_build_activate` | — | — | 249 ms |
| `lde_build_gc` (drop one build) | — | — | 1,531 ms |
| `lde_build_start` (now includes the capacity projection) | — | — | 166 ms |

The hardened `put_chunk` and `build_step` hold their working set in plpgsql arrays instead of
temporary tables. Timings are unchanged within noise.

Totals:
- the full import (324k rows, 325 chunks) took 35 s;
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
