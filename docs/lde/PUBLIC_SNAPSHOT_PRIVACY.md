# Privacy migration strategy for the existing public listening snapshots (LDE.1a)

## The situation

This repository is **public**, and GitHub Pages serves `data/` to anyone.
GitHub Actions logs are public too. Two files publish listening data today:

| File | What it exposes | Producer | Consumers |
|---|---|---|---|
| `data/identity.json` | **12 recent plays with exact timestamps** (`recentTracks[].playedAt`); lifetime and monthly top artists, tracks and albums with counts; per-artist counts for about 9k artists; total scrobbles; the Last.fm username | `fetch-identity.yml` (every 8 h) | Self, Insights, Right Now, discovery (snapshot since PR #87) |
| `data/listening-timeseries.json` | Weekly per-artist play counts since 2008 (1,137 weeks, about 5.3k artists) | `fetch-listening-history.yml` (weekly) | Self timeline, Insights |

Since 1 December 2026 the Last.fm read methods need Pro, so both producers
fail with error 33. **Both files are effectively frozen**: `identity.json` at
2026-11-30T19:10:07Z, and the timeseries at 2026-11-30T15:57:31Z. Those
timestamps are the matching snapshot dates for every LDE reconciliation
(see ARCHITECTURE §A.6).

## Principles

1. **Do not make it worse.** No new per-play or derived-affinity data enters
   the repository, its Pages site, Actions logs or artifacts. This is enforced
   now (see below).
2. **Stop future publication before removing past publication.** Rewriting
   history in a public repository does not reach existing forks, clones, the
   Pages CDN, or third-party archives. It also breaks everyone's checkouts.
   The data already published is effectively public for good.
3. **Private data is served privately.** Once LDE holds the history, every
   personal view (Self, Insights, Wrapped) reads it through an owner session
   (Supabase Auth, LDE.1b RPCs), not from `data/`.
4. **Keep the app working at every step.** Each change is behind a flag and
   falls back to the snapshot.

## Enforcement already in place (LDE.1a)

`scripts/lde-privacy-guard.test.mjs` runs in the ordinary suite. It fails the
build when any of the following happens:
- `data/*.json` gains a per-play or personal field (`ts`, `ms_played`,
  `playedAt`, `ip_addr`, `conn_country`, `record_key`, `listen_evidence`,
  affinity scores, …) outside an explicit allowlist. The allowlist is today's
  `identity.json` `recentTracks[].playedAt`, capped at 50 entries, plus concert
  set times in `planned.json`;
- a provider export (`Streaming_History_*.json`, `endsong*.json`, Spotify zip),
  an LDE backup, or an import report is present anywhere in the tree;
- a workflow references an LDE history RPC or the private database
  credentials (`LDE_DATABASE_URL`, `LDE_BACKUP_PASSPHRASE`, service role key,
  database URL);
- `.gitignore` stops ignoring backups and exports.

Extending the allowlist is a deliberate privacy decision that must be made in
a reviewed PR.

## Staged plan

| Stage | When | Change | Owner decision |
|---|---|---|---|
| P0 | **done (LDE.1a)** | The guard freezes the exposure surface | — |
| P1 | Any time; independent of LDE | Stop publishing per-play timestamps: `fetch-identity` drops `recentTracks`, and Right Now hides "recent" when it is absent. Last.fm reads now need Pro, so the producer no longer runs successfully anyway. P1 makes that permanent rather than accidental | D1 |
| P2 | After LDE.3 (history imported) | Self, Insights and the timeline read LDE projections through an owner session, behind a flag, dual-run with parity checks (LDE.6). The public build shows a reduced, non-personal view when no session exists | D1, D2 |
| P3 | After P2 parity is accepted | Remove `listening-timeseries.json` and the per-artist count map from `data/`. Keep at most a coarse top-artist list, if the owner wants a public profile | D1 |
| P4 | With LDE.5 | Discovery's listening signal: keep the frozen public snapshot as the fallback. Any LDE-derived affinity used by discovery is computed and used **privately**, never committed. Running discovery itself off GitHub Actions is a separate design decision | D1, A.5 |
| P5 | Optional | History rewrite (`git filter-repo`), or making the repository private. A private repository with Pages needs a paid GitHub plan, which conflicts with "no new paid dependencies". A rewrite does not recall copies that already exist. **Not recommended**, unless a specific item must be scrubbed | Owner |

## Final cutover

The owner-approved cutover retires both scheduled/manual Last.fm snapshot workflows and their browser status polling. Existing public JSON remains frozen, byte-for-byte, as the fallback and discovery input. Self, Insights, and the timeline default to the owner-authenticated vault; signed-out users and unavailable sections retain the old snapshot, labeled with its date. Explicit `off` and `shadow` remain available. No private vault data is sent to GitHub. Historical publisher scripts and their synthetic tests are retained for reference, not scheduled or invoked in production. P3 and P4 (removing public snapshots and privately updating discovery affinity) are separate, not included. Earlier public copies cannot be recalled.

### Last.fm independence — phase 1

Automatic discovery and manual taste search no longer invoke Last.fm. The validated frozen snapshot remains the temporary input; its expected-owner check is retained. The API key is no longer needed by these discovery entry points. Similar-artist expansion is unavailable; existing similar-only recommendations retain the incomplete-expansion preservation policy. Private Vault affinity, complete history/coverage verification and eventual snapshot retirement are separate gates. Do not publish private listening data through GitHub. Historical importer/publisher code remains unscheduled for reference.
