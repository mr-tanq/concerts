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

| Section | Needs capability | Snapshot | Vault |
|---|---|---|---|
| Hero | `hero` | yes | yes (LDE.5 RPCs) |
| Rankings (Explore) | `rankings` | yes | yes (LDE.5 RPCs) |
| Artist sheet counts and tracks | `artistCounts` | yes | yes (LDE.5 RPCs) |
| Stories (editorial moments) | `weeklyArtistSeries` | yes | yes, once LDE.6b is applied and the run is projected (section 11) |
| Listening timeline | `weeklyArtistSeries` | yes | same |
| Insights | `weeklyArtistSeries` | yes | same |

The three weekly sections move together: the vault serves them only with a
**complete** weekly series of the same projection as every other read;
otherwise all three stay on the snapshot, with a note that says why
(section 11). Recent plays have no RPC yet and stay on the snapshot.

Concert features (support discovery, the listening window, recommendations)
**never** use the vault; they keep reading the snapshot. A CI guard enforces
this.

## 3. Owner sign-in

`js/lde/owner-auth.js` signs in with Supabase's **default Magic Link, using
PKCE** (section 3a): `/auth/v1/otp` with `create_user: false` (it never creates
a user) and an S256 code challenge, then `/auth/v1/token?grant_type=pkce`,
refresh, and `/auth/v1/logout?scope=local`. The numeric one-time code
(`/auth/v1/verify`) remains as a fallback for a template that shows the code.

- Separate from every other credential: it never reads or sends the Spotify
  OAuth tokens, the relay secret, the GitHub token or Companion credentials
  (tested and guarded).
- The access token is held **in memory only**. The refresh token and user id
  are in `sessionStorage` (`lm_lde_owner_session`), so they end with the tab.
- Sign-out, a rejected refresh, or a new sign-in clears the session state
  and every cached response.

**Session epochs.** Every session has an epoch (`epoch()`). It changes when a
session begins (a verified code, **even for the same owner**), ends
(sign-out) or is rejected (a refused refresh); a successful refresh keeps it.
Every async auth response is checked against the epoch it started in
**before any side effect** (storage, memory, events):

| Late response | Effect |
|---|---|
| A verify from an earlier attempt, after a newer verify | Dropped: `superseded`; storage, token and events untouched |
| A verify after sign-out | Dropped: nothing stored, nothing announced |
| A refresh from an earlier session, after sign-out and a new sign-in (same owner) | Dropped: the new refresh and access tokens stay; the caller gets `superseded`, never the new session's token |
| A refresh rejection from an earlier session | Ignored: the new session is not signed out |
| A refresh after sign-out | Dropped: the session is not revived |

Only the in-flight refresh of the current epoch is shared between callers, and
a finished refresh clears only its own slot.
- Requests use the public anon key as `apikey`, the owner's token as Bearer,
  `cache: "no-store"` and `credentials: "omit"`. The service worker ignores
  cross-origin requests, so vault responses are never cached by it.

Prerequisites (owner): email sign-in enabled, new sign-ups disabled, Site URL
and Redirect URLs set to `https://mr-tanq.github.io/concerts/` (done 9 December
2026). No email template change and no custom SMTP. See
[PRODUCTION_DEPLOYMENT.md](PRODUCTION_DEPLOYMENT.md) §9.

## 3a. Magic Link with PKCE (9 December 2026)

Supabase's default Magic Link email contains only a link, so the earlier
numeric-code sign-in could not work without editing the template (which needs
custom SMTP). The flow:

1. **Request (Settings → "Email me a sign-in link").** The tab makes a random
   request id (16 bytes) and a PKCE code verifier (32 random bytes). The
   verifier is kept **only in this tab's `sessionStorage`**
   (`lm_lde_owner_pkce`, with a one-hour expiry, the link's lifetime). The
   server receives the email, `create_user: false`, and the verifier's SHA-256
   challenge (`code_challenge_method: s256`), with
   `redirect_to=https://mr-tanq.github.io/concerts/?lm_vault_auth=<id>`. The
   shared `localStorage` gets the request id only (`lm_lde_owner_link_request`,
   no secret), so that a redirect without the id is still recognised.
2. **The link.** Supabase verifies the emailed token and redirects to that
   address with `&code=<authorization code>`, or with `error_code=…` (in the
   query or the fragment).
3. **Landing (`js/lde/auth-callback.js`).** Imported statically by `app.js`
   and run as its first statement, before the Spotify login handler (which
   also reads `?code=`; Spotify's always carries `state=mirror`, Supabase's
   never does). It removes the code, the request id, any error and any
   token-like fragment from the address with `history.replaceState`, so
   nothing remains in the address bar, the history entry, a bookmark or a
   reload. The service worker already stores the page under a query-less key.
   Errors show a fixed message for known codes only; the server's
   `error_description` (any text, in a crafted link) is never shown. Tokens
   in a fragment (an implicit flow this app never requests) are discarded.
4. **Exchange.** The code is worthless without the requesting tab's verifier:
   - **Same tab** (a desktop browser that reuses the tab): exchanged at once.
   - **New tab** (an email app opens links in a new tab; on Android usually a
     Chrome tab or a Chrome Custom Tab, which share Chrome's storage): the
     landing tab **parks** `{ id, code, expiresAt }` in `localStorage` for at
     most 5 minutes under `lm_lde_owner_handoff`, keeps no copy, and says
     "go back to the tab where you asked". The requesting tab takes it on the
     `storage` event or when it returns to the foreground (`focus`,
     `pageshow`, `visibilitychange`), so a tab Android froze or discarded in
     the background still finishes when the owner switches back. It deletes
     the parked code, exchanges it with its verifier, deletes the verifier,
     and the landing tab then says "signed in in your other tab". The session
     stays where it was asked for (this tab only, as before), never in the
     landing tab.
   - **Another browser or device**, or an in-app browser (a WebView with its
     own storage): the code cannot be used. The owner is told to request a
     new link and open it in the same browser. (The emailed token is single
     use, so re-opening the same link fails.)
5. **Single use, bound to the request.** The verifier is deleted before the
   exchange; a new request replaces the old one; a parked code is taken only
   by the tab whose pending request id matches. A crafted link with the right
   id but someone else's code fails PKCE, so it cannot sign the owner into
   another account (login CSRF).

**Hardening (10 December 2026).**
- **Sign-out abandons a pending request.** Signing out deletes the tab's
  verifier, the shared request id and any code already parked for that
  request. A link opened after sign-out can no longer sign the tab back in,
  in the same tab or by handoff.
- **The landing tab reports what actually happened.** It used to say
  "signed in in your other tab" as soon as the parked code disappeared,
  which also happened when the exchange failed or the code expired. Now:
  - the requesting tab writes an outcome record
    (`lm_lde_owner_handoff_result`: the request id, ok or not, and a fixed
    error code; no secret; expires in 5 minutes);
  - the landing tab shows *finishing* while it waits, *signed in* only on
    success, the specific failure, or *expired* when nothing was reported in
    time.

**Not device-validated.** The Android behaviour above (Custom Tabs and the
installed app sharing Chrome's storage, a frozen tab receiving the event
when resumed) follows Chrome's documented behaviour and was exercised in a
headless Chromium with two tabs. It was **not** tested on the owner's phone.
Mail scanners that open links before the owner does consume the single-use
token; the owner then sees "expired or already used" and requests a new link.

Tests: `scripts/lde-magic-link.test.mjs` (PKCE, stripping, same tab, new tab
and handoff, expiry, crafted links, errors, Spotify untouched, fragment
tokens, epochs, watchers) and the privacy guard (the code is captured before
the Spotify handler; storage keys and their contents).

## 4. The reviewed client

`js/lde/owner-client.js` is the only file allowed to name projection RPCs. Its
allowlist is exactly `lde_projection_status`, `lde_stats`, `lde_top`,
`lde_coverage_report`, `lde_weekly_artist_series` (LDE.6b),
`lde_listening_history` (LDE.6c) and `lde_wrapped` (LDE.7); any other name
(affinity, projection steps, imports, device RPCs) is refused before a
request is made.

Cache: an in-memory map bound to the session epoch, 5 minutes, never
persisted. `lde_projection_status` is never cached; the all-time statistics
are read fresh on each load so a pending rebuild is noticed. The cache is
cleared on sign-out, on every new sign-in (same owner or not), on a rejected
refresh and when the active projection hash changes.

- **Session-bound.** A response is used only if the epoch is unchanged since
  its request started. Otherwise it is discarded (`superseded`): not
  returned, not cached. This covers sign-out and re-login by the same owner.
- **Invalidation-bound.** A response requested before `invalidate()` is
  returned to its caller but not cached.
- **Projection-bound.** A read can name the projection it expects (build id,
  run id, hash). A response whose `meta` names another projection is refused
  (`projection_mismatch`) and not cached. A cached entry from another
  projection is dropped instead of served.

## 5. Projection consistency

The provider's seven reads run in parallel, and a new projection run can
complete between them (or a cached read can come from an earlier run).

1. The status gives the projection the reads must use: the **latest**
   complete run of the active build (the server's own rule), as
   `{build_id, projection_run_id, projection_hash}`. A status without a run id
   or hash is an error, not a guess.
2. Every read passes that projection to the client (section 4).
3. The provider checks every response's `meta` again (`sameProjection`),
   independently of the client.
4. On a mismatch, or a `projection_not_ready` raised mid-way, it drops the
   cache, reads the status again and retries **once**. If the projection is
   still moving it returns `projecting`, and Self keeps the snapshot.

So a dataset is built from one projection or not at all. Mixed datasets are
never rendered, compared or cached. A load that a new session supersedes
changes nothing on screen and produces no report.

## 6. Truncated indexes

Rankings return at most 500 items; `entities` says how many exist. The
artist-count and per-artist-track indexes are built from those rankings:

- `identity.meta.indexes.{artistsOverall, artistsMonth, tracks}` carries
  `complete` (every entity listed, `entities` known and ≤ items), `indexed`,
  `entities` and `floor` (when truncated, the fewest plays listed: an
  unlisted entity has at most that many). A response without `entities` is
  never complete.
- `artistCountsComplete` is true only when **both** artist indexes are
  complete. Otherwise an artist missing from an index shows "Total plays
  unavailable" in its sheet, never 0, and a listed count reads "At least".
- `artistTracksComplete` is false when the track ranking is truncated. An
  artist with no listed track then reads "This artist's songs are outside the
  vault preview's track list", not "No recent plays found". The snapshot has
  no such flag, so its wording is unchanged.
- The dual-run report treats a missing artist as unknown (`vault: null`,
  `vaultAtMost: floor`), never 0. It reports `differs` only when the
  snapshot's count is provably above the floor. If anything stays unknown,
  the check is `incomplete`: neither a match nor a mismatch.

## 7. States and quality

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

## 8. Dual-run report

`js/listening-data/parity.js` compares the snapshot and the vault in the
owner's browser. It is pure: no network, no storage, no logging. The report
(`lde-dual-run-report`, version `lde6b-parity-2`) is shown only in Settings
and is never uploaded or saved.

| Check | Rule |
|---|---|
| `total_plays` | Within 1% or 2 plays |
| `artist_counts` | The snapshot's top 25 artists, each within tolerance |
| `yearly_totals` | Each year, within tolerance. A snapshot year containing a week that lists 40 artists is a **lower bound** (the snapshot keeps the top 40 artists per week): it can only be `differs` when the snapshot already exceeds the vault; otherwise `incomplete` |
| `weekly_artist_counts` (LDE.6b) | The snapshot's top 25 artists, week by week, over the weeks both sides list. Section 11 |
| `top_artists` | At least 8 of the top 10 shared |
| `top_tracks` | At least 7 of the top 10 shared |

Verdicts are `match`, `differs`, `incomplete` (section 6) or
`not_comparable`. Counts are compared only when the vault holds Last.fm alone or reconciled
sources; otherwise a check is `not_comparable`, with the reason. The overall
result is `not_established` until the vault is reconciled, whatever the
checks say, and the report always carries: "No parity is claimed…".

Switching the default to `lde` (a later decision) needs: LDE.3a/3b imports,
LDE.3c reconciliation, a report with every check `match`, and the D1 decision
on the public view.

## 9. Privacy rules (CI guard)

`scripts/lde-privacy-guard.test.mjs` enforces:

- Projection RPC names only in `js/lde/owner-client.js`, and that file names
  exactly the five allowed RPCs (`lde_projection_status`, `lde_stats`,
  `lde_top`, `lde_coverage_report`, `lde_weekly_artist_series`).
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

## 10. Tests (synthetic data only)

| File | Covers |
|---|---|
| `scripts/listening-data.test.mjs` | Flag, adapters, durations, unchanged snapshot hero, states, sections, controller, late responses, hash invalidation, parity |
| `scripts/lde-owner-session.test.mjs` | Sign-in against a fake server, storage isolation, allowlist, cache, sign-out, owner switch, rejected refresh, timeout |
| `scripts/lde/db/self-provider.test.mjs` | The real client against PostgreSQL with the LDE.5 and LDE.6b schema: empty → not ready → ok → stale → rebuilt; measured time equals SQL; the weekly series equal to the snapshot oracle week by week, with identical Timeline, moments and Insights given the same coverage; the run's frozen declared coverage (exactly the two boundary weeks unconfirmed; a batch committed after the build excluded; both after rebuild); an observed-range-only owner with no confirmed week and no silence-based story; weekly parity `incomplete` only at the unconfirmed weeks, nothing `differs`; two sources unreconciled; a newer run of the same build replacing cached reads (real `meta`); owner isolation; shadow mode |
| `scripts/self-coverage.test.mjs` | Coverage-aware detectors: discontinuous and partially covered histories for comebacks, obsessions, dormancy, post-concert surges and revivals; unconfirmed weeks; timeline axis and unknown-year markup; legacy snapshot fully covered; observed ranges (unknown, partial, undeclared "complete") versus declared complete periods; silence-based stories withheld without confirmation; boundary weeks to the millisecond, adjacent and gapped periods; pages disagreeing on coverage; the coverage report's observed range ignored; parity lower bound |
| `scripts/lde-weekly.test.mjs` | LDE.6b on the client: legacy week boundaries, the adapter against a snapshot-shaped oracle (any page size, spellings merged), the components on both, partial or inconsistent series refused, uncovered and gap-month weeks left out, provider fallbacks with notes, retry on a projection change between pages, weekly parity with top-40 truncation, yearly lower bounds |
| `scripts/lde/db/weekly-series.test.mjs` | LDE.6b server: not ready, Sunday 12:00 UTC boundaries and year ends, SQL oracle, source masks, provenance `p2`, pagination and capacity cap, clamping and bad cursors, time-zone independence, owner isolation, anon denied, a `p1` run answering `weekly_not_projected`, the invariant failure, grants, rollback |
| `scripts/lde/db/projections-scale.test.mjs` | Adds the weekly series at 305,600 observations: page time, contiguous ranks, whole-table oracle, storage per listen, planner cost |
| `scripts/lde-consistency.test.mjs` | Late verify and refresh responses (newer sign-in, sign-out, same-owner re-login, late rejection), in-flight reads across re-login, invalidation mid-flight, projection-bound cache, a run completing between the reads (one retry, then consistent), a projection that keeps moving (`projecting`), the latest-run rule, truncated indexes and parity bounds |
| `scripts/lde-privacy-guard.test.mjs` | Section 9 |

## 11. Weekly artist series (LDE.6b)

Stories (editorial moments), the Listening Timeline and Insights read weekly
per-artist play counts: `computeListeningLife`, `selectEditorialMoments` and
`computeInsights` take `listening-timeseries.json`, shaped as
`artists[key] = { name, weeks: { "YYYY-MM-DD": plays } }` with
`meta.weekStarts`. LDE.6b adds them to the vault. Migration
`20261209090000_lde6b_weekly_artist_series.sql` (**not applied to
production**), rollback `supabase/ops/lde6b-rollback.sql`.

### 11.1 Week basis

The legacy snapshot is built from Last.fm weekly charts, which run from
**Sunday 12:00 UTC to the next Sunday 12:00 UTC** and are keyed by that
Sunday's date (`scripts/fetch-listening-history.mjs`; the first stored week,
1108296000, is 2005-02-13T12:00Z). The vault uses exactly this basis, so a
play at Sunday 11:59:59 UTC belongs to the previous week and one at 12:00:00
to the new week, in every time zone. Server side, week-year *Y* runs from the
first Sunday on or after 1 January of *Y* at 12:00 UTC to the same instant of
*Y*+1; a week is `(wyear, wk)`, and its key is the week-year's anchor date
plus `wk` weeks. The client's `legacyWeekOf()` gives the same Sunday for any
instant (tested hourly across three year ends).

### 11.2 Architecture decision (benchmarked)

`scripts/lde/bench/weekly-series-benchmark.mjs`, 305,600 synthetic
observations (300,533 listens, 1,500 artists, 178,507 artist-weeks, 13
week-years), PostgreSQL in the test harness:

| Option | Storage | Read | Verdict |
|---|---|---|---|
| L0: live, from the per-day aggregate | none | 210 ms | wrong boundary (local days, not Sunday 12:00 UTC) |
| L1: live, whole history | none | 885–1,173 ms per call | cannot page by artist cheaply; not covered by the run hash |
| L2: live, per week-year | none | p50 466 ms, max 615 ms, × 13 calls | slow, and not part of the run |
| S: one row per artist-week | 19.76 MB (68.9 B/listen) | page p50 97–123 ms | twice the LDE.5 run (9.28 MB) |
| **S2: one row per (run, artist, week-year), compact arrays** | **4.34 MB (15.2 B/listen)** | **200-artist pages 96–193 ms; build steps p50 167 ms, max 465 ms** | **chosen** |

S2 is part of the projection run: built by bounded steps, covered by the run
hash, consistent with every other read (same `meta`), dropped with the run,
and isolated per owner like the other projection tables.

### 11.3 Server

- Table `lde.proj_week` (`run_id`, `artist_id`, `wyear`, `wk smallint[]`,
  `plays int[]`, `srcs smallint[]`, `total`), list-partitioned by run, RLS,
  no grants.
- Projection version **`p2`**: the plan gains one `k:YYYY` step per
  week-year and a verify step `v` before `f`. Each step inserts one
  week-year and returns a natural-key hash; `v` checks that the weekly
  totals equal the run's counted plays and each artist's weekly sum equals
  its all-time plays (`invariant_weekly` otherwise, and the run fails). It
  also freezes the **declared coverage of the build's own batches** into the
  run (`metrics.week_coverage`: source, period, bounds, completeness, basis;
  no batch ids) and folds it into the step hash, so it is part of the
  projection hash. A batch committed after the build, or rolled back since,
  changes nothing in the run.
- Plays are the LDE.5 definition (qualified or source-asserted; duplicate
  suspects and excluded private sessions, flags 2 and 32, are not plays), so
  the weekly series adds up to the hero total. `srcs` is a per-week source bit mask (bit *i*−1 = the *i*-th
  `lde.source_kind`).
- RPC `public.lde_weekly_artist_series(p_cursor int default 0, p_limit int
  default 200)`: security definer, `search_path=''`, the owner's latest
  complete run of the active build only, granted to `authenticated` only.
  Artists in all-time rank order; `p_limit` clamped to 1–500; a page also
  stops at **20,000 artist-weeks** (capacity protection; always at least one
  artist). Returns `entities`, `cursor`, `next_cursor` (null on the last
  page), `week_basis`, `week_years`, `first_week`, `last_week`,
  `source_bits`, `coverage` (the run's frozen declared coverage, identical
  on every page), the artists and the run's `meta`. A `p1` run (projected
  before LDE.6b) answers `available: false, reason: "weekly_not_projected"`;
  projecting again adds the series. A bad cursor is `lde_bad_cursor`.
- At 305,600 observations: 10 pages, at most 185 ms and 185 KB each;
  planner cost 10,246 (bound 50,000); peak storage 90.4 B/listen during a
  rebuild (budget estimate 100).

### 11.4 Client

- `js/lde/owner-client.js` allowlists the RPC and adds `weeklySeries(cursor,
  limit, …)`, bound to the expected projection like every read (section 5).
- `lde-provider.js` reads every page inside the same consistent attempt,
  checking each page's `meta`; a projection change between pages retries the
  whole read (then `projecting`). At most 60 pages of 500 artists
  (`too_large` beyond that: never a partial series).
- `weeklyToTimeseries()` in `lde-adapters.js` builds the snapshot's shape and
  refuses anything short of complete: ranks must be 1…`entities` without a
  gap, the last `next_cursor` null, and each artist's weeks must add up to
  its plays (`incomplete` or `inconsistent`). Spellings with the same display
  key are summed, as in `identity.js`.

### 11.5 Never zero for something unknown

- **Partial series.** A series that is not complete is not used at all; the
  three sections stay on the snapshot.
- **An observed range is not coverage.** A source's first and last day,
  its gap months and an import's observed range only say where plays were
  seen, not that nothing else was played. A week is **confirmed** only when
  its whole interval, Sunday 12:00 UTC to the next Sunday 12:00 UTC, lies
  inside the union of the run's declared periods with completeness
  `complete` and basis `declared_by_owner` (`lde.coverage`, set when the
  owner declares an import complete). `partial` and `unknown` periods
  (every import without a declaration is an `observed_range` of
  completeness `unknown`), and Companion device batches (which record no
  coverage), confirm nothing. A boundary week a period only partly covers,
  including the weeks of a declared export's first and last play, is not
  confirmed. The coverage report's first and last days and gap months are
  not used for this at all.
- **What gets listed.** Confirmed weeks are listed in `weekStarts`, where an
  artist without an entry has a confirmed 0. A week with observed plays but
  no confirmation is listed too, and also in `meta.unconfirmedWeekStarts`:
  unknown for every artist without plays there. A week with neither is left
  out (unknown for everyone) and counted in `meta.uncoveredWeeks`.
  `meta.confirmedWeeks` and `meta.declaredCoverage` (periods by
  completeness) say how much is confirmed; with none, Self notes that
  stories resting on silence are not told.
- **Snapshot truncation (parity).** The snapshot keeps the top 40 artists per
  week. In a week listing 40 artists, an absent artist is unknown (at most
  the week's smallest listed count), not 0; only weeks listing fewer than 40
  are complete.

### 11.5a Coverage-aware detectors

Leaving weeks out is not enough on its own: the detectors in `js/insights.js`
and `js/self-timeline.js` used to walk `weekStarts` as if consecutive entries
were consecutive weeks, so a left-out stretch would be bridged and an
unlisted week read as silence. They now work on a calendar-contiguous series
(`weekCoverage`, `fullSeriesFor(entry, weekStarts, coverage)`) where each
artist-week is one of:

| Status | Meaning |
|---|---|
| `played` | plays observed (a fact, whatever the coverage) |
| `silent` | 0 plays in a week a source is **confirmed** to cover |
| `unknown` | 0 plays in a week not listed, or listed in `meta.unconfirmedWeekStarts` (plays observed for others, no declared complete coverage) |

| Detector | Silence it claims | Rule |
|---|---|---|
| Comeback | the gap between two listening periods | every gap week `silent`; a gap containing an unknown week is no comeback |
| Obsession | none, but a stretch is a calendar window | no window contains an unknown week |
| Dormant ("quiet since") | every week after the last play | all `silent`, otherwise not dormant |
| Post-concert surge ("barely listened before") | the whole history before the show | every earlier week known, and the history starts before the show |
| Concert revival ("after N days away") | from the last play to 60 days before the show | every week known |
| Stayed | none | unchanged (observed plays only) |

The timeline's year axis spans every calendar year, so an unknown year keeps
its place. A year no source covers for an artist is drawn as a dashed outline
(`strand-unknown`), not as a faint "quiet" bar. Each trace carries
`yearCoverage` (the share of the year's weeks with a known value; below 1,
the year's total is a lower bound). In the parity report, a vault week in
`unconfirmedWeekStarts` is a lower bound too.

**Legacy snapshot unchanged.** The public snapshot lists every Sunday
(1,137 weeks, no gaps) and no unconfirmed weeks, so every week is `silent`
or `played` and the detectors take exactly the old path. Checked by hashing
`computeListeningLife`, `selectEditorialMoments` and `computeInsights` on
the public snapshot and archive for 40 story weeks, before and after: all
identical. `scripts/self-coverage.test.mjs` asserts that the public snapshot
is fully covered, and tests discontinuous and partially covered histories
for every detector (each also showing that the old reading would have
invented the story), the timeline axis and markup, an end-to-end vault
series with a hole between sources, and the parity lower bound.

### 11.6 Notes in Self

| `quality.weekly.state` | Note (the three sections keep the snapshot) |
|---|---|
| `complete` | none: the vault serves them |
| `not_projected` | this projection has no weekly series yet (project again) |
| `too_large` | larger than this page reads at once |
| `incomplete` | could not be read completely |
| `inconsistent` | did not add up, so it is not shown |
| `error` | could not be read |
| `unsupported`, `unavailable` | not available |

### 11.7 Dual-run report: weekly checks

`weekly_artist_counts` compares the snapshot's 25 most played artists week by
week over the weeks both sides list (weeks outside the vault's `weekStarts`
are counted as `weeksNotInVault` and not compared). Per artist-week:

| Snapshot | Verdict |
|---|---|
| Listed | `match` within 1% or 2 plays, else `differs` |
| Absent, week lists fewer than 40 artists | the snapshot value is 0: `match` or `differs` |
| Absent, week lists 40 artists | `unknown`, unless the vault exceeds the week's smallest listed count (with tolerance): then the snapshot would have listed it, `differs` |

The check is `differs` if any artist-week differs, `incomplete` if any is
unknown, `match` otherwise; `not_comparable` without a vault series or with
unlike sources. The report also carries a `weekly` summary (snapshot weeks,
truncated weeks, vault weeks, weeks compared, weeks not in the vault). Rows
stay in memory, in the owner's browser; Settings shows counts only.

### 11.8 Rollback and verification

`supabase/ops/lde6b-rollback.sql` drops the RPC, unfinished runs whose plan
contains the verify step, and `lde.proj_week`, restores the LDE.5 bodies of
`_proj_tables`, `lde_projection_start` and `lde_projection_step`
byte-for-byte, and drops the four new internal functions. Complete runs keep
serving the LDE.5 reads; the next projection is `p1` again. Tested in
`weekly-series.test.mjs` and in the deploy rehearsal (rollback chain 6b → 5 →
4b → 1b → 1a, the schema dump equal to LDE.5 after the 6b rollback).
`lde-deploy-verify.sql` reports stage `lde6b` with check
`lde6b_weekly_series` (25 checks). Apply steps: PRODUCTION_DEPLOYMENT.md
section 10.

Recent plays (`recentTracks`) remain a separate, smaller gap: an RPC for the
latest N plays of the active build.

## 12. Listening history (LDE.6c)

Self ends with **Recently played**. The first eight plays appear newest
first, grouped by the local calendar day. **View full history** opens a
paginated list with optional source and date filters. Each row represents
one observation. Short plays, skipped plays and observations with missing
measurements remain in the record. Qualification and reconciliation are
used by the vault and are not displayed in the list.

### 12.1 Data source

The owner-only history RPC reads observations directly. Companion uploads
appear on the next read, without a projection rebuild. The API still returns
provisional qualification, canonical state and whole-day totals.

### 12.2 Server

`lde_listening_history(p_cursor, p_limit, p_from, p_to, p_sources, p_timezone)`:
owner from the session only (`lde._owner()`, fail-closed), `SECURITY DEFINER`
with a pinned `search_path`, `STABLE` (runs in a read-only transaction),
executable by `authenticated` only. Keyset pagination on
`(t_sort desc, id desc)` over `observations_owner_time`, cursor
`<epoch µs>:<id>`; stable while new plays arrive (no gaps, no repeats).
Every argument is bounded and refused when odd: limit 1–100, cursor shape,
dates 2000–2100 with from ≤ to (local dates in the time zone), sources from
the `source_kind` enum, time zone from `pg_timezone_names`. Only committed
batches are history (a staging import is not).

**Day totals are raw, not statistics.** They cover the **whole** local day
for the chosen sources (not just the rows on the page) and count **raw
observations** with **provisional** (live q1) qualifications: every row says
`basis: "raw_observations_provisional"`, and the keys say it too
(`raw_plays`, `measured_ms`, `measured_plays`, `unmeasured_plays`,
`provisional_qualified`, `provisional_skipped_or_short`,
`provisional_source_asserted`, `provisional_indeterminate`; the four
provisional groups are disjoint). Duplicates and a play seen by two sources
are still in them, so they are never reconciled listening statistics, and a
build does not change them. **Time is measured time only:** `measured_ms` is
null when no play of the day has a measured time (it is unknown, never 0),
and plays without a measurement are counted in `unmeasured_plays`. The view leaves these totals in the API response. Meta: active
build, `needs_rebuild`, plays not yet reconciled, latest Companion upload
time, sources present. Never returned: provider URIs, countries, platforms,
record keys, device ids.

### 12.3 Client

`js/listening-data/listening-history.js`, mounted by the app bridge, only
with the LDE flag on. It reads through the reviewed owner client
(`history()`, always fresh, **never cached**), keeps pages in its closure
only, and drops them on sign-out or a change of owner (a late answer from the
old session is discarded). The recent view refreshes when the tab becomes
visible. Full history preserves the current page and filters. Times use the
device time zone (UTC if the server does not recognise it).

Artwork is matched in memory using a first-party thumbnail pack. The pack
comes from the already-public `data/identity.json` album catalog and
`data/artist-images.json`, prioritizing publicly listed recent, monthly and
all-time artists. The generator never reads private history. The browser
loads one fixed same-origin manifest, then lazily loads bundled thumbnails as
needed. An exact artist and album match takes priority over an artist photo;
missing artwork falls back to the existing monogram.

Spotify's live provider exposes CDN URLs. Companion can expose artwork URLs
and video thumbnails for live state, while Android's local media bitmaps
never cross that transport. The history API contains no reusable image bytes.
Using those live sources for history would require new capture and transport,
or remote requests tied to private plays. The pack uses the public catalogs
and leaves these live paths independent.

To refresh the pack after public metadata changes, run
`node scripts/cache-history-artwork.mjs` with curl and ImageMagick 7. The
command reuses downloaded thumbnails when their public source is unchanged.
It limits artist photos to 256, encodes images as stripped WebP at up to
128 pixels, deduplicates by content and caps each thumbnail at 12 KiB.
Content-based filenames let the browser reuse the bytes with its HTTP cache
without duplicating images in the service worker's offline shell cache.
Check the manifest and assets into review together. Coverage depends on the
public catalogs and does not include covers or photos unique to the vault.

### 12.4 Tests

`scripts/lde/db/listening-history.test.mjs` (real PostgreSQL, synthetic):
grants and fail-closed access, owner isolation, pagination at several page
sizes and under concurrent inserts, validation, timezone day boundaries,
whole-day raw/provisional totals (unmeasured time null, never 0; unchanged
by a build), pending → canonical after a build, skipped/short, excluded,
Companion uploads visible before any rebuild (and no build created by
reading), staging batches hidden, read-only transaction, rollback to LDE.6b
exactly. `scripts/lde-listening-history.test.mjs` covers the default and full
views, day grouping, pagination, filters, session isolation, escaping and
bundled artwork fallbacks. `scripts/lde-privacy-guard.test.mjs` verifies the
owner-client boundary, memory-only state and same-origin artwork paths.

## 13. Automatic processing (LDE.6d): what Self sees

LDE.6d ([AUTO_PROCESSING.md](AUTO_PROCESSING.md)) rebuilds and re-projects
on the server after uploads. **No client change is required and none is
made by LDE.6d** (the Listening History UI is being simplified separately;
this work does not touch `js/listening-data/listening-history.js` or its
styles). What a client can rely on:

- Statistics never disappear during processing: every projection read keeps
  serving the previous build and its projection until one transaction swaps
  in the new pair. `lde_projection_not_ready` therefore only appears before
  the very first projection, as before.
- After a swap, `build_id`, `projection_run_id` and `projection_hash` in
  `meta` change. The owner client already refuses to serve a cached
  response from another projection (it compares all three) and its
  `lde_projection_status` read is never cached, so the existing refresh
  path picks the new dataset up; no polling is added.
- Listening history plays move from *Not yet reconciled* to *Canonical
  listen* at the swap, as after a manual build.
- Optional, read-only status for a later UI (owner-only RPC, authenticated):
  `lde_auto_status()` → `{ enabled, timezone, quiet_minutes,
  min_interval_minutes, max_wait_minutes, phase
  (idle|building|projecting|swapping|cleanup), halted, due
  (null|rebuild|project), inputs_changed, unreconciled_plays, progress
  (null or { started_at, units, build_windows_done/total,
  projection_steps_done/total }), serving { build_id, build_completed_at,
  projection_run_id, projection_completed_at, projection_timezone },
  last_success_at, last_duration_ms, consecutive_failures, last_error (a
  code such as lde_capacity_projected_stop), next_attempt_at, last_tick_at,
  recent [{ at, action, ms, code }] }`. It holds ids, phases, counts and
  codes only. It is deliberately **not** in the owner client's allowlist
  yet; adding it (and any wording such as *Updating statistics…*) is a UI
  decision for whoever owns that screen, reviewed against the privacy guard.
  `lde_auto_configure` (turning processing on or off, with a confirmation
  phrase) is an owner/admin action and should stay out of Self.

## 14. Wrapped (LDE.7)

Self shows **Wrapped** under the hero when the flag is `shadow` or `lde`
([WRAPPED.md](WRAPPED.md)). It is a separate experience; Self's statistics
and the *Compare only* behaviour are unchanged. It reads `lde_wrapped` and
the coverage report through the owner client, bound to one projection, and
keeps them in memory only. It never presents Companion-only data as the
owner's complete history.

## 15. Not done

- LDE.6c adds a migration, a rollback and a verification check. LDE.6d
  adds a migration, a rollback, ops scripts and a verification check, all
  **not applied** and **not activated** in production.
- The flag stays `off` by default; concert features keep the snapshot.
- No import, no synchronisation activation, no public snapshot removal.
- No new key, credential, dependency or cost; no Paperworld change.
- No parity claim.
