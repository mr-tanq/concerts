# LDE.6d — Automatic canonical rebuild and projection refresh

Status: **prepared, not applied, not scheduled, not enabled.** Production
changes and activation need the owner's explicit approval
([PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md) §13).

## 1. What it does

When new listening observations are committed (a Companion upload, an
import, a rollback, a decision), the server rebuilds the canonical listens
and the Self projections **by itself**, using the existing LDE.1b build
engine and the LDE.5/6b projection engine unchanged. Nothing depends on an
open browser or on the phone: the work runs inside the database, started by
`pg_cron` (Supabase Cron, free on every plan). The Companion does exactly
what it did before (upload, then sleep); it does no extra work, so there is
no additional battery cost on the phone.

Qualification (q1), the matcher (m0), the absence of cross-source
reconciliation (LDE.3c), privacy and source coverage are the engines' own
and are not changed: the automatic result is **byte-for-byte the manual
result** (same `listens_hash`, same `projection_hash`; tested).

## 2. Pipeline

One owner at a time, one bounded **unit** per transaction:

| Phase | Unit | Serving meanwhile |
|---|---|---|
| idle → building | `lde_build_start('blue_green')` (never `replace`) | previous build + projection |
| building | `lde_build_step`: one UTC month | previous |
| projecting | one step of a **staged** projection of the new, not yet active build (the exact 6b plan, version `p2`) | previous |
| swapping | ONE transaction: `lde_build_activate` (fingerprint and invariant checks unchanged), then the staged run is the served one and other runs are dropped | the new pair, atomically |
| cleanup | frees the previous build (partition drops, as `lde_build_gc`, without its identity sweep: §6) | new |

Why staged: projecting *after* activation would leave Self with no
statistics for the length of the projection (reads require a complete run
of the active build, and GC drops the old build's runs). Staging both and
swapping in one commit keeps **the last successful consistent dataset
served until its replacement is complete**.

The only addition to the engines' semantics: before projecting a staged
build, `metrics.listens` (normally written at activation) is set to the
build's stored listen count, because the projection invariants compare
against it. Activation re-checks that count against the per-window counters
and overwrites the key, so a disagreement fails activation instead of
serving anything.

## 3. Scheduling and batching

- `lde.auto_tick(budget_ms default 20000)` is a **procedure** (it commits
  after every unit). It runs as its caller (the cron job owner,
  `postgres`), not `SECURITY DEFINER`, pins its `search_path` per
  transaction, and no API role can execute it.
- The job (`supabase/ops/lde-auto-schedule.sql`): every 5 minutes, at most
  20 s of work per run. A run with nothing due reads two small tables.
  Supabase recommends at most 8 concurrent jobs of at most 10 minutes; this
  is one job of at most about 20 s.
- Work starts only when the build fingerprint (committed batches,
  decisions, settings) differs from the active build's, and:
  - **quiet period** (default 15 min): the newest committed batch is that
    old, so a burst of uploads is processed once;
  - **minimum interval** (default 60 min) since the last automatic rebuild;
  - **maximum wait** (default 240 min): while a phone keeps uploading every
    few minutes the quiet period might never pass, so once the oldest
    unprocessed batch is this old, processing starts anyway;
  - no import is staging or rolling back.
- With an active build but no complete projection in the configured time
  zone, only the projection runs (`due = project`).

## 4. Safety

- **Concurrency.** A session advisory lock: one tick at a time; a second
  tick returns at once. Each unit takes the owner lock (`lde._lock`) that
  Companion uploads also take, for one unit only (benchmark: the longest
  unit, §6), well under the upload RPC's statement timeout, so uploads are
  never refused because of processing.
- **Resumable.** All state is committed per unit (`lde.auto_state`); a
  killed tick loses at most one unit and the next tick continues.
- **Superseded.** If plays arrive while staging, activation refuses
  (`lde_build_input_changed`); this is recorded as `superseded` (not a
  failure), the stale build is freed and the next run starts from the
  current inputs. The previous dataset stays served throughout.
- **Failures** are recorded by **code only** with backoff
  5 min · 2ⁿ (capped at 6 h; capacity errors 6 h). A deterministic failure
  (an invariant) is not retried in a loop. After 8 consecutive failures
  the owner is **halted** until they enable again. A tick never works on
  an owner again in the same run after an interruption.
- **Capacity.** The engines' own guards apply (no build or projection
  starts if its projected peak reaches the stop threshold, 350 MB; steps
  stop at critical). Blue/green needs room for one extra build and run:
  at 305,600 observations the peak is 291 MB (§6), just under the 300 MB
  warning. As history grows, the guard refuses with
  `lde_capacity_projected_stop`, processing backs off for 6 hours and the
  previous dataset stays served: the owner then prunes or moves history
  off Free ([CAPACITY.md](CAPACITY.md)). The schedule itself costs a few
  milliseconds per run when nothing is due.
- **Isolation.** Each owner is processed separately; one owner's halt or
  failure does not block another.

## 5. Controls, status, rollback

| What | How |
|---|---|
| Schedule (key 1) | `supabase/ops/lde-auto-schedule.sql` (needs pg_cron) |
| Owner switch (key 2) | `supabase/ops/lde-auto-owner.sql`, or `lde_auto_configure(true, tz, …, p_confirm => 'ENABLE AUTOMATIC PROCESSING')` as the signed-in owner; `false` needs no phrase. Enabling clears a halt and backoff |
| Settings | `p_quiet_minutes` 0–1440, `p_min_interval_minutes` 0–1440, `p_max_wait_minutes` 0–2880, `p_timezone` (IANA; defaults to the stored one, else the zone Self was last projected in) |
| Status (owner) | `lde_auto_status()`: phase, progress, serving build/run, last success and duration, failures, last error code, next attempt, the last 20 log entries (action, time, ms, code). Contract: [SELF_INTEGRATION.md](SELF_INTEGRATION.md) §13 |
| Status (operator) | `supabase/ops/lde-auto-status.sql` (read-only); `lde-deploy-verify.sql` row `lde6d_auto_schedule` |
| Emergency stop | `supabase/ops/lde-auto-unschedule.sql` |
| Rollback | `supabase/ops/lde6d-rollback.sql`: back to LDE.6c exactly; the served dataset is kept |

Privacy: the tables hold ids, phases, counts, durations and error codes
only; the log is capped at 200 entries per owner. Nothing about processing
is reachable from GitHub Actions, the public site or public storage
(privacy guard test); the migration itself schedules nothing.

## 6. Benchmark: full versus incremental

`scripts/lde/bench/auto-rebuild-benchmark.mjs` (local only, not in CI) on
the synthetic 305,600-observation history of the LDE.5 scale test (10 years
of Spotify, 7 of Last.fm, Companion plays; 300,533 canonical listens). One
local run, 10 December 2026; timings are indicative, not Supabase's.

**Full pipeline from nothing** (one unit per call):

| Units | Kind | p50 | max | total |
|---|---|---|---|---|
| 144 | build window (one UTC month) | 65 ms | 142 ms | 9.3 s |
| 145 | projection month | 66 ms | 148 ms | 9.5 s |
| 13 | projection year | 616 ms | 902 ms | 7.8 s |
| 13 | projection weekly series (6b) | 412 ms | 456 ms | 5.3 s |
| 19 | other projection steps, swap, cleanup | | 245 ms | 1.2 s |
| **337** | | | **955 ms** | **32.2 s** |

**A Companion upload (60 plays in the newest month) processed by
`lde.auto_tick(20000)`** exactly as the cron job runs it: **2 ticks**
(20.5 s + 7.5 s), so the new statistics are served one schedule period
(5 min) after the first tick. Every unit timed inside one long session
(cached plans, as in a tick): longest **926 ms** (a projection year);
building max 78 ms, swap 169 ms, cleanup 5 ms. That is the longest time a
Companion upload can wait for the owner lock, well inside its statement
timeout. Database: 199 MB served, **291 MB peak** during staging
(blue/green: one extra build and run), back to 201 MB after cleanup.

Found and fixed by this benchmark: `lde_build_gc`'s identity sweep took
**48.8 s in a single unit** when 3,000 orphan source tracks existed,
because `lde.observations.source_track_id` (a foreign key) has no index,
so each deleted orphan scans every observation. The automatic cleanup now
frees builds only (5 ms); the sweep stays with the manual paths that create
orphans (import rollback, delete), as before. Adding the index (about
7 MB at this volume) would fix those paths too; it is left as a separate,
capacity-reviewed decision.

**Incremental, estimated** (not implemented) for the same upload:

| | Full (implemented) | Incremental (estimate) |
|---|---|---|
| Build | 8.6 s (144 windows) | 0.1 s affected window + 0.27 s copying every unaffected row into the new build (blue/green cannot edit the served build in place) ≈ **0.4 s** |
| Projection | 23.3 s (190 steps) | 12 affected steps (the month ±1, that year's year, weekly and wrapped steps, all-time, cleanup, verify, finalize) ≈ **1.8 s** |
| Wall time to served | 2 ticks (~5 min) | 1 tick (~0 min) |
| Peak space | +92 MB | +92 MB (the same: a complete new build and run) |

**Decision: full rebuild.** Incremental would save about 30 s of database
time per update (about 2 minutes a day at four uploads a day) and one
schedule period of latency, which the 15-minute quiet period dominates
anyway. It would save **no space**: the peak is the same. And it needs new
engine paths (copy-forward of partitions, partial projection plans, hash
chains over reused steps, duplicate suspects across window boundaries)
that would no longer be the verified engines, losing the property that the
automatic result is identical to the manual one. Revisit if the history
grows several-fold, if updates must appear within a minute, or if the
measured CPU on Supabase approaches the Free plan's limits. The estimate is
a lower bound: it ignores that correctness work.

## 7. Tests

`scripts/lde/db/auto-processing.test.mjs` (CI, synthetic histories):
grants and shape of the tick and RPCs; configuration validation; disabled
owners untouched; the automatic result equals the manual build and
projection exactly; no-op ticks; the previous dataset served at every unit
until the swap; resume after killed backends; one tick at a time; quiet
period, minimum interval and maximum wait; an upload during staging
supersedes; capacity refusal with 6 h backoff and recovery; a deterministic
projection failure backs off once per period, halts after 8 and resumes on
enable; owner isolation; disable and resume; privacy of the log; the ops
scripts against a pg_cron stand-in; rollback mid-projection to LDE.6c
exactly and re-apply. `deploy-rehearsal.test.mjs`: deployment chain to
stage `lde6d`, a tick after deployment does nothing, the broken-state
check, rollback 6d → … → baseline. `lde-privacy-guard.test.mjs`: no
workflow, public file or browser code references automatic processing.

## 8. Not done

- Not applied, not scheduled, not enabled in production.
- No client or UI change (the Listening History UI is being simplified
  separately); the status RPC is not in the owner client's allowlist.
- No real data used; no real-device, battery or soak claim.
- No new dependency, key or cost.
