# Spotify 30-second listening policy — operator review

This release is an optional, explicitly reviewed extension of the existing
Deep Listening implementation. The SQL in
`supabase/ops/lde-listening-policy-v2.sql` is an operator deployment script,
not an automatically executed migration. Install it only after synthetic CI
and private rehearsal pass, and preserve it in the restore procedure.
Installation does not select the new qualifier or start a rebuild.

## Contract

- `q1` remains the default. `q2-spotify30` counts standalone Spotify
  music (including music video) with measured playback of at least 30,000 ms,
  even if a song was skipped or not finished. Under 30,000 ms is not counted;
  unknown duration remains indeterminate. Last.fm and Companion qualification,
  confirmed duplicate and privacy exclusions, and all evidence/matching rules
  remain unchanged.
- q1 is evaluated for the reviewed matcher and strict Spotify links **before**
  the final qualification is mapped to q2. No newly qualified play can become
  a newly accepted cross-source match just because of the counting policy.
- The active fingerprint includes the qualifier version. Every reader keeps
  serving the previous complete build/projection until the automatic staged
  rebuild swaps both. The capacity thresholds and admission logic are unchanged.
- The measured listening time includes measured partial playback, not merely
  counted plays. It is never replaced with an estimate.
- An optional all-time estimate is calculated once while storing track
  rollups. Only exact recording identities with at least three measured
  samples, no indeterminate or short observations, and Spotify/Companion
  evidence are eligible. Average measured time per recording multiplied by
  its unmeasured counted observations is a **partial estimate**, not track
  length or proof of time listened. The other unmeasured plays remain unknown.
  There are no fabricated per-play times, new per-play storage, or added
  ranking time. The owner UI shows measured time and the estimated subset
  separately; estimates are never an input to canonical counts, Wrapped,
  match decisions or rankings.

## Private rollout (separate approval required)

1. Complete CI, take and verify a fresh encrypted backup and rehearse
   installation, both rebuilds (enable and disable), and the restore in
   isolation. Verify deployed definitions are the reviewed Deep Listening
   baseline. Do not copy real data into tests or GitHub.
2. Check automatic processing is idle, no staging/rollback/import exists,
   and current and next staged generation fit the capacity budgets. Apply
   the operator SQL using the established private PostgreSQL connection.
   It changes no active rows and initially selects q1. A baseline mismatch
   aborts the transaction; do not modify patch anchors ad hoc.
3. During an idle period, after approving the operator's measured headroom,
   call as a database operator, for the verified owner UUID:
   `select lde._spotify_30s_configure('<owner>'::uuid,true,'CHANGE SPOTIFY 30S POLICY');`
   Allow normal automatic processing. Do not bypass an admission refusal.
4. Verify the served qualifier is q2-spotify30, the raw count, evidence link
   count and measured time did not change solely because of the policy,
   canonical qualification boundaries are correct, and all-time estimate
   coverage is explicit. Confirm a subsequent normal Companion update.
5. Roll back by calling the same private function with `false` and allowing
   normal staged processing. It selects q1 and the old definitions are
   preserved; rollback does not require deleting raw observations, changing
   thresholds or restoring an older backup over newer data. Disable this policy
   before disabling Deep Listening or the reviewed matcher. If a staged
   build cannot finish, retain the previous served pair and stop further
   writes while preparing isolated recovery. Keep the operator script in
   schema restoration/replay instructions (including after a pre-release
   backup). No production activation is implied by merging this PR.

Run `node --test scripts/lde/db/listening-policy-v2.test.mjs` with
`LDE_REQUIRE_PG=1` and a local supported PostgreSQL installation.
