# LDE roadmap

Updated 18 December 2026. **Merged is not deployment.** "Prepared" means
repository code and tests exist; it does not authorize applying SQL.
"Deployed" means applied in production. "Enabled" describes configuration,
not proof of a successful provider response or end-to-end feature.

## Production state, 18 December 2026 (checked read-only)

This is the current status index. The earlier runbooks and phase ledger below
retain their dated history and prerequisites. This check queried operational
booleans and the similarity tick definition only; no listening records,
counts, owner IDs, credentials or logs are included here. It was not a new
schema, security, capacity or real-device acceptance audit.

| Area | State |
|---|---|
| Vault / Self | **In use.** Production serves an active packed Deep Listening build; Self, Insights and Timeline default to the Vault (`lm_flag_lde_self=lde`), with `off` as explicit rollback. |
| Last.fm / Spotify history | Last.fm import was previously recorded; Spotify Extended Streaming History also has a **committed import**, so the 12 December deferral is superseded. No claim about import completeness or measured duration coverage. |
| Companion history | **Enabled**, a paired device has uploaded. Ambient ingestion server change is recorded as applied on 15 December; software/install/notice and battery/7-day-soak validation remain separate. |
| Automatic processing | **Enabled** and scheduled in Supabase; the active packed build is evidence of a published generation, not a fresh latency or failure-rate measurement. |
| Deep Listening | **Enabled**, active packed build confirmed. Active qualifier is **q1**; optional q2 / partial-time estimate (PR #201) remains a separate draft proposal, not activated. |
| Private concert discovery | **Cutover implemented:** neutral public catalogue runs daily at 07:00 Amsterdam and manually, owner-session ranking drives new suggestions. Archived decisions remain. Full verified catalogue coverage and real UI checks still open. See [PRIVATE_CONCERT_DISCOVERY.md](PRIVATE_CONCERT_DISCOVERY.md). |
| Similarity S6 / S6.1 | Refresh scheduled and enabled; diagnostic table present; deployed tick matches S6.1b. This does **not** establish current provider availability or graph coverage. |
| Similarity S6.2 (PR #202) | **Merged, not applied.** Active packed build has no legacy daily artist seed rows, and deployed tick still uses that aggregate. No new seeds can be selected by that path. The guarded compatibility patch is ready for separate operator review, not automatic deployment. |
| Appearance | Classic Mirror remains the default; optional Ink & Strata (Today / Live / Mirror / Self / Story) shares the existing services. The [Master Spec](../LISTENING_MIRROR_2_MASTER_SPEC.md) is not an implementation checklist marked complete. |

**Open items / operator gates**

1. S6.2: review `supabase/ops/similarity-packed-seeds.sql` and
   `supabase/ops/similarity-packed-seeds-rollback.sql`; follow the S6.2
   section in [SIMILARITY_ENGINE.md](SIMILARITY_ENGINE.md). Separate owner
   approval, fresh encrypted backup and verified PG17 restore, capacity and
   query-cost rehearsal, and the expected function-body/lock guard are required
   before application. Verify normal eligible ticks afterwards; cron success
   alone is not evidence of provider responses.
2. Keep q2 separate; do not activate it or re-run initial import/activation
   procedures merely because code has merged.
3. Validate real-device Companion battery/soak, catalogue completeness,
   actual similarity provider/edge coverage and the redesigned UI.
   Current production capacity and extended acceptance have not been
   re-measured by this documentation change.
4. The migration ledger in [SCHEMA_BASELINE_AND_DRIFT.md](SCHEMA_BASELINE_AND_DRIFT.md)
   is dated 12 December; do not interpret it as a complete current ledger.
   No historical hashes were replaced.

### History and phase ledger

The historical deployment gates below describe their original releases; current
operational state is above. Do not replay old setup steps on a populated vault.

**Production, 8 December 2026:** production is at stage `lde5`. LDE.1a,
LDE.1b and LDE.4b were deployed first (21/21 checks at stage `lde4b`); then
both LDE.5 migrations were applied by the owner, and all 24 checks of
`lde-deploy-verify.sql` passed at stage `lde5`. The Mirror and the Ambient
Remote were tested manually after each deployment and work. LDE.6b was
deployed on 9 December 2026 (stage `lde6b`, 25/25 checks). On 10 December
2026, after Companion 1.7.1 (PR #103), the first production uploads were
verified by the owner, and the Listening History (LDE.6c) was reported working
on the owner's phone. LDE.6d, the Last.fm import, the reviewed matcher and
the similarity cache followed between 10 and 12 December 2026 (historical state at that date).

| Phase | Scope | Status | Production gate |
|---|---|---|---|
| LDE.0 | Architecture, review, decisions D1–D8 | **Accepted** with refinements (ARCHITECTURE §A) | — |
| **LDE.1a** | Live-schema baseline, drift record, `ambient_control` RLS and trigger `search_path` hardening, encrypted backup with a tested restore, capacity check, public-snapshot privacy guard and strategy, DB tests in CI | **Deployed** 8 Dec 2026 | Passed: encrypted backup verified; verification at every step; relay and Ambient Remote tested manually |
| **LDE.1b** | `lde` schema (Listening Vault): observations, builds, listens, evidence, reviews, decisions, coverage, projections, audit. Owner-only RPCs, RLS, capacity guard, export and delete. Matcher m0 and qualifier q1. Synthetic benchmark: about 192–196 MB at the expected volume. Pre-merge hardening: partition-aware capacity projection, resumable builds, no temporary objects in definer functions, server-side minimisation, start uncertainty recorded as unknown | **Deployed** 8 Dec 2026 (empty) | Passed: `lde` not exposed by the Data API; 21 verification checks |
| **LDE.2a** | Spotify Extended Streaming History parser (local-first), minimisation, dry-run report, chunked resumable import client and CLI | **Prepared** (PR 3, stacked on PR 2). Synthetic fixtures only; 200k-record parse about 11 s. Hardening: the server enforces the private-session and country choices and the field whitelist as well as the parser | Dry run on the real export on the owner's device: counts match the files; no network during the dry run |
| LDE.4a | Companion local-only capture into an on-device outbox | Implemented, off by default; [COMPANION_RECORDER.md](COMPANION_RECORDER.md). Awaiting the 7-day soak | 7-day soak; relay unchanged |
| LDE.3a | Spotify historical import into production, build without cross-source matching | **Committed import present** (18 Dec read-only check; supersedes 12 Dec deferral) | Idempotency (re-import gives 0 new rows); rollback rehearsal; < 400 MiB; backup after import |
| LDE.2b / 3b | Last.fm parser and import: streaming parser of the ghan.nl JSON export, exact text and MusicBrainz ids, now playing excluded, duplicates kept and flagged, capacity estimate, bounded resumable upload, local CLI; [LASTFM_IMPORT.md](LASTFM_IMPORT.md) | **Imported** to production (full Last.fm export, one committed batch) | Oracles at the snapshot dates: 144,235 total at 2026-11-30T19:10:07Z, per-artist counts, weekly `[from, to)` counts |
| LDE.3c | Cross-source reconciliation (matcher v1), calibration of T | **Deployed**: matcher `m1-reviewed` active (migration `lde3c_reviewed_matcher`); later Deep Listening adds Spotify reconciliation; global identity remapping is separate | Owner reviews available proposed matches and non-match examples; explicitly accepts limited sample when fewer than 50; for any new matcher change, backup, calibration, capacity and invariants still apply |
| LDE.4b | Companion upload: `history_write` pairing, idempotent batch ingestion with per-item acks, offline outbox, JobScheduler (6 h, battery not low, backoff), consent and status, durable delete | **Active** for the single owner: ingestion enabled, Companion uploading. Battery R1–R7 and the 7-day soak (G7) not yet validated | Gates G1–G6 (HISTORY_SYNC_ACTIVATION.md §1): real-device validation (no evidence yet), fresh backup, verified deployment, provider confirmation, approval, safe install; then the 7-day soak (G7) |
| LDE.4c | Ambient recognitions recorded as source `ambient_android` and counted like any other listening (owner decision, 15 Dec 2026); notice v3; Vault accepts app 4 with q1's natural-end code | **Server applied** 15 Dec 2026 (migration `20261215090000_lde4c_ambient_ingest.sql`, recorded in production as `lde4c_ambient_ingest`, after a fresh verified backup; post-deployment checks passed). Companion code ready ([COMPANION_RECORDER.md §10](COMPANION_RECORDER.md#10-ambient-recognitions-lde4c), PRODUCTION_DEPLOYMENT.md §15) | Install the Companion build (1.9.0); accept the updated notice |
| Vault read paths | Faster owner reads over the existing packed projections: rankings look names up only for rows that can reach the requested places; the weekly series takes its first/last week per week-year and allows 2,000-artist pages (same 20,000-week page cap). No stored copy, no counting or projection change; byte-identical responses, same projection hash | **Prepared, NOT applied** (migration `20261218090000_lde_vault_read_paths.sql`; PRODUCTION_DEPLOYMENT.md §16). Synthetic 341k-listen benchmark: weekly series 26.2 s → 4.5 s (3.6 s with larger pages), opening reads 755 → 297 ms | Owner approval, fresh verified backup, verify sections A/B before and C/B after (same digest) |
| **LDE.5** | Projections from the active build: daily, monthly, yearly and all-time statistics; artist, track and album rankings; measured listening time; habits; discovery; Wrapped mart; private concert affinity; coverage and provenance reporting. Local time zones, deterministic hashes, resumable bounded steps, per-run partitions. Tested on 305,600 synthetic observations; [PROJECTIONS.md](PROJECTIONS.md) | **Deployed** 8 Dec 2026 (both migrations); projections now refreshed automatically by LDE.6d | Passed: fresh backup, 24/24 checks at stage `lde5`, Mirror and Ambient Remote manual test. Use: after the first real import (LDE.3a), totals reconcile with the source files, and per-artist and weekly parity with the public snapshot (LDE.6) |
| **LDE.6** | Self and Insights integration (flagged, dual-run preparation): unified listening-data provider (snapshot and private vault), owner sign-in separate from Spotify and Companion credentials, adapters for the existing UI, local private parity report, quality notes (coverage, stale projections, unreconciled sources, missing duration, empty vault), snapshot fallback, in-memory per-owner cache cleared on sign-out; [SELF_INTEGRATION.md](SELF_INTEGRATION.md) | **In use**: flag `lm_flag_lde_self` defaults to `lde` (vault), `off` is the rollback | Enable `shadow` for the owner: Supabase email sign-in configured (signups off). Switch to `lde`: after LDE.3a/3b imports and LDE.3c reconciliation, the parity report shows matching totals, per-artist and yearly counts; public view per D1 |
| **LDE.6b** | Weekly artist series for stories (editorial moments), the Listening Timeline and Insights: per-run compact weekly table chosen by benchmark (4.34 MB, 15.2 B/listen at 305,600 observations), projection `p2`, owner-only paged RPC `lde_weekly_artist_series` in Sunday 12:00 UTC weeks (the legacy snapshot's), capacity cap per page, all-or-nothing client read, uncovered weeks never zero, weekly per-artist parity with top-40 snapshot truncation; [SELF_INTEGRATION.md](SELF_INTEGRATION.md) §11 | **Deployed** (reported by the owner 9 Dec 2026, stage `lde6b`, 25/25 checks); in use | Project again after the first build. Switching to `lde` still waits for LDE.3a/3b and LDE.3c |
| **LDE.6c** | Listening History in Self: read-only owner RPC `lde_listening_history` over raw observations (keyset pages, local days with whole-day totals labelled raw and provisional (unmeasured time never zero), date and source filters, latest sync time), each play labelled raw/*not yet reconciled* or canonical with its qualification; skipped and short plays kept distinct; artwork only when hosted on the site, otherwise monograms (no third-party requests); memory-only client; [SELF_INTEGRATION.md](SELF_INTEGRATION.md) §12 | **Deployed** (migration `lde6c_listening_history`); in use on the owner's phone | Owner approval, fresh backup, apply and verify at stage `lde6c` (PRODUCTION_DEPLOYMENT.md §12). Reported by the owner on 10 Dec 2026: Companion synchronisation, Listening History and installed-PWA sign-in work on the owner's phone |
| **LDE.6d** | Automatic server-side processing after uploads: `lde.auto_tick` (pg_cron, every 5 min) runs the existing build and projection engines in bounded units with a commit per unit; staged blue/green build and staged projection, then ONE swap transaction, so the last consistent dataset is served until its replacement is complete; batching (quiet 15 min, at most hourly, max wait 4 h), resumable, one tick at a time, backoff and halt, capacity guard; owner status RPC; ops schedule/stop/status scripts; full-versus-incremental benchmark at 305,600 observations; [AUTO_PROCESSING.md](AUTO_PROCESSING.md) | **Deployed, scheduled and enabled** (`lde-auto-process` every 5 min, `lde-auto-trim` daily; owner switch on) | Owner approval, fresh backup, apply and verify at stage `lde6d` (PRODUCTION_DEPLOYMENT.md §13); then, separately approved, key 1 (schedule) and key 2 (owner switch) |
| **LDE.7** | Listening Mirror Wrapped: full-screen story player per year in Self (flag-gated), top 5 artists, songs and albums, listening time, plays, discoveries, rhythm, biggest month; honest framing for incomplete years, unmeasured time, unreconciled sources and Companion-only data; owner-only, one projection, memory only, bundled artwork or generated auras; [WRAPPED.md](WRAPPED.md) | **In use** on the owner's phone with real data (client only; no migration) | Owner review on a real device with real data |
| Similarity S3–S5 | Owner-only similar-artist cache, private database-only refresh from Deezer and ListenBrainz (seed names only), hidden suggestions; [SIMILARITY_ENGINE.md](SIMILARITY_ENGINE.md) | **Deployed and enabled** (four migrations, job `lde-similarity-refresh` every 3 min); low coverage. S6.1b tick deployed; S6.2 merged but **not applied** | S6.2: separate owner approval, backup, rehearsal, capacity, verification and rollback (see current status) |
| LDE.8 | Multi-user decision gate | — | — |
| LDE.P | Public snapshot privacy (P0 done; P1–P5 in PUBLIC_SNAPSHOT_PRIVACY.md) | P0 done | Per stage |

## Still true

- No credential was created or changed by this work.
- No personal listening data passes through the repository, CI or any log.
- No Paperworld configuration changed.
- No paid dependency was added.

### S6.1a — provider reliability diagnostics (historical release note)

First establish the actual cause of failed provider requests with bounded, private transport diagnostics (see [SIMILARITY_ENGINE.md](SIMILARITY_ENGINE.md), S6.1a). Historical release note: diagnostics are present on 18 Dec; see current status above. Error-specific retry policy was a separate review.

### S6.1b — adaptive provider retry (historical release note)

Host-specific bounded exponential backoff honors longer Retry-After values and defers unavailable evidence. Existing provider pauses remain unchanged on deployment. See SIMILARITY_ENGINE.md. Historical release note: S6.1b tick definition verified on 18 Dec. Current provider response success remains unverified.
