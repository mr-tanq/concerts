# LDE.6: Self integration (flagged, dual-run preparation)

Status, 8 December 2026: **prepared.** Client code only; no migration, no
production change. The flag is **off by default**, so the site behaves exactly
as before. **No parity is claimed:** the vault is empty, and parity can only
be judged after the historical imports (LDE.3a, LDE.3b) and cross-source
reconciliation (LDE.3c).

## 1. What it does

Self (the hero, rankings and artist sheets) can read the owner's private
Listening Vault instead of the public snapshot files, behind a flag, with the
snapshot as the fallback for everything the vault cannot serve. A second mode
reads the vault without showing it and builds a private comparison report.

| Mode (`lm_flag_lde_self`) | Self shows | Vault reads | Report |
|---|---|---|---|
| `off` (default; key absent) | Snapshot | None; the vault code is not even loaded | — |
| `shadow` ("Compare only") | Snapshot | After the owner signs in | In Settings |
| `lde` ("Use the vault") | Vault where it is usable, snapshot elsewhere | After the owner signs in | In Settings |

The mode is per browser (localStorage). It is set in Settings → Listening
Vault, or with a URL fragment: `#lde=shadow`, `#lde=lde`, `#lde=off` (other
fragment parameters are kept). The Settings section appears only when the mode
is not `off`. Changing the mode reloads the page.

Signed out, every mode shows the snapshot and makes no vault request.

## 2. Architecture

```
js/app.js ──static──▶ js/listening-data/flags.js        (mode only)
          ──dynamic─▶ js/listening-data/app-bridge.js   (only when mode ≠ off)
                         ├─ js/lde/owner-auth.js        owner sign-in
                         ├─ js/lde/owner-client.js      the only reader of projection RPCs
                         ├─ lde-provider.js ─▶ lde-adapters.js
                         ├─ snapshot-provider.js
                         ├─ parity.js                   dual-run report (pure)
                         ├─ index.js                    controller, selfView
                         └─ vault-settings.js           Settings panel
```

**Provider interface** (`js/listening-data/provider.js`). A provider returns a
`ListeningDataset`: `source`, `state`, `identity` (the shape of
`data/identity.json`), `timeseries` (the shape of
`data/listening-timeseries.json`, or null), `capabilities` and `quality`. The
existing components (`renderHero`, `renderExplore`, `openArtistSheet`,
`computeListeningLife`, `computeInsights`) take these views unchanged: the
adapters convert the vault's RPC results into the snapshot's shape.

| Section | Needs capability | Snapshot | Vault (LDE.5 RPCs) |
|---|---|---|---|
| Hero | `hero` | yes | yes |
| Rankings (Explore) | `rankings` | yes | yes |
| Artist sheet counts and tracks | `artistCounts` | yes | yes |
| Stories (editorial moments) | `weeklyArtistSeries` | yes | **no** |
| Listening timeline | `weeklyArtistSeries` | yes | **no** |
| Insights | `weeklyArtistSeries` | yes | **no** |

The deployed RPCs have no weekly per-artist series and no recent plays, so
stories, the timeline and Insights stay on the snapshot, with a note. Moving
them needs a new owner-only RPC, which is a future migration (not part of
LDE.6).

Concert features (support discovery, the listening window, recommendations)
**never** use the vault; they keep reading the snapshot. A CI guard enforces
this.

## 3. Owner sign-in

`js/lde/owner-auth.js` uses Supabase Auth email one-time codes:
`/auth/v1/otp` with `create_user: false` (it never creates a user), then
`/auth/v1/verify`, refresh, and `/auth/v1/logout?scope=local`.

- Separate from every other credential: it never reads or sends the Spotify
  OAuth tokens, the relay secret, the GitHub token or Companion credentials
  (tested and guarded).
- The access token is held **in memory only**. The refresh token and user id
  are in `sessionStorage` (`lm_lde_owner_session`), so they end with the tab.
- Sign-out, a rejected refresh, or a change of user clears the session and
  every cached response.
- Requests use the public anon key as `apikey`, the owner's token as Bearer,
  `cache: "no-store"` and `credentials: "omit"`. The service worker ignores
  cross-origin requests, so vault responses are never cached by it.

Prerequisites (owner, not done by this change): email sign-in enabled, new
sign-ups disabled, the code in the email template. See
[PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md) §9.

## 4. The reviewed client

`js/lde/owner-client.js` is the only file allowed to name projection RPCs. Its
allowlist is exactly `lde_projection_status`, `lde_stats`, `lde_top` and
`lde_coverage_report`; any other name (affinity, Wrapped, projection steps,
imports, device RPCs) is refused before a request is made.

Cache: an in-memory map keyed by owner, 5 minutes, never persisted.
`lde_projection_status` is never cached; the all-time statistics are read
fresh on each load so a pending rebuild is noticed. A response that arrives
after the owner changed is discarded. The cache is cleared on sign-out, on a
change of owner, and when the active projection hash changes.

## 5. States and quality

| State | When | Self shows |
|---|---|---|
| `signed_out` | No owner session | Snapshot, no note |
| `empty` | No active build, or zero plays | Snapshot, note "Your Listening Vault is empty…" |
| `not_ready` | Build exists, no finished projection for it | Snapshot, note |
| `projecting` | A projection run is in progress | Snapshot, note |
| `stale` | `meta.needs_rebuild`: new listening waits for a rebuild | Vault, note "…these figures are from the last projection" |
| `ok` | Finished projection of the active build | Vault |
| `error` | Any read failed (only the error code is kept) | Snapshot, note |

Quality notes shown with vault figures:

- **Unreconciled sources** (`cross_source_reconciled = false` with more than
  one source): plays recorded by several sources count once per source, with
  the number of months affected.
- **Missing duration**: listening time is the measured time only. The vault
  hero shows "Days measured" and the share of plays with a measured duration;
  it never estimates (no "≈"). With no measured duration it shows "—" and a
  note.
- **Indeterminate plays** are excluded, with a note.
- **Coverage**: the sources and their first and last days come from
  `lde_coverage_report`.

## 6. Dual-run report

`js/listening-data/parity.js` compares the snapshot and the vault in the
owner's browser. It is pure: no network, no storage, no logging. The report
(`lde-dual-run-report`, version `lde6-parity-1`) is shown only in Settings
and is never uploaded or saved.

| Check | Rule |
|---|---|
| `total_plays` | Within 1% or 2 plays |
| `artist_counts` | The snapshot's top 25 artists, each within tolerance |
| `yearly_totals` | Each year, within tolerance |
| `top_artists` | At least 8 of the top 10 shared |
| `top_tracks` | At least 7 of the top 10 shared |

Counts are compared only when the vault holds Last.fm alone or reconciled
sources; otherwise a check is `not_comparable`, with the reason. The overall
result is `not_established` until the vault is reconciled, whatever the
checks say, and the report always carries: "No parity is claimed…".

Switching the default to `lde` (a later decision) needs: LDE.3a/3b imports,
LDE.3c reconciliation, a report with every check `match`, and the D1 decision
on the public view.

## 7. Privacy rules (CI guard)

`scripts/lde-privacy-guard.test.mjs` enforces:

- Projection RPC names only in `js/lde/owner-client.js`, and that file names
  exactly the four allowed RPCs.
- The vault path persists and logs nothing: no IndexedDB, Cache API, cookies
  or `console.log`; `localStorage` only for the flag key; `sessionStorage`
  only for the owner session key; `no-store` and `credentials: "omit"`.
- No link to Spotify, relay, GitHub or Companion credentials.
- Only `app-bridge.js` imports the owner modules; `js/app.js` imports only
  `flags.js` statically and `app-bridge.js` dynamically, and names no
  `lde_` RPC.
- Concert features keep the snapshot.

The earlier guards (no private data or affinity in the repository, Actions or
artifacts) are unchanged.

## 8. Tests (synthetic data only)

| File | Covers |
|---|---|
| `scripts/listening-data.test.mjs` | Flag, adapters, durations, unchanged snapshot hero, states, sections, controller, late responses, hash invalidation, parity |
| `scripts/lde-owner-session.test.mjs` | Sign-in against a fake server, storage isolation, allowlist, cache, sign-out, owner switch, rejected refresh, timeout |
| `scripts/lde/db/self-provider.test.mjs` | The real client against PostgreSQL with the LDE.5 schema: empty → not ready → ok → stale → rebuilt; measured time equals SQL; two sources unreconciled; owner isolation; shadow mode |
| `scripts/lde-privacy-guard.test.mjs` | Section 7 |

## 9. Not done

- No migration and no production change; `lde-deploy-verify.sql` unchanged.
- No import, no synchronisation activation, no public snapshot removal.
- No new key, credential, dependency or cost; no Paperworld change.
- No parity claim.
