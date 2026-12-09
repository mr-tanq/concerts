# LDE roadmap

Updated 9 December 2026. Gates are production checks the owner performs
before the next phase. "Prepared" means the change is in the repository and
tested, but **not applied to production**. "Deployed" means it is applied to
production.

**Production, 8 December 2026:** production is at stage `lde5`. LDE.1a,
LDE.1b and LDE.4b were deployed first (21/21 checks at stage `lde4b`); then
both LDE.5 migrations (`20261208120000_lde5_projections` and
`20261208130000_lde5_coverage_report_plan`) were applied by the owner, and
all 24 checks of `lde-deploy-verify.sql` passed at stage `lde5`. The Mirror
and the Ambient Remote were tested manually after each deployment and work.
The vault is empty: ingestion and Companion upload activation stay off, and
nothing has been imported ([PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md)).
LDE.6 (Self integration behind a flag, dual-run preparation) is merged and
needs no migration; LDE.6b (the weekly artist series for stories, the
timeline and Insights) is **deployed** as reported by the owner on
9 December 2026 (stage `lde6b`, 25/25 checks true). The flag is off by default
([SELF_INTEGRATION.md](SELF_INTEGRATION.md)).

**Next, before LDE.7 Wrapped: Companion history sync activation** for the
single owner, prepared and **not activated**
([HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md)). The published
Companion still cannot activate; an activation candidate APK is built as a CI
artifact only; the owner pairs, pauses and enables from Settings. Production
ingestion stays off until gates G1 to G6 are met; G1 (real-device recorder
and battery validation) has no recorded evidence yet.

| Phase | Scope | Status | Production gate |
|---|---|---|---|
| LDE.0 | Architecture, review, decisions D1–D8 | **Accepted** with refinements (ARCHITECTURE §A) | — |
| **LDE.1a** | Live-schema baseline, drift record, `ambient_control` RLS and trigger `search_path` hardening, encrypted backup with a tested restore, capacity check, public-snapshot privacy guard and strategy, DB tests in CI | **Deployed** 8 Dec 2026 | Passed: encrypted backup verified; verification at every step; relay and Ambient Remote tested manually |
| **LDE.1b** | `lde` schema (Listening Vault): observations, builds, listens, evidence, reviews, decisions, coverage, projections, audit. Owner-only RPCs, RLS, capacity guard, export and delete. Matcher m0 and qualifier q1. Synthetic benchmark: about 192–196 MB at the expected volume. Pre-merge hardening: partition-aware capacity projection, resumable builds, no temporary objects in definer functions, server-side minimisation, start uncertainty recorded as unknown | **Deployed** 8 Dec 2026 (empty) | Passed: `lde` not exposed by the Data API; 21 verification checks |
| **LDE.2a** | Spotify Extended Streaming History parser (local-first), minimisation, dry-run report, chunked resumable import client and CLI | **Prepared** (PR 3, stacked on PR 2). Synthetic fixtures only; 200k-record parse about 11 s. Hardening: the server enforces the private-session and country choices and the field whitelist as well as the parser | Dry run on the real export on the owner's device: counts match the files; no network during the dry run |
| LDE.4a | Companion local-only capture into an on-device outbox | Implemented, off by default; [COMPANION_RECORDER.md](COMPANION_RECORDER.md). Awaiting the 7-day soak | 7-day soak; relay unchanged |
| LDE.3a | Spotify historical import into production, build without cross-source matching | **Not activated** | Idempotency (re-import gives 0 new rows); rollback rehearsal; ≤ 350 MB; backup after import |
| LDE.2b / 3b | Last.fm parser and import | **Blocked** until the real export arrives and has been inspected | Oracles at the snapshot dates: 144,235 total at 2026-11-30T19:10:07Z, per-artist counts, weekly `[from, to)` counts |
| LDE.3c | Cross-source reconciliation (matcher v1), calibration of T | Not started | Owner reviews 50 merges and 50 non-merges; invariants hold |
| LDE.4b | Companion upload: `history_write` pairing, idempotent batch ingestion with per-item acks, offline outbox, JobScheduler (6 h, battery not low, backoff), consent and status, durable delete | **Server deployed** 8 Dec 2026; ingestion off for every owner, no device paired. **Activation prepared** 9 Dec 2026: `historySync` candidate build (CI artifact only), Settings pairing/devices/pause/enable, status and emergency-pause SQL; [HISTORY_SYNC.md](HISTORY_SYNC.md), [HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md) | Gates G1–G6 (HISTORY_SYNC_ACTIVATION.md §1): real-device validation (no evidence yet), fresh backup, verified deployment, provider confirmation, approval, safe install; then the 7-day soak (G7) |
| **LDE.5** | Projections from the active build: daily, monthly, yearly and all-time statistics; artist, track and album rankings; measured listening time; habits; discovery; Wrapped mart; private concert affinity; coverage and provenance reporting. Local time zones, deterministic hashes, resumable bounded steps, per-run partitions. Tested on 305,600 synthetic observations; [PROJECTIONS.md](PROJECTIONS.md) | **Deployed** 8 Dec 2026 (both migrations; empty vault, no build) | Passed: fresh backup, 24/24 checks at stage `lde5`, Mirror and Ambient Remote manual test. Use: after the first real import (LDE.3a), totals reconcile with the source files, and per-artist and weekly parity with the public snapshot (LDE.6) |
| **LDE.6** | Self and Insights integration (flagged, dual-run preparation): unified listening-data provider (snapshot and private vault), owner sign-in separate from Spotify and Companion credentials, adapters for the existing UI, local private parity report, quality notes (coverage, stale projections, unreconciled sources, missing duration, empty vault), snapshot fallback, in-memory per-owner cache cleared on sign-out; [SELF_INTEGRATION.md](SELF_INTEGRATION.md) | **Prepared** (no migration; flag `lm_flag_lde_self` off by default). Hero, rankings and artist sheets can read the vault; stories, timeline and Insights stay on the snapshot until LDE.6b is applied and projected. Hardened: session epochs, one projection per dataset, truncated indexes never read as zero. **No parity is claimed** | Enable `shadow` for the owner: Supabase email sign-in configured (signups off). Switch to `lde`: after LDE.3a/3b imports and LDE.3c reconciliation, the parity report shows matching totals, per-artist and yearly counts; public view per D1 |
| **LDE.6b** | Weekly artist series for stories (editorial moments), the Listening Timeline and Insights: per-run compact weekly table chosen by benchmark (4.34 MB, 15.2 B/listen at 305,600 observations), projection `p2`, owner-only paged RPC `lde_weekly_artist_series` in Sunday 12:00 UTC weeks (the legacy snapshot's), capacity cap per page, all-or-nothing client read, uncovered weeks never zero, weekly per-artist parity with top-40 snapshot truncation; [SELF_INTEGRATION.md](SELF_INTEGRATION.md) §11 | **Prepared** (migration and rollback tested, **not applied**; flag off) | Owner approval, fresh backup, apply and verify at stage `lde6b` (PRODUCTION_DEPLOYMENT.md §10), then project again. Switching to `lde` still waits for LDE.3a/3b and LDE.3c |
| LDE.7 | Wrapped | Not started | Owner review |
| LDE.8 | Multi-user decision gate | — | — |
| LDE.P | Public snapshot privacy (P0 done; P1–P5 in PUBLIC_SNAPSHOT_PRIVACY.md) | P0 done | Per stage |

## Explicitly not done in the foundation milestone

- No production migration was applied beyond LDE.1a, LDE.1b, LDE.4b and
  LDE.5 (deployed by the owner on 8 December 2026) and LDE.6b (reported
  deployed on 9 December 2026). LDE.6 has no migration.
- No credential was created or changed.
- No personal listening history was uploaded.
- No historical import and no continuous capture were activated (the
  Companion history activation is prepared, not performed).
- No Paperworld configuration changed.
- No paid dependency was added.
- No Last.fm parser was written.
