# Deep Listening — data foundation (draft)

**Not approved for production.** This draft starts PR 1; it is not the finished implementation. No personal export, production-derived fixture, credentials or per-play values belong in this repository.

## Included in this draft

- Local Spotify parser preflight: counts, measured raw music duration, identity-size estimate, warning codes.
- Optional offline database size and existing canonical listen count.
- Existing conservative capacity model, explicitly **not** a measured peak or activation approval.
- Fail-closed CLI upload until the remaining production gates are implemented and reviewed.
- Synthetic unit tests and CLI regression assertions.

Run a dry run on the owner's device, outside the git working tree:

```sh
node scripts/lde/spotify-import.mjs <extracted-export-directory> \
  --current-mb <database-MiB> --existing-listens <canonical-count>
```

No network call is needed for this dry run. The report is private even though it contains aggregate counts only. No raw export or report should be committed.

## Finish in this same PR before merging

1. Inspect the deployed reviewed matcher and repository migrations. Preserve accepted Companion/Last.fm decisions and source evidence. Design Spotify reconciliation with recording identity, estimated start uncertainty, one-to-one assignment per source, ambiguous candidate review, and no loss of real repeat plays. Support a three-source cluster without duplicate time. Do not equate Spotify end time with Last.fm start time; do not broaden matching blindly. Preserve unknown duration as unknown.
2. Rehearse on an isolated PostgreSQL 17 database, with synthetic fixtures around 375,000 observations, overlapping and nonoverlapping sources, realistic identity cardinality, and the existing projections. Record actual storage before/after each phase, including import, build, staged projection, swap, cleanup and another regular update. Keep warning/stop/critical thresholds unchanged. The generic estimator is not proof of capacity.
3. Blue/green is required by the reviewed matcher and protects the currently served dataset. Do not switch to destructive replace or disable the matcher to make the import fit. Retain the old dataset until the new build and projections are validated and atomically swapped. If it does not fit, propose and benchmark a safe storage reduction; incremental copy-forward alone does not reduce peak storage.
4. Add an upload gate with verified backup attestation, fresh owner-scoped live capacity preflight (including staging/resume accounting), reviewed matcher readiness, bounded chunks, warnings review, retry/resume and batch rollback. Use the existing owner RPCs and private schema. Remove the draft's hard stop only when these gates are implemented. No manual rebuild racing automatic processing. No service-role key, relay secret, or public data export.
5. Tests: identical re-import; resume after interruption; same-source repeats; 2/3 source overlaps; ambiguous matches; offline/seek/pause; month/year boundaries; no invented duration; privacy/RLS; rollback and rebuilding without loss of later Companion observations; invariant/activation refusal; capacity stop; unchanged Mirror/relay/Companion and existing owner projections.

## Production gate (separate approval, after merge)

Verified fresh backup, exact real-file dry run on the owner's device, independent review of the test results and measured peak with margin, approved migration deployment, approved private import, validation of canonical statistics and another verified backup. No production operation as part of this PR.

PR 2 will enrich the existing Self, Artist, Wrapped, Story and Discover surfaces without new screens or a redesign. It depends on validated data, not merely a successful upload.
