# Listening Data Engine V1 — Architecture

Status: **accepted** (LDE.0 exit, 6 December 2026) with the refinements in §A.
This document is the accepted architecture proposal from LDE.0 (written 5
December 2026, `main` at 9ab2faf) plus the owner's refinements and the
implementation deltas recorded during LDE.1a/1b/2a. Where §A or §B and the
original text disagree, §A and §B win.

## A. Accepted refinements (owner, LDE.0 exit)

1. **Preserve original source observations and recording versions.**
   Observations are immutable once committed; recordings keep version text
   (remaster ≠ original). `work_key` groups versions without merging them.
2. **Conservative, reversible cross-provider reconciliation.** Matching only
   ever produces derived build rows; nothing in the observation layer is
   rewritten. Every build can be replaced by a rebuild from pinned versions.
3. **Never automatically suppress ambiguous same-source duplicates.** This
   replaces §7.3's "counted once by default": suspected same-source
   duplicates are *flagged* (`duplicate_suspect`) and surfaced as review
   items, but both plays remain counted until the owner decides.
4. **Inferred Spotify start timestamps are estimates.** `start_est` is always
   paired with its basis (`ts_basis = 'end'`) and flagged as estimated; it is
   never presented as a measured start. Its uncertainty is recorded as
   **unknown** (null) until calibrated: `ms_played` excludes pauses and
   seeks, so no fixed bound such as ±2 s is justified.
5. **Private listening data and derived affinity projections stay out of
   public GitHub files, logs and artifacts.** This tightens §3.2: the
   concert-affinity projection is also private (see
   PUBLIC_SNAPSHOT_PRIVACY.md); discovery keeps using the existing public
   snapshot until the owner decides how affinity reaches it.
6. **Reconcile historical counts against matching snapshot dates.** Oracle
   comparisons use the snapshot's own cut-off (`identity.json` at
   2026-11-30T19:10:07Z; each timeseries week's exact `[from, to)`), never
   "now".
7. **No new paid dependencies. No expansion of Paperworld permissions.**

## B. Implementation deltas

| Area | Proposal | As built |
|---|---|---|
| Same-source duplicates | counted once by default | flagged, counted, review item (A.3) |
| Matcher | v1 cross-source | **m0** in LDE.1b: one observation → one listen, no cross-source merge. Cross-source matching ships in LDE.3c after calibration on real overlap |
| Affinity projection for discovery | via `projection_read` secret | deferred; no history-derived data reaches GitHub (A.5) |
| Projections (LDE.5) | Self aggregates, Wrapped mart, affinity | per-run partitions keyed by build and IANA time zone; bounded resumable steps (one local month or year per call); year rows keep every artist and the top 200 tracks and albums, month and day rankings are live; the affinity projection is owner-only (`authenticated`), no `projection_read` secret and no workflow access ([PROJECTIONS.md](PROJECTIONS.md)) |
| Self migration (LDE.6) | Self reads LDE, dual-run, then switch | the browser signs in as the owner (Supabase's default Magic Link with PKCE, separate from Spotify and Companion credentials) and reads four LDE.5 RPCs and the LDE.6b weekly series through one reviewed module, `js/lde/owner-client.js`; in-memory cache only; behind flag `lm_flag_lde_self` (off by default); hero, rankings and artist sheets from LDE.5; stories, timeline and Insights from the LDE.6b weekly artist series (Sunday 12:00 UTC weeks, a per-run projection table, used only when complete) once applied and projected, otherwise the snapshot; concert features never use the vault ([SELF_INTEGRATION.md](SELF_INTEGRATION.md)) |
| Backups | `lde_export_page` only | plus an encrypted `pg_dump` backup tool with a tested restore (LDE.1a) |
| Evidence rows | one per observation per build | m0 stores only non-identity links (the identity link is `listens.id = observation id`); saves about 31 MB per build |
| Derived tables | plain tables, old build deleted | partitioned by build: freeing a build is a partition DROP (O(1), space returned at once) |
| Rebuild peak | two builds (blue/green) | `auto` switches to `replace` (one build) near the 300 MB warn threshold |
| Activation cost | full-build hash and counts | per-window hashes and counters, so activation stays in the hundreds of ms |
| Capacity gate | measure after imports | `supabase/ops/capacity-check.sql` (LDE.1a) + `lde_capacity_status()` with imports refusing at 400 MB (LDE.1b) |
| Build capacity projection | not specified | measured on leaf partitions (heap + indexes + TOAST); a build never starts if its projected peak reaches stop, and steps halt at critical (pre-merge hardening) |
| Interrupted builds | resumable steps | `lde_build_start` resumes the unfinished build when inputs are unchanged; abandons it only when they changed (pre-merge hardening) |
| Start-time uncertainty | ±2 s for Spotify online, 0 for Last.fm | **null (unknown) for every source** until LDE.3 calibrates it; estimated starts carry flag 16 only (pre-merge hardening) |
| Server-side minimisation | parser drops fields | the server also enforces a closed row-field list, private-session opt-in and country opt-in, and closed option and manifest shapes (pre-merge hardening) |
| Definer functions | `search_path = ''` | `search_path = pg_catalog, pg_temp` and no temporary objects, closing caller temp-table/type injection (pre-merge hardening) |

---

Phase LDE.0 · 5 December 2026 · Based on `main` at 9ab2faf (after PR #87)

Original note: LDE.0 was architecture and research only; storage was measured on a throwaway local PostgreSQL 16 server with synthetic data.


---

## 0. Summary

1. **The right shape.** Use three layers in a new private `lde` schema in the existing Supabase project:
   - **observations**: immutable source facts with their provenance;
   - **builds**: deterministic, versioned reconciliation into canonical *listens*;
   - **projections**: the aggregates that Self, Wrapped and concert affinity read.
   
   It reuses the relay's proven security pattern: an unexposed schema, RLS on every table, and only SECURITY DEFINER RPCs as the way in. `current_playback`, the relay RPCs and `CurrentListeningState` are not touched.
2. **The most important design rule.** Listening history must **never** pass through GitHub: not as files, Actions jobs, logs or artifacts. **This repository is public**, and so are its Actions logs. So the current pattern of "Actions do the backend" must not be reused for history. Parsing happens on the owner's device and reconciliation happens inside Postgres. GitHub only ever receives a minimal affinity projection (artist → score), and only where that is already public today.
3. **Storage fits the free tier, with care.** Measured on PostgreSQL 16:
   - about **200 MB** for the expected volume (144k Last.fm + ~180k Spotify + 15k Companion rows), with a single active build;
   - **372 MB** if two complete builds are kept side by side, which is too close to the Free plan's 500 MB read-only limit.
   
   The design therefore keeps one active build, rebuilds instead of storing previous builds, and interns text strings.
4. **Changes to the roadmap.**
   - Fold accuracy validation into the import phase instead of leaving it for later.
   - Split the import engine so the Last.fm parser waits for the real export.
   - Start Companion *local capture* early.
   - Add the missing hardening and baseline work: schema drift, an RLS gap, no backups on Free.
   - Add the projection that concert discovery needs.
   - Turn LDE.8 (multi-user) into a decision gate, not a build phase.
5. **Existing problems found while inspecting.** None is caused by LDE, but each affects it:
   - **Public repository and Pages site.** `data/identity.json` (recent plays with timestamps, per-artist track counts) and `data/listening-timeseries.json` (weekly per-artist counts since 2005) are public, and remain in git history.
   - **`private.ambient_control` has RLS disabled.** The Supabase advisor reports it as critical. Because anon has no USAGE on `private`, it isn't actually reachable today, but it is the only table without the defence-in-depth that every other table has.
   - **Schema drift.** `ambient_control`, its five RPCs, and the legacy `public.concerts` / `artists` / `concert_artists` / `discovery_exclusions` tables are live but have **no SQL in the repo**, and `supabase_migrations.schema_migrations` is empty.
   - **No backups.** The Free plan has no dashboard backups (Pro keeps 7 daily backups), so LDE must provide its own export and backup.
   - **Paperworld scope.** `allowedPaths` excludes `supabase/`, `android-companion/`, `.github/` and `data/`. Most LDE PRs therefore fall outside the current Paperworld scope. That is the owner's decision; I did not change it.

---

## 1. What exists today (checked)

| Area | Current state | Relevance to LDE |
|---|---|---|
| Hosting | Static PWA on GitHub Pages; the repo is the database; Actions do the backend work; **the repo is public** | No private data may ever go into repo files or Actions |
| Supabase `concerts` | Postgres 17, eu-west-1, **12 MB used**, 1 auth user, 4 transport devices (1 write and 1 read active, 2 revoked) | Has plenty of room; reused |
| Relay | `private.transport_devices`, `private.current_playback` (primary key = owner, so latest state only), `publish_playback` / `read_playback`. Definer functions with `search_path=''`, bcrypt secrets, atomic monotonic upsert | The pattern to copy. **Not touched.** |
| Ambient remote | `private.ambient_control` (**RLS off**) plus 5 RPCs, none of them in the repo | Fix before LDE (gate G1) |
| Legacy tables | `public.artists`, `concerts`, `concert_artists`, `discovery_exclusions`: 0 rows, RLS on. Two trigger functions with a mutable search_path | Leave alone; document; possibly remove later |
| Client authentication | Nobody uses Supabase Auth sessions. The web app holds a **read secret** in localStorage; the phone holds a **write secret** in the Keystore | A long-lived browser secret is not good enough to read a full listening history (see §4.2) |
| `CurrentListeningState` | `source, artist, primaryArtist, track, album, artwork, isPlaying, durationMs, positionMs, externalId, externalUrl, confidence, capturedAt, controlsSupported`. Source values: `spotify` (web), `spotify_android`, `youtube_android`, `youtube_music_android`, `android_media`, `ambient_audd` | The recorder *reads* this stream; the contract does not change |
| Companion transport | Debounced, heartbeat, sequence persisted in `noBackupFilesDir`, retry with backoff. **No offline outbox** (it is "latest state" only) | The recorder needs its own durable outbox |
| Self / Insights / timeline / discovery | Read the static `data/identity.json` and `data/listening-timeseries.json`. Since PR #87, discovery runs from the validated snapshot | They switch over through projections behind a flag |
| Tests | `node --test scripts/*.test.mjs` (432 passing on the earlier main); Kotlin JVM verifier for the Companion logic | Extend; don't replace |

---

## 2. Data source facts and constraints

### 2.1 Spotify Extended Streaming History (GDPR export, requested)

Facts from Spotify's "Understanding your data" pages, cross-checked with community samples. **Confirm every field against the "Read Me First" file in the actual download.**

| Field (expected) | Meaning | LDE handling |
|---|---|---|
| `ts` | UTC time the stream **ended** | `ts_basis='end'`; `start_est = ts − ms_played` |
| `ms_played` | Milliseconds actually played | Kept as a fact |
| `master_metadata_track_name / _album_artist_name / _album_album_name`, `spotify_track_uri` | Metadata. Community reports say it is sometimes `null` | A null-metadata row is kept as an observation, marked `unknown`, and not counted as music |
| `episode_*`, audiobook fields | Non-music items | `content='podcast'/'audiobook'`, kept out of music listens |
| `reason_start`, `reason_end`, `skipped`, `shuffle` | Why the stream started and ended, and behaviour flags | Coded as smallints; used for qualification |
| `offline`, `offline_timestamp` | Offline play; the main `ts` may be the sync time | **The meaning of `offline_timestamp` is unverified.** Until it is checked on real data, offline rows get an unknown (null) `start_uncert_s`, are flagged `offline`, and are never auto-matched |
| `incognito_mode` | Private session | Stored. **Not counted by default** (owner decision D3) |
| `platform`, `conn_country`, `ip_addr` (or `ip_addr_decrypted`), `username`/`user_agent` in older versions | Device and location | **IP, user agent and username are dropped by the parser and never uploaded.** Platform becomes a coarse class. Country is kept only if the owner opts in (D5) |

**Constraint.** This export is the owner's own personal data, received under GDPR, not "Spotify Content" obtained through the Spotify Platform. It is suitable for private personal use.

### 2.2 Spotify Web API (Mirror's existing integration)

The Developer Policy (version effective 15 May 2025, as summarised in search results; read the full text before multi-user work) says:
- apps must delete a user's data when they disconnect;
- apps must not analyse Spotify Content to create "usage statistics … or building user profiles";
- apps must not store or aggregate beyond what is strictly necessary;
- Spotify Content must not be used to train ML models.

**Decision: LDE never records Web API currently-playing responses.** Mirror's Spotify integration stays display-only. Phone playback reaches LDE through the Companion (reading Android MediaSession, which is not the Spotify Platform) and through the GDPR export. This is a conservative reading, not legal advice.

### 2.3 Last.fm

- **Export format: unknown until it arrives.** No parser is written against a guessed format. Parser work (LDE.2b) is blocked until the file has been received and inspected.
- **Known meaning from the API:** the timestamp submitted with `track.scrobble` is the time the track *started* playing. Whether the export uses the same meaning must be confirmed.
- **Scrobbling rule:** a play counts when the track is longer than 30 seconds and was played for half its length or 4 minutes, whichever comes first. This explains why Last.fm rows have no `ms_played`.
- **API terms:** Last.fm data obtained through the API is licensed for non-commercial use (commercial use needs an agreement with partners@last.fm). The existing `identity.json` and timeseries were built from API data and republished in a public repo. That is fine for a personal project, but the files should be **used only as validation oracles in LDE, never imported as events**.
- **Pro:** reads still need Pro. Scrobbling stays free, so the owner's ongoing scrobbles keep accumulating on Last.fm and can be recovered by a *future* export. That is the backstop for coverage gaps.

### 2.4 Validation oracles already in the repo (no new access needed)

| Oracle | Value | What it checks |
|---|---|---|
| `identity.profile.totalScrobbles` at 2026-11-30T19:10Z | 144,235 | Last.fm export row count up to that moment (± scrobbles deleted by the user) |
| `identity.artistCounts.overall` | 9,023 artists, summing to 143,830 | Per-artist counts from the export (after the same name normalisation) |
| `listening-timeseries` | 1,137 weekly charts with exact `from`/`to` boundaries (`meta.doneWeeks`), top 40 per week | Per artist-week counts must match **exactly** for the artists listed |
| `identity.recentTracks` (12) and `topTracks` (12) | Exact timestamps and play counts | Spot checks of timestamp meaning and title normalisation |

These files are public already, so using them in CI fixtures exposes nothing new. They must still only be *compared* on the owner's device or inside the database, never combined with export rows in CI.

---

## 3. Target architecture

```
 SOURCES                          INGEST (owner-controlled)                 SUPABASE  schema lde (unexposed, RLS)
 ───────                          ────────────────────────                  ──────────────────────────────────────
 Spotify export  ─┐               Private importer page (PWA, File API)     import_batches / import_chunks
 Last.fm export  ─┼─ owner's ──►  parse → minimise → preview → dry-run  ──► observations  (immutable facts + provenance)
 (files stay on   │  device       chunked, idempotent, resumable RPCs       source_tracks → recordings ← artists (+aliases)
  the owner's     │                                                          │
  device)         │                                                          ▼  lde_build_* (per-month windows, versioned)
 Companion ───────┴─ on-device recorder → SQLite outbox → device-scoped ──► builds → listens + listen_evidence + review_items
 (MediaSession       RPC (history_write secret, separate from relay)        decisions (owner overrides survive rebuilds)
  stream, unchanged)                                                         │
                                                                             ▼  projections
 Relay (unchanged): publish_playback → private.current_playback ◄─ read_playback (Mirror)
                                                                             agg_daily_artist, … → Self / Wrapped (owner session)
                                                                             concert-affinity (artist→score) → discovery
                                                                               via projection_read secret, never history
```

### 3.1 Layer rules

| Layer | Mutability | Rebuildable from | Rollback |
|---|---|---|---|
| Observations | Append-only once committed. Only `quarantined` can change | Original files (imports); not rebuildable for Companion rows | Imports: delete by `batch_id`. Companion: quarantine only, never delete |
| Identity (`source_tracks → recordings → artists`) | Derived, plus owner `decisions` | Observations + decisions + rule version | Rerun resolution |
| Builds (listens, evidence, review items) | Replaced as a whole; one *active* build | Observations + identity + decisions + matcher and qualifier versions | Rebuild from a pinned version (deterministic). A previous build is **not** stored (storage, §8) |
| Projections | Replaced per build | Active build | Comes with the build |

### 3.2 Where computation happens, and why

| Step | Where | Reason |
|---|---|---|
| File parsing and data minimisation | **Owner's browser** (private importer view of the PWA), shared pure-JS parser modules | The files never leave the owner's device except as minimised rows. Works on a phone. No servers, no CI |
| Validation and idempotent insert | Postgres RPCs | Integrity enforced where the data lives |
| Reconciliation and qualification | **Postgres, in per-month windows** (`lde_build_step`), each call well within an explicitly raised function timeout (default PostgREST timeouts: anon 3 s, authenticated 8 s; per function up to 60 s) | One implementation, data stays server-side, can resume per window, can be started from a phone |
| Projections | Postgres at the end of a build | Small tables, read with an owner session |
| Concert discovery | GitHub Actions (unchanged) calls `lde_affinity_projection` with a **projection_read** secret | Least privilege: artist → score only, no timestamps. The output (`recommendations.json`) is already public |

**Rejected:** running imports or builds in GitHub Actions (public logs, artifacts, secrets in a public repo); Supabase Edge Functions for builds (Free CPU limits, and a second runtime); a client-side matcher (needs the whole history downloaded to a phone).

---

## 4. Security, privacy and ownership

### 4.1 Rules
1. `lde` is never added to PostgREST's exposed schemas. `revoke all on schema lde from public, anon, authenticated`.
2. RLS is on for every `lde` table. Owner policies `(select auth.uid()) = owner_id` are written but have no grants. They exist so that a future direct-read path is safe by default.
3. All access goes through SECURITY DEFINER functions with `set search_path = ''`, explicit `revoke … from public`, and grants to *exactly* one role:
   - owner functions → `authenticated` only, and they read `auth.uid()`;
   - device functions → `anon`, with a device secret, like the relay.
4. Every function scopes every statement by the resolved `owner_id`. No function accepts an `owner_id` argument.
5. Errors and audit rows contain **codes and counts only**. Never artist or title text, never timestamps of individual plays.
6. GitHub never contains history. A CI guard (§10) fails if `data/` gains per-play fields or if a workflow references any history-scoped RPC.

### 4.2 Authentication model
| Actor | Credential | Capability |
|---|---|---|
| Owner in a browser (import, Self, Wrapped, export, delete) | **Supabase Auth session** (email OTP or magic link; the auth user already exists). Short-lived JWT, revocable | All `lde_*` owner RPCs |
| Companion recorder | New `lde.ingest_devices` secret, capability `history_write`, issued via a one-time **pairing code** (10 minutes, single use) created from an owner session; stored in the Android Keystore like the relay secret | `lde_companion_submit` only |
| Discovery workflow | `projection_read` secret (GitHub Actions secret) | `lde_affinity_projection` only |
| Relay (unchanged) | Existing transport write/read secrets | current_playback only. **Cannot touch history.** |

Why not reuse the relay's read secret? It is a non-expiring bearer secret kept in the browser's localStorage. That is acceptable for a "now playing" line, but not as a key to 18 years of behavioural data.

Device lookup: the existing RPCs run `crypt()` against *every* active device row. LDE functions take `device_id` and verify one hash, which stays constant-cost as devices are added.

### 4.3 Export, deletion, retention
- `lde_export_page(cursor)` returns observations, decisions and the active build's listens as JSON lines, paged (it fits the timeouts). The owner keeps that file, which is also **the backup**, because Free has no backups. Recommended cadence: after every import and monthly.
- `lde_delete_source(source_kind)`: removes that source's observations and rebuilds.
- `lde_delete_all(confirm_phrase)`: removes every `lde` row and device for the owner. Deleting the auth user cascades.
- Raw export files are **never uploaded**. The owner keeps them offline, so reproducible imports can be replayed.
- No retention limit for the owner's own history (that is the product), but there are minimisation rules: no IP, user agent, username or precise location, ever.

---

## 5. Proposed schema

The DDL ships in LDE.1b as `supabase/migrations/*_lde1b_listening_vault.sql`. Key decisions:

| Table | Purpose | Key constraints |
|---|---|---|
| `owner_state` | Active build pointer; owner-declared settings (time-zone timeline, counting options) | PK owner |
| `import_batches` | One per import (a set of files) or per Companion stream | `unique(owner, source_kind, manifest_sha256)`, so re-importing the same files returns the existing batch |
| `import_chunks` | Resumability: which chunks have arrived | PK (batch, chunk_no), with a chunk hash |
| `artists`, `recordings` | Canonical identity per owner. `recordings.norm_key` is strict (keeps version text); `work_key` is loose (drops version text) | `unique(owner, norm_key)` / `unique(owner, artist, norm_key)` |
| `source_tracks` | The exact strings and provider IDs as each source wrote them (interned) → `recording_id` | `unique(owner, source_kind, key_hash)` |
| `observations` | One row per source record: raw timestamp **and its meaning** (`ts_basis`), derived start, uncertainty, ms_played, reasons, skip, offline, private, coarse platform, Companion device and client play ID | `unique(owner, source_kind, record_key)`, where `record_key = sha256(canonical record ‖ occurrence ordinal)`. This keeps legitimately identical rows apart and makes re-sends a no-op |
| `builds` | Version, input fingerprint, progress through windows, metrics | One active per owner |
| `listens` | Canonical listening events | `qualification ∈ {qualified, not_qualified, indeterminate, source_asserted}`; `source_mask`; `flags` |
| `listen_evidence` | Observation → listen with role, rule and Δt | **PK on the observation**: an observation supports at most one listen |
| `review_items` | Ambiguous matches, conflicts, unresolved artists | Never merged automatically |
| `decisions` | Owner overrides (alias, merge, split, force or forbid a match, exclude, count private sessions) | Applied in every build; can be revoked |
| `coverage` | Per source and period: complete / partial / none / unknown, with basis | Every analytic output cites it |
| `agg_daily_artist` (+ later `agg_daily_recording`, `agg_hourly_local`) | Projections | Per build |
| `ingest_devices`, `pairing_codes` | Companion authorisation and the discovery projection credential | Separate from `transport_devices` |
| `audit` | Actions and counts | No payloads |

Things deliberately left out of V1:
- a shared catalogue across users (it would leak who listens to what between owners);
- MusicBrainz or Spotify lookups to fill in durations ("don't invent");
- partitioning;
- queues (pgmq);
- triggers that keep aggregates up to date;
- vector or ML matching;
- storing raw files in Supabase Storage.

---

## 6. Ingestion lifecycle

```
 file(s) on owner device
   │ 1 ACQUIRE   owner selects files; sha256 per file computed locally
   │ 2 PARSE     versioned parser → canonical rows; drop IP/UA/username; content classification
   │ 3 PREVIEW   counts per year/content/flags, date range, nulls → shown to owner (nothing uploaded)
   │ 4 DRY-RUN   optional: compare against oracles locally (Last.fm) → report only
   ▼
 lde_import_begin(manifest)          → batch (idempotent on manifest hash) status=staging
 lde_import_put_chunk(batch,n,rows)  → ≤ 1,000 rows/chunk; insert … on conflict(record_key) do nothing;
                                       chunk recorded; replay of chunk n = no-op            (resumable)
 lde_import_status(batch)            → missing chunk numbers (client resumes)
 lde_import_commit(batch)            → server checks rows_received = rows_expected, ranges sane,
                                       no future timestamps → status=committed, coverage updated
 lde_build_start()                   → new build row, windows = months touched (or full)
 lde_build_step(build) × N           → one month window per call (overlap ±T at edges), resumable
 lde_build_activate(build)           → verify metrics invariants (§7.6); swap active pointer; delete old build rows
 lde_import_rollback(batch)          → status=rolled_back; delete batch observations; rebuild affected windows
```

- **Incremental imports** (a later Spotify export, which overlaps the earlier one): records already present hit `on conflict do nothing` and are counted as `rows_existing`. Only new records are inserted. This relies on canonical serialisation being stable across export versions; the parser version is pinned, and a change in the Spotify export format means a new parser version plus an explicit owner-approved re-key.
- **Companion stream:** one long-lived batch per device (`status='streaming'`). Idempotency comes from `(device_id, client_play_id)`.
- **Failure handling:** any failed step leaves the previous active build serving. A build that fails its invariants is never activated.

---

## 7. Reconciliation: deduplication and qualification

### 7.1 Timestamps
| Source | `ts_basis` | `start_est` | Uncertainty (stored as unknown until calibrated in LDE.3) |
|---|---|---|---|
| Last.fm export | assumed `start` (**verify**) | ts | Unknown; client clock skew is common → matching tolerance T |
| Spotify online | `end` | ts − ms_played | Unknown. `ms_played` excludes pauses, seeks and buffering, so the true start is earlier by an unmeasured amount. *(The original ±2 s had no evidence behind it; see §B.)* |
| Spotify offline | `end` (sync time?) | **unverified**; `offline_timestamp` if its meaning is confirmed, otherwise null | Large; excluded from automatic matching |
| Companion | `start` (observed) | Device wall clock corrected by the measured skew (`server_received − device_sent` per batch) | ±1 s; flag if skew > 60 s |

Everything is stored in UTC. Local time comes **only** from the owner-declared time-zone timeline (D6). Where none is declared, hour-of-day analytics are shown as unavailable, not guessed. `conn_country` may *suggest* a timeline entry; it never sets one.

### 7.2 Identity resolution (source_track → recording), in order
1. Owner `decisions` (alias, merge, split).
2. Provider ID match (Spotify URI; the Companion's `externalId` when it is a Spotify ID).
3. MBID match (if the Last.fm export contains MBIDs).
4. Strict normalised (artist via alias table, title) equality. Normalisation: NFKD, strip accents, collapse whitespace, case-fold, and the same quote and dash handling the code already uses.

Never automatic: fuzzy or trigram merges, or merging different `norm_key`s. A remaster and an original are **different recordings** with the same `work_key`. The existing hard-coded `gonzales → chilly gonzales` rule becomes an `artist_alias` decision.

### 7.3 Cross-source matching (matcher v1)
Two observations can be **the same play** only if all of these hold:
- they come from **different** sources;
- they have the same `work_key`, after artist aliasing;
- `|Δstart| ≤ T`, where `T = min(T_max, 0.5 × duration_known_or_150s)` and `T_max = 120 s` until calibrated;
- neither has already been matched to another observation of that other source.

The assignment is solved greedily by ascending `|Δ|`, with ties broken by observation ID (deterministic). If an observation has two candidates within T whose |Δ| values differ by less than 10 s, it is **not matched** and a `review_item` is created. Pair order: Spotify↔Companion, Spotify↔Last.fm, Companion↔Last.fm, then transitive closure (a listen can have up to one observation per source).

**Why this keeps legitimate repeats.** Two plays from the *same* source are never merged. A track on repeat produces N Spotify observations and N scrobbles, and one-to-one assignment pairs them off one by one. The tolerance shrinks for short tracks, so consecutive repeats cannot fall inside one window.

**Same-source near duplicates** (for example, two Last.fm scrobbles of the same track 3 seconds apart, a known scrobbler bug): if the same recording appears with `|Δ| < min(30 s, duration/2)`, the rows are flagged `duplicate_suspect`. They are counted once by default, both rows are kept, and a `decision` can reverse this. The count is reported in the build metrics, so the result is never silently lower than Last.fm's own total.

**Listen attributes** come from evidence in a fixed priority:
- start time: Companion > Spotify (online) > Last.fm;
- `ms_played`: Spotify > Companion;
- duration: only if some source *stated* it.

### 7.4 Qualification rules (`q1`). Facts only, nothing invented.
Let M = ms_played and D = a stated duration.

| Evidence | Result |
|---|---|
| M and D known | `qualified` if D ≥ 30 s and M ≥ min(D/2, 240 s); otherwise `not_qualified` |
| M known, D unknown | `qualified` if M ≥ 240 s, **or** `reason_end` = natural track end (`trackdone`) and M ≥ 30 s; `not_qualified` if M < 30 s; otherwise **`indeterminate`** |
| Last.fm scrobble only | `source_asserted` (the scrobbler applied its own rule, which can't be re-checked) |
| Spotify says not_qualified but a matched scrobble exists | Measured facts win (`not_qualified`), `flags.conflict` is set, and the conflict is counted |
| Spotify private session | Stored; excluded from counted plays unless decision D3 says otherwise |
| Ambient recognition, podcast, unresolved YouTube video | Never a music listen in V1 (D4) |

The analytics definition of **"plays" = `qualified` + `source_asserted`**. `indeterminate` is always reported next to it, never quietly included. Each projection records `qualifier_version`.

### 7.5 Coverage
`coverage` holds, per source and month: `complete` (declared range of an export), `partial` (Companion: device offline or uninstalled), `none`, or `unknown`. Wrapped and Self show the sources behind every number and name the periods with partial coverage. Gaps are **never** filled in by interpolation.

### 7.6 Build invariants (checked before `activate`)
1. Every non-quarantined music observation appears exactly once in `listen_evidence`.
2. `count(listens) = count(music observations) − count(corroborating) − count(duplicate_suspect counted once)`.
3. No listen has two observations from the same source, except a `duplicate_suspect` pair.
4. Determinism: the same input fingerprint gives the same `hash(listens ordered)`.
5. Each source's totals per year match its committed batches.
6. The oracle checks in §9 are within tolerance (enforced from LDE.3 onwards).

---

## 8. Storage and free-tier fit (measured)

Measured on PostgreSQL 16 with synthetic rows of realistic string lengths (artist ≈ 12 characters, as measured on the 9,023 real names; titles ≈ 20). Volumes assumed: 144,235 Last.fm rows, 180,000 Spotify rows, 15,000 Companion rows, 110k source tracks, 60k recordings, 240k listens, 53k daily aggregate rows.

| Table | Rows | Draft design | After trimming (16-byte record keys, smallint fields, no build_id/owner columns on derived rows) |
|---|---|---|---|
| observations | 339k | 120 MB (371 B/row) | 94 MB |
| source_tracks | 110k | 32 MB | 30 MB |
| recordings + artists | 69k | 17 MB | 16 MB |
| listens | 240k | 45 MB | 30 MB |
| listen_evidence | 339k | 35 MB | 24 MB |
| agg_daily_artist | 53k | 8 MB | 8 MB |
| **Total, 1 build** | | **238 MB** | **≈ 200 MB** |
| Total keeping **2 builds** | | **372 MB** | ≈ 255 MB |

Conclusions:
- **It fits the Free plan (500 MB database, read-only beyond that)** for one owner, at roughly 40% of quota, plus ~8–10 MB a year from the Companion.
- A *high* scenario (300k Spotify rows) adds about 60 MB.
- **Keep only one build.** Rebuilds are deterministic, so rollback is a rebuild from the pinned versions, not a stored copy. During a rebuild the new and old listens briefly co-exist, a transient extra of about 55 MB. This was measured; peak stays under ~300 MB.
- Gate: measure `pg_database_size` after each import. Stop at **400 MB** and re-plan.
- **Multi-user on Free is not realistic** beyond about one more heavy user. Multi-user means Supabase Pro ($25/month, 8 GB, daily backups). That is a cost decision for LDE.8, not now.
- **Inactivity pausing** (Free, 7 days with no database activity) is unlikely while the relay is used every day. It is still a risk for Companion uploads (the outbox absorbs it) and for discovery (it already falls back to the snapshot).

---

## 9. Acceptance criteria

| Area | Criterion |
|---|---|
| Relay unchanged | `publish_playback` / `read_playback` signatures, grants and behaviour identical (test suite §10.2); live Mirror verified on phone and web after each Supabase change |
| Idempotency | Importing identical files twice → `rows_inserted = 0` the second time, active build fingerprint unchanged |
| Resumability | Kill the import after chunk k; resume → final state identical to an uninterrupted run |
| Rollback | Commit then roll back → observations, active build and projections are byte-identical (by hash) to before the import |
| Last.fm completeness | Export rows with ts ≤ 2026-11-30T19:10Z equal **144,235 ± deleted scrobbles**; any difference explained |
| Last.fm per artist | For ≥ 99% of the 9,023 artists (after normalisation), count equals `artistCounts.overall`; the remainder listed |
| Last.fm weekly | For every (week, artist) in the timeseries, count in [from, to) equals the stored value exactly |
| Timestamp meaning | The 12 `recentTracks` timestamps match export rows exactly, which confirms the start/end meaning |
| Spotify | Row count = sum over files; podcasts and audiobooks separated; IP, user agent and username absent from every uploaded payload (asserted on the client) |
| Cross-source | On the overlap period: matched pairs, Spotify-only and Last.fm-only counts, and the Δt histogram are reported. The owner reviews and accepts T and a sample of 50 random merges and 50 non-merges |
| Repeats | Synthetic and real "track on repeat" sequences keep N plays |
| Qualification | Counts by status reported; `indeterminate` is never part of "plays" |
| Privacy | CI privacy guard green; no history in repo, Actions logs or artifacts; Supabase advisors show no new security findings for `lde` |
| Storage | DB < 400 MiB after the historical import |
| Self parity (LDE.6) | Lifetime top artists from LDE vs `identity.json`: same top 12 order, or explained differences; per-artist portrait counts within the documented normalisation differences |

---

## 10. Regression test plan

### 10.1 Existing behaviour (must stay green on every LDE PR)
- `node --test scripts/*.test.mjs` (full suite); syntax check in `tests.yml`.
- Companion Kotlin verifier (`tools/VerifyRunner.kt`, `LogicTests.kt`, `ShazamFingerprintTests.kt`, `ConcertReminderTests.kt`): the `StateJson` output for fixed states is byte-identical.
- Discovery (PR #87 tests): `discovery-listening-signal.test.mjs` stays green; in LDE.5 the projection becomes a new *preferred* signal with the snapshot as fallback.

### 10.2 New database tests
Run against a local Postgres in CI with **synthetic data only**. This needs a `.github/` change, which is a Paperworld-protected path (owner decision D8).
- Security: anon cannot `select` from `lde.*`; authenticated cannot either (no grants); user A's session cannot see user B's rows through any RPC; a revoked device is rejected; a `projection_read` secret is refused by history RPCs; every `lde` function has `search_path=''` and grants to exactly one role.
- Relay contract: snapshot of `pg_get_functiondef` and grants for `publish_playback` / `read_playback`; behaviour tests for monotonic sequence and takeover.
- Idempotency, resume, rollback, determinism (insert in shuffled order → same build hash).
- Matcher properties (generated scenarios): conservation, ≤ 1 listen per observation, no same-source merges, repeats kept, the ambiguity rule creates review items, version stripping matches across sources while recordings stay distinct, offline rows are not auto-matched.
- Qualification truth table, one test per row of §7.4.
- Timeout budget: each `lde_build_step` on the largest synthetic month finishes in < 50% of its function timeout.

### 10.3 Parser tests (JS, `scripts/*.test.mjs`)
- Spotify: synthetic fixtures covering every documented field, nulls, podcast and audiobook rows, incognito, offline with and without `offline_timestamp`, old and new IP field names. Assert minimisation: the output contains no IP, user agent or username keys.
- Last.fm: **written after the real export arrives**, from a synthetic fixture that mirrors its structure. No real rows in fixtures.

### 10.4 Privacy guard (CI)
- Fails if any committed file under `data/` contains keys such as `playedAt`, `ms_played`, `ts`, or `record_key` beyond an allow-list of the existing public files.
- Fails if a workflow references an `lde_` RPC other than `lde_affinity_projection`.
- Error-message tests: RPC failures carry codes only.

### 10.5 Production verification at each gate
Manual, by the owner, with counts only:
- `pg_database_size`;
- advisors clean;
- Mirror relay live check (phone publishes → web shows);
- discovery run publishes;
- after imports, the reconciliation report.

---

## 11. Review of the proposed roadmap

| Proposed | Assessment | Change |
|---|---|---|
| LDE.0 Architecture and independent review | Right. The review should be by someone other than the implementer, against this document and the DDL | Add owner decisions D1–D8 as an exit criterion |
| *(missing)* | Schema drift, the RLS gap, no backups, and auth readiness block a safe LDE.1 | **Add LDE.1a "Baseline and hardening"** |
| LDE.1 Database foundation and security | Right, but must include the owner-auth model and the device pairing design, and must ship with zero data | Keep as LDE.1b |
| LDE.2 Offline import engine | Partly blocked: the Last.fm format is unknown | **Split:** LDE.2a engine + Spotify parser (format documented, confirmed on the real file); LDE.2b Last.fm parser after the export arrives |
| LDE.3 Historical import and reconciliation | The riskiest step. Validation cannot wait for LDE.5 | **Move accuracy validation here as gates.** Import Spotify alone first (no matching), then Last.fm alone, then turn matching on, in that order |
| LDE.4 Companion recorder | Waiting until after LDE.3 loses data the Companion uniquely sees (YouTube and YouTube Music plays not scrobbled anywhere) | **Split:** LDE.4a local-only capture to an on-device outbox, which can ship right after LDE.1b and in parallel with LDE.2; LDE.4b upload once LDE.3 is stable |
| LDE.5 Analytics engine and accuracy validation | Validation moves to LDE.3 | **Rename: "Projections"**: Self aggregates, a Wrapped data mart, and the **concert-affinity projection for discovery** (missing from the roadmap) |
| LDE.6 Self migration | Right; needs a decision on public vs private display | Behind a flag, with dual-run parity checks |
| LDE.7 Wrapped | Right; depends on coverage reporting | Must show the source and coverage behind each claim |
| LDE.8 Multi-user | Would turn the owner into a data controller for other people (privacy notice, deletion requests, Supabase DPA), plus Spotify's Development Mode 5-user cap and the cost of Supabase Pro | **Make it a decision gate, not a build phase.** V1 keeps `owner_id`, RLS and per-owner functions, so the option stays open at no cost |
| *(missing)* | Public-repo exposure of existing listening files | **Add privacy track LDE.P** (decision D1) |

Things to avoid (unnecessary complexity): a global catalogue, MusicBrainz or Spotify enrichment in V1, fuzzy merges, a separate event-sourcing framework, queues, Edge Functions, storing raw files in Supabase Storage, keeping multiple builds, realtime aggregate triggers, and ListenBrainz as the engine.

### Alternatives considered
| Alternative | Why not the main design |
|---|---|
| ListenBrainz as the store | Free and open, but listens are **public by design** in its model, which fails the privacy requirement. Fine as an optional *input* (owner choice) |
| Device-only (IndexedDB or SQLite, no server) | Most private, but no way to see Companion plays on the web, no backup, nothing shared across devices |
| Self-hosted Maloja or Koito | Breaks the "GitHub plus Supabase only" model; more maintenance than value |
| Pay for Supabase Pro now | Not needed for one owner (§8); revisit at LDE.8 |

---

## 12. Phased rollout with production gates

| Phase | Scope | Production gate (owner checks before the next phase) |
|---|---|---|
| **LDE.0** | This document; independent review; decisions D1–D8 | Review sign-off; decisions recorded |
| **LDE.1a** Baseline and hardening | Schema-only dump of the live `private` and `public` objects into the repo (no data); enable RLS on `private.ambient_control` (definer functions keep working, since the owner bypasses RLS without FORCE); `set search_path` on the 2 legacy functions; decide whether to retire the empty legacy tables | Ambient remote and relay still work on phone and web; advisors show the critical finding resolved; no data changed |
| **LDE.1b** Foundation | `lde` schema and RPC skeletons, **empty**; owner Supabase Auth sign-in; device pairing; export and delete RPCs; DB tests in CI | Security tests green; anon and authenticated can't read `lde`; relay contract snapshot identical; DB size unchanged ±1 MB |
| **LDE.4a** Companion capture, local only | Recorder writes plays to an on-device outbox; no upload; visible on the debug screen | Relay behaviour and battery impact unchanged over 7 days; recorded plays look right against the owner's memory and Spotify's recently played list |
| **LDE.2a** Import engine + Spotify parser | Private importer view; preview; dry-run; upload | Dry-run on the real files shows counts that match the files; no network calls during preview |
| **LDE.3a** Spotify import | Commit; build without cross-source matching | Row counts, idempotency check (re-import gives 0 new rows), rollback rehearsal on the real batch, DB < 400 MiB, export file written |
| **LDE.2b / 3b** Last.fm parser and import | After the export arrives: inspect, write the parser, import | Oracles from §9 pass (144,235 total, per-artist, weekly) |
| **LDE.3c** Reconciliation | Matching on; calibrate T on the overlap period | Owner reviews the 50 + 50 sample; invariants pass; review queue below an agreed size |
| **LDE.4b** Companion upload | Pairing, outbox delivery, ack-before-delete | 7-day soak: outbox drains, no duplicates (idempotency), stays correct across airplane mode and app kill |
| **LDE.5** Projections | Self aggregates, Wrapped mart, affinity projection for discovery (snapshot fallback kept) | Discovery publishes from the projection; results compared with the snapshot-based run |
| **LDE.6** Self migration | Flagged, dual-run, then switch; public display per D1 | Parity report accepted; public site behaviour as decided |
| **LDE.7** Wrapped | Built on the projections, with coverage notes | Owner review |
| **LDE.8** Decision | Multi-user: yes or no, and what it takes | — |

### Companion recorder design (LDE.4, summary)
- **Input:** the existing normalised state stream, read-only. `CurrentListeningState`, `StateJson` and the relay are unchanged.
- **Session detection:**
  - a new play starts on an identity-key change, or on the same key with the position reset near zero after the track had neared its end (a repeat);
  - a play ends on a key change, a stop, or a pause longer than 30 minutes;
  - played time is accumulated with `elapsedRealtime` while `isPlaying` (robust to seeking), and the duration is recorded only if the player stated one.
- **Outbox:** platform SQLite (no new dependency) in `noBackupFilesDir`, holding `client_play_id` (UUID), device sequence, device wall clock and elapsed-clock anchors.
  - Upload in batches of ≤ 100 with backoff; rows are deleted **only after** the server acknowledges each item as accepted or duplicate.
  - Capped at 50k rows. If the cap is hit, the oldest rows are kept and a dropped counter is shown. Nothing is dropped silently.
- **Authorisation:** a separate `history_write` secret obtained by pairing, revocable on the web. Revoking stops uploads but deletes no data.
- **Exclusions:** ambient (Shazam) recognitions and `youtube_android` items without a resolved artist are recorded but not counted (D4).

---

## 13. Owner decisions needed (LDE.0 exit)

| # | Decision | Recommendation |
|---|---|---|
| D1 | Keep publishing `identity.json` / `listening-timeseries.json` in the public repo? | Stop publishing per-play timestamps (`recentTracks`) and the weekly timeseries. Keep at most coarse top-artist lists. Note that git history and forks keep the old files |
| D2 | Use a Supabase Auth owner session for history access | Yes (email OTP or magic link) |
| D3 | Count Spotify private-session plays? | Store them, don't count them |
| D4 | Count ambient recognitions and unresolved YouTube items? | No |
| D5 | Keep the stream's country? | Off by default |
| D6 | Time-zone timeline (for example, Greece until X, Netherlands since Y) | Owner enters it; no inference |
| D7 | Keep the raw export files offline, never uploaded | Yes, plus a monthly `lde_export` backup |
| D8 | Paperworld scope for `supabase/`, `android-companion/`, `.github/` | Owner's decision; LDE.1+ PRs touch these paths |

## 14. Open items to check
- `offline_timestamp` meaning; old vs new Spotify field names (check the Read Me file in the download).
- Last.fm export structure and timestamp meaning (on receipt).
- Full text of Spotify's Developer Terms and Policy, and Last.fm's API terms, before any multi-user plans. The sandbox blocked the official pages, and I worked from search summaries.
- That PostgREST's exposed schemas exclude `private` and `lde` (dashboard → API settings). `pgrst.db_schemas` was not readable from SQL.
