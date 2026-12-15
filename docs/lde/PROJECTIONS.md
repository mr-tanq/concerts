# LDE.5 — Projections

Status, 8 December 2026: **prepared, not applied.** Migrations
`supabase/migrations/20261208120000_lde5_projections.sql` and its follow-up
`supabase/migrations/20261208130000_lde5_coverage_report_plan.sql`
(section 10), rollback `supabase/ops/lde5-rollback.sql`. It requires LDE.1b and LDE.4b, which are
deployed. Nothing calls these RPCs yet: Self, Insights, concert discovery
and the relay are unchanged. Readers are switched over in LDE.6
(flagged, dual-run) and LDE.7 (Wrapped).

The production vault is empty, so until the first real import (LDE.3a) a
projection has nothing to compute. Every figure on this page comes from
synthetic data.

## 1. What it computes

All from the **active canonical build** (`lde.listens` of
`owner_state.active_build_id`), never from raw observation counts.

| Store | Contents | Read by |
|---|---|---|
| `proj_day` | per local day and source: plays by qualification class, exclusions, duplicate suspects, measured time, measured/unmeasured listens, estimated starts, device-offset listens, plays per local hour | `lde_stats`, `lde_habits`, `lde_coverage_report` |
| `proj_entity` | all time (year 0) for every artist, track (recording) and album; per local year every artist and the top 200 tracks and albums (by plays and by measured time); counts per class, measured time, active days, first and last day, source mask | `lde_top`, `lde_discovery`, `lde_wrapped` |
| `proj_album` | album identity: artist plus normalised album title, with a display spelling | rankings |
| `proj_affinity` | private concert-affinity score per artist | `lde_affinity_projection` |
| `mart_wrapped` | one document per local year (totals, top 10 artists, tracks and albums, top month, busiest day, hours, new artists, longest streak, sources) | `lde_wrapped` |
| `proj_work` | working rows while a run is building; dropped by the run's cleanup step | — |

Month and day rankings, and year rankings past the top 200 tracks and
albums, are computed **live** from the active build through the time index:
one local month is a few thousand listens (under 100 ms at scale).

## 2. Rules

**Plays.** A play is a listen of the active build whose qualification is
`qualified` or `source_asserted` (qualifier q1), excluding confirmed
duplicates (flag 2) and private sessions excluded by the owner's setting
(flag 32). Every response reports the three classes separately:

| Class | Meaning | Counted as a play |
|---|---|---|
| `qualified` | measured by the engine (≥ 4 min, or ≥ 30 s and ended normally) | yes |
| `source_asserted` | the source decided it was a play (Last.fm scrobbles); no duration | yes |
| `indeterminate` | not enough evidence either way | **no**, always reported beside plays |
| `not_qualified` | measured and too short (skips) | no, reported |

Exclusions (`private_session`, `duplicate_confirmed`) and
`duplicate_suspect` (flag 1, still counted) are reported too. Totals satisfy
`listens = plays + indeterminate + not_qualified + excluded_private +
excluded_duplicate` exactly; the finalize step checks it and fails the run
if not.

**Durations.** Only `ms_played`. A listen without a measured duration is
counted under `listens_unmeasured`; nothing is ever estimated, averaged or
filled in. `share_measured` says how much of a period's listening is
measured. Last.fm adds plays, never time.

**Local time.** A Companion play uses the UTC offset the device recorded at
play time. Every other listen uses the run's IANA time zone, with its
daylight-saving rules. Days, ISO weeks, months, years and hours are local.
Spotify start times are `end − ms_played` (flag 16, `start_estimated`); a
paused play really started earlier, which can move it to the previous hour
or day.

**Private sessions.** The build already applies the owner's setting
(`lde_set_setting`): an excluded private session is flag 32 and never a
play. Changing the setting needs a rebuild; the rebuild retires the
projection with its build (tested).

**No cross-source accuracy claim.** Matcher m0 does not merge across
sources: one play recorded by Spotify and by Last.fm is two listens until
LDE.3c. Every response says `cross_source_reconciled: false`, and every
period with plays from more than one source carries
`possible_double_count: true`. `lde_coverage_report` lists those months.

**Source attribution.** Every day row is per source. Every entity has a
source mask (`sources`). Every read names the build, the matcher, qualifier
and projection versions (`m0`, `q1`, `p1`; `p2` from LDE.6b), the time zone, the projection
hash and whether a rebuild is pending.

## 3. Determinism, resumability, storage

- **Deterministic.** Every step hashes its rows by natural keys (normalised
  artist and track names, album keys, local dates; never generated ids) in
  the `C` collation. The run hash chains the step hashes. The same history
  gives the same hash whatever the import order or interruption (tested
  with a reverse import order, an interrupted run and a time-zone round
  trip).
- **Resumable and bounded.** `lde_projection_start` plans the run:
  `m:YYYY-MM-01` (one local month), `y:YYYY` (one local year), `a:1..3`
  (all time for artists, tracks, albums), `c` (drop the working rows,
  refresh planner statistics), `w:YYYY` (Wrapped), `f` (affinity,
  invariants, totals). From LDE.6b (projection version `p2`) the plan adds
  `k:YYYY` (the weekly artist series of one Sunday-12:00-UTC week-year) and
  `v` (its invariants) before `f`. Each `lde_projection_step` does one item. A call with
  the same active build, time zone and version continues an unfinished run;
  another zone or build discards it. No row is ever updated (no dead
  tuples).
- **Storage.** Per-run list partitions with RLS and an owner policy. A
  completed run replaces the owner's other runs (dropped, O(1)). Rebuilding
  or deleting a build drops its runs too (`_drop_build_partitions`).
  `lde_delete_all` removes everything.
- **Capacity.** Deep Listening retains the 300 MiB warning and sets the stop to 400 MiB. A run
  does not start if the database plus its projected size
  (100 bytes per listen at the peak, + 10 % + 1 MB) reaches the stop
  (`lde_capacity_projected_stop`). A running run halts at the critical
  threshold (`lde_capacity_critical`); it resumes when there is room.

## 4. RPCs

All `SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, executable by
`authenticated` only, scoped by `auth.uid()`. Errors carry codes only, never
listening data. Reads raise `lde_projection_not_ready` until a projection of
the active build is complete.

| RPC | Purpose |
|---|---|
| `lde_projection_start(p_timezone text)` | Start or resume a run of the active build. `{run_id, noop, resumed, steps_total, estimate}`. Errors: `lde_bad_timezone`, `lde_no_active_build`, `lde_capacity_projected_stop` |
| `lde_projection_step(p_run bigint)` | One step. `{done, steps_done, steps_total}`; at the end `{projection_hash, totals}`. A build change fails the run (`build_changed`) |
| `lde_projection_status()` | Runs, steps, size in MB, capacity |
| `lde_stats(p_grain, p_from, p_to)` | `all`, `year`, `month`, `week` (ISO, local) or `day`: plays by class, exclusions, measured time, `share_measured`, active days, sources, `possible_double_count` |
| `lde_top(p_kind, p_period, p_limit, p_order)` | `artist`, `track` or `album`; period `all`, `YYYY`, `YYYY-MM` or `YYYY-MM-DD`; order `plays` or `ms`; limit 1–500. Ties: plays (or measured time), the other measure, then the normalised name |
| `lde_habits(p_year)` | Plays per local hour and ISO weekday (heatmap), peak weekday, weekend share, active days, plays per active day, longest streak |
| `lde_discovery(p_year)` | New artists and tracks per year and month (first counted play in the imported history), and the first year of data |
| `lde_coverage_report()` | Per source: listens, plays by class, measured share, first and last day, months; months with more than one source |
| `lde_wrapped(p_year)` | The Wrapped document of a year (or the list of years) |
| `lde_affinity_projection(p_limit)` | Private: artists by affinity score (see section 5) |
| `lde_weekly_artist_series(p_cursor, p_limit)` | LDE.6b: weekly plays per artist (Sunday 12:00 UTC weeks), paged by all-time artist rank, at most 500 artists and 20,000 artist-weeks per page. Read by the owner client for Self. A `p1` run answers `available: false` (`weekly_not_projected`). See SELF_INTEGRATION.md section 11 |

Every read returns `meta`: build and run ids, versions, time zone,
projection hash, `needs_rebuild`, `cross_source_reconciled: false`, the
definitions of plays, durations and local time, and the caveats.

## 5. Concert affinity (private)

Per artist: counted plays per local year, weighted with a two-year
half-life measured from the latest year with plays (not from now, so the
score is deterministic), normalised so the top artist is 1. Also stored:
plays, plays in the latest year, years active, last day.

It stays in the database. No workflow, public script or site code may call
the projection RPCs, and its keys are on the privacy guard's sensitive
list (`scripts/lde-privacy-guard.test.mjs`). The concert discovery pipeline
is unchanged and does not read it; using it there needs its own decision
and must keep the output private.

## 6. Measurements (synthetic, 305,600 observations)

`scripts/lde/db/projections-scale.test.mjs` generates a realistic synthetic
history: Spotify 2015–2024 (170,000, with skips, partial plays, private
sessions, podcasts and 600 near-duplicates), Last.fm 2019–2026 (110,000,
overlapping Spotify) and Companion 2024–2026 (25,000, with device offsets).
It builds and projects through the real RPCs, each call under the 8 s
statement timeout of `authenticated`, and checks the results against a SQL
oracle that uses no projection function.

| Measure | Result |
|---|---|
| Listens in the build | 300,533 (236,215 plays; 35,812 indeterminate; 25,077 not qualified; 3,337 private excluded; 92 duplicates excluded) |
| Build | 145 calls, max 294 ms |
| Projection (Europe/Berlin) | 176 steps, 25 s wall, p95 739 ms, max 1.1 s |
| Reads | 14–270 ms (daily statistics the slowest; the coverage report about 40 ms, 0.75 s before the follow-up) |
| Planner cost | highest step about 31,000, highest read about 13,000; asserted below half of `jit_above_cost` (100,000) |
| Projection size | 9.3 MB, 32 bytes per listen when complete |
| Peak while running | about 26 MB, 90 bytes per listen (working rows, dropped by the cleanup step); the start estimate is 100 |
| Build size, database | 70.6 MB, 194 MB in all |
| Determinism | interrupted UTC run resumed; Berlin again gives the same hash |

At the expected real volume (about 300,000 listens) the projection adds
about 10 MB, with a peak of about 30 MB while a run builds (the previous
run is kept until the new one completes). The database stays well under the
300 MB warning.

## 7. Tests

| Test | What |
|---|---|
| `scripts/lde/db/projections.test.mjs` | Posture; bad arguments; a hand-written synthetic history against an independent JavaScript oracle (monthly stats, rankings all/year/month/day, habits, discovery, Wrapped, durations, classes, affinity); determinism with a reverse import order; interruption and a capacity halt; time zones, DST transitions and device offsets; owner isolation including RLS; projected capacity stop; private-session setting with rebuild; `lde_delete_all`; rollback to LDE.4b |
| `scripts/lde/db/projections-scale.test.mjs` | Section 6, including the coverage report per source against the SQL oracle, its fallback for runs without recorded observation counts, and the planner cost of every step and read |
| `scripts/lde/db/deploy-rehearsal.test.mjs` | Applies LDE.5 after 4b on the production baseline; verification at stage `lde5`; rollback chain 5 → 4b → 1b → 1a to the untouched baseline |
| `scripts/lde-privacy-guard.test.mjs` | No workflow, site code or public script calls the projection RPCs |

## 8. Apply and roll back (owner, after approval)

1. A fresh, verified encrypted backup (PRODUCTION_DEPLOYMENT.md §2).
2. `lde-deploy-verify.sql`: `ALL | true`, stage `lde4b`.
3. Paste and run `20261208120000_lde5_projections.sql`, then
   `20261208130000_lde5_coverage_report_plan.sql` (each one transaction).
4. `lde-deploy-verify.sql`: `ALL | true`, stage `lde5`, 24 checks
   (`lde5_coverage_report_bounded` is false until the follow-up is applied).
5. Advisors: new `authenticated_security_definer_function_executable` for
   the 10 projection RPCs, by design. Anything else: roll back.
6. Optionally record the history:
   `insert into supabase_migrations.schema_migrations (version, name) values ('20261208120000', 'lde5_projections'), ('20261208130000', 'lde5_coverage_report_plan') on conflict do nothing;`

Rollback: `supabase/ops/lde5-rollback.sql` (one transaction), then the
verification shows stage `lde4b`. It drops every projection, never vault
data. Projections can always be recomputed from the build.

## 9. Approval

Applying the migration needs the owner's explicit approval after a fresh
backup. Running a projection on real data needs a real import first
(LDE.3a, its own approval). Switching Self, Insights or Wrapped to these
RPCs is LDE.6 and LDE.7.

## 10. Follow-up: bounded plan for `lde_coverage_report`

After #97 merged, CI on PostgreSQL 16 timed out in `lde_coverage_report`
on the 305,600-observation history (the same call passed later in the same
run).

**Root cause.** The report ran correlated subqueries per source: gap months
against the materialised day rows, and a count of every raw observation of
the source. The planner estimated 200 groups for the GROUP BY over a CTE
(its default without statistics), multiplied the subplan costs and reached
a total cost of about 2.8 million: above `jit_above_cost` (100,000) and the
inline and optimise thresholds (500,000). The CI servers have JIT on, so
every call compiled 66 functions with LLVM optimisation: about 0.56 s of a
0.75 s call locally, over 8 s on a cold runner. The real work was about
0.18 s, mostly the observation scan, which also grew with the raw history
on every read. Production runs with `jit = off` (checked read-only), so it
would not have hit this exact failure, but the inflated cost and the
per-read scan were wrong everywhere. No other read or step reached the
JIT threshold.

**Fix** (`20261208130000_lde5_coverage_report_plan.sql`, function bodies
only):
- the report folds the run's day rows once per source and local month and
  loops over the few sources; gap months come from each source's month
  array. Every statement is small and planned with real statistics (highest
  cost about 400; 24–40 ms per call);
- the finalize step counts raw observations per source and content kind
  once and keeps them in the run's metrics. A run completed before the
  follow-up falls back to counting them (tested to give the same report);
- output is identical: compared byte for byte with the previous body on the
  same run, and every per-source field is checked against the SQL oracle.

Not changed: the 8 s timeout, the tests' limits, JIT on the test servers
(stricter than production), capacity thresholds, privacy posture, grants,
and the rollback (`lde5-rollback.sql` removes both files' functions).
`lde-deploy-verify.sql` gains `lde5_coverage_report_bounded`, which fails if
LDE.5 is applied without the follow-up.

## 11. LDE.6b: weekly artist series

Migration `20261209090000_lde6b_weekly_artist_series.sql` (not applied to
production) adds `lde.proj_week`: one row per run, artist and week-year with
compact arrays of week offsets, plays and source masks (4.34 MB, 15.2 bytes
per listen at 305,600 observations; the whole run 13.6 MB, 47.5 bytes per
listen, peak 90.4 within the 100-byte estimate). It is part of the run:
listed in `_proj_tables`, partitioned per run, dropped with it, chained into
the run hash, and verified by step `v` (weekly totals equal the counted
plays; per-artist sums equal the all-time artist rows). Step `v` also
freezes the declared coverage of the build's batches into the run
(`metrics.week_coverage`) and into its hash; only periods the owner declared
complete confirm silence in a week (SELF_INTEGRATION.md §11.5). Projection
version `p2`. Benchmarks, the RPC, the week basis and the client are in
SELF_INTEGRATION.md section 11; apply and rollback in PRODUCTION_DEPLOYMENT.md
section 10. `lde6b-rollback.sql` restores the LDE.5 functions byte for byte.
