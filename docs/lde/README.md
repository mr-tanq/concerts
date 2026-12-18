# Listening Data Engine (LDE)

A private, provider-independent listening-history engine for Listening Mirror.
History lives only in the `lde` schema of the existing Supabase project,
behind owner-only functions. It **never** passes through this public
repository, its Pages site, or Actions logs. See the [dated current production status](ROADMAP.md)
before following any historical activation or deployment procedure.

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Accepted architecture, the owner's refinements, implementation deltas |
| [ROADMAP.md](ROADMAP.md) | Current verified status, historical phases and separate production gates |
| [SCHEMA_BASELINE_AND_DRIFT.md](SCHEMA_BASELINE_AND_DRIFT.md) | Live-schema baseline, drift findings, the LDE.1a migrations |
| [BACKUP_RESTORE.md](BACKUP_RESTORE.md) | Encrypted backup, verify, tested restore, prerequisites |
| [CAPACITY.md](CAPACITY.md) | Free-plan limits, thresholds, the capacity check |
| [PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md) | Production deployment of LDE.1a, LDE.1b, LDE.4b and LDE.5 (deployed 8 December 2026) and LDE.6b (reported deployed 9 December 2026, stage `lde6b`): checks, backup, apply and verify order, rollback, rehearsal; LDE.6 prerequisites; Companion history activation (section 11); LDE.6c listening history (section 12); LDE.6d automatic processing and historical two-key activation (section 13) |
| [SELF_INTEGRATION.md](SELF_INTEGRATION.md) | LDE.6 and LDE.6b: Self on the vault behind a flag; provider interface, owner sign-in, states and quality notes, dual-run parity report, privacy rules; the weekly artist series (benchmark, week basis, completeness, weekly parity); LDE.6c listening history in Self (raw versus canonical, §12) |
| [AUTO_PROCESSING.md](AUTO_PROCESSING.md) | LDE.6d: automatic server-side rebuild and projection after uploads (pg_cron, staged blue/green with an atomic swap, batching, backoff, two-key activation, status, rollback, benchmark of full versus incremental) |
| [WRAPPED.md](WRAPPED.md) | LDE.7: The Year in Record (Listening Mirror's Wrapped) in Self, redesigned December 2026 as a two-ink riso poster run, with an *All years* deck, a concert *Encore* and *time and place* (mixtape, seasons, most loyal, musical age, home and away, song previews), covering stories, honesty rules, privacy, projection consistency; synthetic screenshots in [wrapped-review/](wrapped-review/README.md) |
| [PROJECTIONS.md](PROJECTIONS.md) | LDE.5 projections: statistics, rankings, habits, discovery, Wrapped mart, private concert affinity; rules, RPC API, storage, measurements |
| [LISTENING_VAULT.md](LISTENING_VAULT.md) | LDE.1b schema, semantics, RPC API, verification, deployment |
| [STORAGE_BENCHMARK.md](STORAGE_BENCHMARK.md) | Synthetic storage and timing measurements of the as-built vault |
| [SPOTIFY_IMPORT.md](SPOTIFY_IMPORT.md) | LDE.2a: Spotify Extended Streaming History parser, import client and CLI |
| [LASTFM_IMPORT.md](LASTFM_IMPORT.md) | LDE.3b: Last.fm historical import: streaming parser, semantics, duplicates policy, capacity estimate, local CLI, historical Termux dry-run and import procedure |
| [COMPANION_RECORDER.md](COMPANION_RECORDER.md) | LDE.4a: on-phone listening recorder, provider policy review, 7-day soak plan |
| [HISTORY_SYNC.md](HISTORY_SYNC.md) | LDE.4b: Companion → Vault synchronisation (enabled; see current status), pairing, protocol, cloud policy review, activation checklist |
| [HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md) | Single-owner activation of Companion history sync: gates G1–G7 and their evidence status, the `historySync` candidate APK, install safety, Settings controls, activation, verification and emergency pause (historical runbook; ingestion now enabled) |
| [COMPANION_BATTERY.md](COMPANION_BATTERY.md) | Companion battery audit, optimisations, benchmarks and measurement protocol, LDE.4b batch-upload design |
| [DEEP_LISTENING.md](DEEP_LISTENING.md) | Packed canonical/projection build, private calibration, deployment and rollback; q1 active, future changes separately gated |
| [PRIVATE_CONCERT_DISCOVERY.md](PRIVATE_CONCERT_DISCOVERY.md) | Neutral catalogue and private owner-session ranking; coverage still incomplete |
| [SIMILARITY_ENGINE.md](SIMILARITY_ENGINE.md) | Private providers and cache; S6.2 packed seed fix merged, not applied |
| [PUBLIC_SNAPSHOT_PRIVACY.md](PUBLIC_SNAPSHOT_PRIVACY.md) | Strategy for the existing public listening files, and the CI guard |

## Running the tests

```sh
node --test scripts/*.test.mjs                 # whole suite, includes the privacy guard
node --test --test-concurrency=1 scripts/lde/**/*.test.mjs   # DB tests
```

The database tests start throwaway PostgreSQL clusters. They use a Unix socket
only, synthetic data only, and the clusters are deleted afterwards. They need
the PostgreSQL server binaries (`initdb`, `pg_ctl`, `psql`, `pg_dump`,
`pg_restore`; set `PG_BIN` or install `postgresql`). They must run as a
non-root user. They skip when binaries are missing, unless `LDE_REQUIRE_PG=1`
is set, as it is in CI by `.github/workflows/lde-tests.yml`.

That workflow runs on pull requests that change a file the LDE tests import or
read (the list is in the workflow), on pushes to `main` that touch LDE code,
and weekly. When a LDE test starts reading a new file outside those paths, add
the file to the workflow's `pull_request` paths.

## Layout

| Path | What |
|---|---|
| `supabase/baseline/` | Live-schema reconstruction and fingerprint (never applied) |
| `supabase/migrations/` | Prepared migrations, applied by the owner in filename order |
| `supabase/ops/` | Status queries **and mutating** operator-only deployment, activation, rollback and emergency controls; inspect each file, never apply the directory wholesale |
| `supabase/tests/` | Supabase shim for test clusters only |
| `scripts/lde/db/` | Test harness and database tests |
| `scripts/lde/backup/` | Encrypted backup, verify and restore tool |
| `scripts/lde/bench/` | Synthetic storage and timing benchmark |
| `js/lde/` | Local-first Spotify parser and resumable import client (browser and Node) |
| `scripts/lde/spotify-import.mjs` | Private local import interface (dry run by default) |
| `scripts/lde/import/` | Parser and end-to-end import tests, psql test transport |
| `supabase/migrations/20261206100000_lde1b_listening_vault.sql` | The Listening Vault (deployed) |
| `supabase/ops/lde1b-rollback.sql` | Complete vault removal (tested) |
| `supabase/migrations/20261208090000_lde4b_device_history_ingest.sql` | Companion device pairing and ingestion (deployed; ingestion enabled) |
| `supabase/ops/lde4b-rollback.sql` | Removes LDE.4b, back to the LDE.1b state (tested) |
| `supabase/migrations/20261208120000_lde5_projections.sql` | Projections (deployed) |
| `supabase/migrations/20261208130000_lde5_coverage_report_plan.sql` | LDE.5 follow-up: bounded coverage-report plan (deployed) |
| `js/lde/owner-auth.js`, `js/lde/owner-client.js` | LDE.6 owner sign-in and the only reviewed reader of the projection RPCs |
| `js/listening-data/` | LDE.6 provider interface, snapshot and vault providers, adapters, parity report, Settings panel |
| `supabase/ops/lde5-rollback.sql` | Removes LDE.5, back to the LDE.4b state (tested) |
| `supabase/migrations/20261209090000_lde6b_weekly_artist_series.sql` | LDE.6b weekly artist series: `lde.proj_week`, projection `p2`, `lde_weekly_artist_series` (reported deployed) |
| `supabase/ops/lde6b-rollback.sql` | Removes LDE.6b, back to the LDE.5 state (tested) |
| `supabase/migrations/20261210090000_lde6c_listening_history.sql` | LDE.6c listening history: read-only owner RPC `lde_listening_history` over raw observations (deployed) |
| `supabase/ops/lde6c-rollback.sql` | Removes LDE.6c, back to the LDE.6b state (tested) |
| `supabase/migrations/20261211090000_lde6d_auto_processing.sql` | LDE.6d automatic processing: staged rebuild and projection by `lde.auto_tick` (pg_cron), owner switch and status RPCs; deployed, with separately activated schedule and owner switch |
| `supabase/ops/lde6d-rollback.sql` | Removes LDE.6d (unschedules its jobs), back to the LDE.6c state; the served dataset is untouched (tested) |
| `supabase/ops/lde-auto-schedule.sql` | Activation key 1: the pg_cron jobs `lde-auto-process` (every 5 min) and `lde-auto-trim` (owner approval) |
| `supabase/ops/lde-auto-owner.sql` | Activation key 2: turns processing on or off for one owner from the SQL editor (owner approval) |
| `supabase/ops/lde-auto-unschedule.sql` | Emergency stop: removes the jobs; nothing is lost |
| `supabase/ops/lde-auto-status.sql` | Read-only status: schedule, recent runs, per-owner phase, failures and codes, capacity |
| `scripts/lde/bench/weekly-series-benchmark.mjs` | LDE.6b storage-versus-live benchmark at 305,600 synthetic observations |
| `supabase/ops/lde1a-rollback.sql` | Undoes LDE.1a, back to the recorded baseline (tested) |
| `supabase/ops/lde-deploy-verify.sql` | Read-only, stage-aware deployment verification (run before and after every step) |
| `js/lde/device-admin.js`, `js/listening-data/history-settings.js` | Owner-only Companion history controls in Settings: pairing code, paired phones, revoke, pause, enable behind the gates, delete |
| `supabase/ops/lde-history-sync-status.sql` | Read-only Companion history status, counts only |
| `supabase/ops/lde-history-sync-emergency-pause.sql`, `supabase/ops/lde-history-sync-revoke-all.sql` | Emergency pause (ingestion off for every owner) and revoke every phone, by SQL; no data deleted (tested) |
| `scripts/lde-privacy-guard.test.mjs` | CI guard against publishing private data |
