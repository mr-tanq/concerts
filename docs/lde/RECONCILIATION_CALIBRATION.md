# LDE.3c phase A — cross-source calibration (read-only)

This is the first step, not matcher m1. The existing active m0 build,
automatic processing, historical counts, original observations, decisions
and projections are unchanged. No migration or RPC is introduced.

## Candidate policy

Compare committed Companion music observations with committed Last.fm
music observations within the Last.fm time range, for one explicit owner.
Require the same strict recording identity (including version text), a
known estimated start and no explicit offline/private/skipped/excluded
flag. A broad 120-second window is used to measure ambiguity, not to
automatically match. Case folding already present in the vault may resolve
case-only artist variants; fuzzy names and different recordings are not
treated as identical.

A conservative candidate for owner review has a reciprocal unique pair
within the broad window, a start difference at most two seconds (and the
duration cap), a qualified Companion listen and a source-asserted Last.fm
listen in the active build. The provisional two-second threshold is a
hypothesis, not a calibrated matcher setting. Ambiguity, larger differences,
missing canonical qualifications and qualification conflicts stay in the
non-proposed sample. No same-source events are merged. A later matcher must
also account for provider IDs, version/work identity, overrides, and
Spotify overlap according to ARCHITECTURE.md §7.

The aggregate report contains counts and a time-difference histogram only.
The optional review report contains at most 50 proposed pairs and 50 other
candidate or unmatched cases, sampled deterministically from the current
inputs; ambiguous rows may share an observation. Neither report writes
anything. The report does not claim that every candidate is one real play,
or that a non-candidate is a genuine separate play.

## Private local runbook

Use the existing backup/restore runbook's verified SSL PostgreSQL
connection and hidden password prompt. Run on the owner's device, never
GitHub Actions. Node generates a SELECT; the database does the work.
The script requires an explicit owner UUID (retrieve it privately from
the existing owner state if there is exactly one owner; do not share it).
Set LDE_CALIBRATION_OWNER in the local shell. Do not copy real history,
review samples, credentials, or database URLs into GitHub.

Aggregate report:

```sh
node --input-type=module -e 'import {calibrationSql} from "./scripts/lde/reconciliation/calibration.mjs"; console.log("begin read only; "+calibrationSql(process.env.LDE_CALIBRATION_OWNER)+" commit;")' |
  psql "$LDE_DATABASE_URL" -X -w -qAt -v ON_ERROR_STOP=1
```

Private review (use a directory outside the git working tree):

```sh
umask 077
mkdir -p "$HOME/lm-private-review"
node --input-type=module -e 'import {calibrationSql} from "./scripts/lde/reconciliation/calibration.mjs"; console.log("begin read only; "+calibrationSql(process.env.LDE_CALIBRATION_OWNER,{review:true})+" commit;")' |
  psql "$LDE_DATABASE_URL" -X -w -qAt -v ON_ERROR_STOP=1 > "$HOME/lm-private-review/calibration.json"
```

If either command fails, do not interpret an empty or partial output as
evidence. The review file contains private titles and timestamps: keep it
local and encrypted at rest where possible. Do not upload to the public
repository, CI logs/artifacts or screenshots of private credentials.

## Activation gate

Review 50 proposed matches and 50 non-matches privately, or explicitly
record insufficient sample size and keep automatic matching inactive.
Confirm timestamp semantics and qualification conflicts before choosing T.
Spotify Extended History overlap needs its own calibration after import.
The next PR must implement versioned one-to-one matching, ambiguity review,
conservation, owner overrides, evidence provenance, rollback and capacity
checks; build and project in staging before atomically switching active
data. Require a fresh verified backup and owner approval before any
production migration or matcher activation. The Self cut-over remains off
(or compare-only). The current phase has no production writes.
