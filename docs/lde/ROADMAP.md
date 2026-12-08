# LDE roadmap

Updated 8 December 2026. Gates are production checks the owner performs
before the next phase. "Prepared" means the change is in the repository and
tested, but **not applied to production**. Deployment of LDE.1a, 1b and 4b is prepared and rehearsed: see [PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md) (waiting for the owner's encrypted backup, exposure check and approval).

| Phase | Scope | Status | Production gate |
|---|---|---|---|
| LDE.0 | Architecture, review, decisions D1–D8 | **Accepted** with refinements (ARCHITECTURE §A) | — |
| **LDE.1a** | Live-schema baseline, drift record, `ambient_control` RLS and trigger `search_path` hardening, encrypted backup with a tested restore, capacity check, public-snapshot privacy guard and strategy, DB tests in CI | **Prepared** (PR 1) | Apply the 2 migrations; ambient remote and relay verified on phone and web; advisors clean; first encrypted backup taken and verified |
| **LDE.1b** | `lde` schema (Listening Vault): observations, builds, listens, evidence, reviews, decisions, coverage, projections, audit. Owner-only RPCs, RLS, capacity guard, export and delete. Matcher m0 and qualifier q1. Synthetic benchmark: about 192–196 MB at the expected volume. Pre-merge hardening: partition-aware capacity projection, resumable builds, no temporary objects in definer functions, server-side minimisation, start uncertainty recorded as unknown | **Prepared** (PR 2, stacked on PR 1) | Advisors show no new findings; `lde` not exposed by PostgREST; owner sign-in works; DB size unchanged ±1 MB (empty schema) |
| **LDE.2a** | Spotify Extended Streaming History parser (local-first), minimisation, dry-run report, chunked resumable import client and CLI | **Prepared** (PR 3, stacked on PR 2). Synthetic fixtures only; 200k-record parse about 11 s. Hardening: the server enforces the private-session and country choices and the field whitelist as well as the parser | Dry run on the real export on the owner's device: counts match the files; no network during the dry run |
| LDE.4a | Companion local-only capture into an on-device outbox | Implemented, off by default; [COMPANION_RECORDER.md](COMPANION_RECORDER.md). Awaiting the 7-day soak | 7-day soak; relay unchanged |
| LDE.3a | Spotify historical import into production, build without cross-source matching | **Not activated** | Idempotency (re-import gives 0 new rows); rollback rehearsal; ≤ 350 MB; backup after import |
| LDE.2b / 3b | Last.fm parser and import | **Blocked** until the real export arrives and has been inspected | Oracles at the snapshot dates: 144,235 total at 2026-11-30T19:10:07Z, per-artist counts, weekly `[from, to)` counts |
| LDE.3c | Cross-source reconciliation (matcher v1), calibration of T | Not started | Owner reviews 50 merges and 50 non-merges; invariants hold |
| LDE.4b | Companion upload: `history_write` pairing, idempotent batch ingestion with per-item acks, offline outbox, JobScheduler (6 h, battery not low, backoff), consent and status, durable delete | **Implemented, activation disabled**; migration prepared, not applied; [HISTORY_SYNC.md](HISTORY_SYNC.md) | Activation checklist (HISTORY_SYNC.md §9): real-device validation, encrypted backup, production Vault deployment, owner approval; then 7-day soak, no duplicates |
| LDE.5 | Projections: Self, Wrapped mart, private affinity | Not started | Parity with the snapshot |
| LDE.6 | Self and Insights migration (flagged, dual-run) | Not started | Parity accepted; public view per D1 |
| LDE.7 | Wrapped | Not started | Owner review |
| LDE.8 | Multi-user decision gate | — | — |
| LDE.P | Public snapshot privacy (P0 done; P1–P5 in PUBLIC_SNAPSHOT_PRIVACY.md) | P0 done | Per stage |

## Explicitly not done in the foundation milestone

- No production migration was applied.
- No credential was created or changed.
- No personal listening history was uploaded.
- No historical import and no continuous capture were activated.
- No Paperworld configuration changed.
- No paid dependency was added.
- No Last.fm parser was written.
