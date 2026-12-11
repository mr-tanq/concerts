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

## Phase B1 — isolated matcher reference core (proposed)

`scripts/lde/reconciliation/matcher-core.mjs` is an offline reference, not a
server matcher or migration. It accepts a single owner's synthetic/test
snapshot mapped to explicit fields (including strict trusted vault recording
identity, milliseconds, qualification and exclusion flags). Missing flag properties
fail closed (B2a distinguishes explicit null from missing properties). It compares Companion with Last.fm only, using the existing
120-second ambiguity window, reciprocal uniqueness, a provisional 2-second
proposal cap and the duration cap. Duplicate suspects stay separate. Spotify,
version/work equivalence and fuzzy names are not automatically paired.

No proposal is approved automatically. Explicit ordered approval/revocation
events are replayed into an evidence-membership preview, with deterministic
ordering, one-to-one pairing and observation conservation. Invalid or stale
approvals fail closed. Undo removes only the reviewed pair. This preview is
not a canonical build, a play count or a persistent audit log.

Tests in `scripts/lde/reconciliation/matcher-core.test.mjs` use synthetic
rows only and are included by the existing recursive LDE test workflow.

Remaining B2/server work: map committed owner-scoped vault observations and
trusted identity resolution (provider IDs, MBIDs, explicit overrides) to the
contract; implement a durable, fingerprint-bound decision ledger and
ambiguity review; define measured evidence priority and qualifier semantics;
calibrate Spotify separately and decide any multi-source group rules;
integrate versioned build/projection staging, rollback, capacity checks and
owner-scoped database invariants. Test synthetic database integration,
repeated imports, failure/resume, projection hashes and activation gates.
The existing m0, automatic processing, projections, Self and Wrapped remain
unchanged. No real review sample, production access, migration or activation
is part of B1. The Phase A owner-review gate remains mandatory.

## Phase B2a — read-only Vault integration and review binding (proposed)

`vault-review.mjs` generates one owner-scoped SELECT against committed music
observations and the current active m0/q1 build. The caller must use the
existing private PostgreSQL runbook, not the Data API, a browser or CI with
real data. Missing/stale builds and snapshots beyond 400,000 rows are refused;
candidate expansion is capped at one million examined edges. No partial
snapshot is accepted. IDs remain strings; no raw names or provider IDs leave
the database. The result still contains private listening timestamps and
identifiers and must never be published.

The adapter checks the current build fingerprint and binds the exact mapped
rows, owner, build identity and matcher version with SHA-256. A serializable
review ledger can replay explicit approvals and revocations only against
that exact snapshot. It is an in-memory/local serialization contract, not
a signed audit log or durable database ledger. Any changed input requires
a new review; no automatic rebase or approval. No real review ledger is
written by this PR.

B1's explicit false-only flag check prevented review of real Last.fm and
Companion rows (the source may not report skipped/offline/private-session
flags). Reference version v2 preserves explicit null as unknown, reports
unknown flags on candidates and still rejects explicit true or missing
properties for eligibility. Unknown is review-only; this does not establish
that an observation is non-private. Ineligible comparable neighbors still
block reciprocal uniqueness to prevent false unique pairs. The stricter
reference policy is not assumed to produce exactly Phase A's counts.

Synthetic PostgreSQL tests extend the existing calibration fixture with
actual imported Last.fm records and Companion uploads. They exercise owner
scope, current-build gating, replay, undo, unchanged database inputs and
stale ledger rejection after a new import and rebuild. No production query
or private-data export is performed by this PR.

Remaining: durable owner-authorized decisions in the Vault with deletion
and rollback semantics; identity resolution by provider IDs, MBIDs and
explicit overrides; server-side versioned canonical build and projection
staging, atomic activation, capacity/scale tests and Spotify calibration.
The production matcher remains m0 and all original activation gates apply.

## Phase B2b — private persistent review ledger rehearsal (proposed)

The SQL prototype lives at
`scripts/lde/reconciliation/review-ledger-prototype.sql`, **outside the
migration chain**. Only the throwaway PostgreSQL calibration test loads it.
It creates a private owner-scoped append-only event table, with explicit
approve/revoke events, sequence ordering, build and snapshot fingerprints,
and references to the original observations. Revocation does not rewrite
the original approval. Cascading observation deletion removes the associated
events, including revocations; deleting the auth user removes its events.
No names, titles, timestamps of plays or raw source payloads are duplicated.

`review-ledger-sql.mjs` generates local load/append statements. The trusted
local adapter validates candidate eligibility, snapshot hash, ordered replay
and event payload before generating a statement. The private invoker function
independently checks the current m0/q1 build fingerprint, owner and source
of committed observations, expected ledger revision, unique active pairing
and valid revocation. A revision conflict requires reloading the ledger
and current snapshot; never retry blindly or auto-rebase. The snapshot hash
is a stale-input guard, **not an authorization token**. The database function
does not independently recompute the full JS snapshot hash or the candidate
policy; it is not safe to expose as a client API. All API role table, sequence
and function grants are explicitly revoked; RLS is enabled. No public RPC,
browser integration, scheduled job, canonical build or projection consumer.

The rehearsal extends the existing synthetic import/Companion test with
reloaded decisions, undo, stale revision, foreign observations, role grants,
stale build refusal and deletion via actual import rollback. Old events can
remain as audit records when a new build is created but cannot be used with
the new snapshot; if either linked observation is deleted the associated
events are removed.

This is a persistence prototype, not a deployable migration. Remaining gates
include independent server-side candidate validation and owner authorization,
migration generation and rollback/rehearsal across the full deployment chain,
capacity and concurrent-transaction testing, durable identity decisions,
staged canonical build and projection integration, Spotify calibration,
private owner review and explicit production approval. Existing m0 remains
unchanged. No real ledger or production write is performed.

## Phase B2c — independent server validation rehearsal (proposed)

The isolated B2b SQL prototype now independently reconstructs the committed
owner snapshot and verifies its SHA-256 digest before accepting any event.
Reference v3 changes the fingerprint serialization to ordered primitive
arrays (not JSON object property order); v2 ledgers must not be replayed as
v3. The SQL uses the same fields, lexicographic ID order and integer
millisecond representation as the JS adapter. The digest is not an
authorization credential. The server refuses stale, oversized or fractional
millisecond snapshots rather than rounding. No production v2 ledger was
installed by these PRs.

Before approving, SQL independently checks strict recording identity,
source types, qualified/source-asserted status, exclusions and duplicate
flags, reciprocal uniqueness within 120 seconds (including ineligible
comparable neighbors), and the provisional 2-second/duration cap. Unknown
source flags remain unknown and require explicit review. The existing
Vault owner advisory lock is acquired before the owner-state row lock.
The private invoker helpers have no API grants and no public endpoint.

The synthetic regression fixture checks snapshot and hash parity, all
fixture candidate classifications, forged fingerprints, direct SQL attempts
to approve invalid candidates, grants and isolated rollback. The rollback
removes only the experimental table and its functions; it does not delete
observations or canonical listens. It is not a production rollback plan.

Still required: a normal generated migration and full deployment-chain
rehearsal, server-side owner authorization if an API is needed, scale
benchmarks (the current full-snapshot hash is deliberately unoptimized),
real concurrent-transaction tests and a policy for the global candidate
expansion cap (enforced in JS, not recomputed by the SQL pair check).
No production use is authorized. No real-data export, canonical write,
projection change or activation. The CLI and PostgreSQL are not available
in the current editing environment; CI is required to verify these tests.

## Phase B2d — scale and concurrent transaction rehearsal (proposed)

The existing LDE.5 scale test now installs the isolated review-ledger
prototype against the same 305,600 synthetic observations and current m0
build. It checks full music-observation coverage, SQL/JS digest parity,
zero automatic approvals, unchanged active build and successful isolated
rollback before resuming the projection tests. It records counts, elapsed
snapshot/hash/preview times and the empty ledger's storage overhead. SQL
calls have a 60-second timeout in this privileged local rehearsal, not an
8-second client API guarantee. No benchmark result is claimed until CI
finishes.

The calibration fixture also opens two independent PostgreSQL connections
over the test cluster's private Unix socket. Writer A holds the transaction
open; writer B must be observed waiting on the owner advisory lock in
pg_stat_activity before A commits. B must then fail with a revision
conflict, leaving exactly one new approval. Revocation restores the
initial preview. New approvals use the existing Vault capacity gate;
revocation is allowed under storage pressure. Both paths are tested with
a synthetic stop threshold.

The prototype remains outside the migration chain. No CLI-generated
migration, full deployment-chain rehearsal or production activation is
claimed. The editing environment has neither PostgreSQL server binaries
nor Supabase CLI; the existing isolated PostgreSQL CI is the verification
path. Remaining work includes migration generation, full deployment and
backup/rollback gates, server-side global candidate expansion parity,
append latency at scale, and durable identity/canonical/projection
integration. No private listening data is used.

## Consolidated package 1 — private identity and three-source calibration report

PR #129 also contains a local compare-only workflow, rather than a separate
PR for each remaining calibration component. It reads a consistent current
Vault snapshot and committed music source-track evidence in one SELECT. The
identity review uses the existing strict recording and artist normalized
keys, validated Spotify track IDs, Last.fm MusicBrainz IDs, and optional
explicit owner aliases (exact normalized keys only). Conflicting MBIDs,
different version/title keys, differing artist names and non-reciprocal
candidates are kept for review; no identity is silently merged or rewritten.

Spotify estimated starts are calibrated separately against Companion and
Last.fm, using a broad 120-second window only for measurement. Absolute
delta histograms, reciprocal uniqueness and ambiguity counts are reported;
offline or unknown-offline Spotify records do not become eligible pairs.
The existing Companion/Last.fm proposal categories are included. No
Spotify threshold has been accepted and no automatic approval occurs.

After CI passes and the owner approves a private read-only calibration,
run locally using the existing private database connection and owner UUID:

```sh
set -o pipefail
node scripts/lde/review-matcher.mjs --sql "$LDE_CALIBRATION_OWNER" |
  psql "$LDE_DATABASE_URL" -X -w -qAt -v ON_ERROR_STOP=1 |
  node scripts/lde/review-matcher.mjs --report "$LDE_CALIBRATION_OWNER"
```

The optional third argument to --report is a local private JSON file
containing an array of exact alias objects {"from":"old key","to":"new key"}.
Do not place that file or intermediate SQL JSON output in the repository.
The report only prints aggregates; names, raw provider IDs, observation
IDs and listening times do not appear in it. The SQL result itself is
private. Use no real data in CI. The existing active m0 build must be fresh;
the report refuses stale/oversized snapshots.

This is useful calibration and identity proposal infrastructure, not
identity persistence or a production matcher. Remaining gates are the
private owner sample review (50 matches and 50 non-matches), actual Spotify
calibration, durable identity decisions, migration generation and
deployment-chain rehearsal, server-side canonical integration and
projection activation. Existing m0 remains unchanged. No production query
has been executed by this PR.

## Consolidated package 2 — durable identity decisions and canonical rows

The isolated `canonical-review.sql` installs after
`review-ledger-prototype.sql` on a throwaway database. The private
`identity_review_events` table records explicit directed recording
approvals and append-only revocations. It is owner-scoped, RLS-enabled,
has no API grants and cascades on recording/owner deletion. The privileged
invoker uses the existing Vault owner lock, expected revision, explicit
confirmation and capacity gate for approvals. It binds the direction to a
server-generated evidence hash covering the committed source-track set,
strict title keys, artist keys and provider evidence. Different title
versions, conflicting MusicBrainz IDs, missing/foreign recordings, chains
and overlapping mappings are refused. This is a conservative recording
mapping, **not** a global artist alias or a general graph merge; at most
1,000 active mappings. New plays of the same source track preserve the
identity decision across rebuilds. Changes in source-track evidence
require revocation/re-review; no hidden rebase.

The private `_canonical_review_rows` function now derives real rows
with the same qualification, flags, time fields and source masks as the
existing m0 listens. It retains one primary observation and, only for a
currently approved Companion/Last.fm pair, includes the other observation
as corroborating evidence. It removes the corroborating row from the
candidate history, ORs source masks, retains Companion measured duration,
and refuses missing/duplicate/invalid evidence. Explicit approved identity
mappings change the candidate recording ID, not event membership or raw
source data. Identity mapping alone never removes a play. Excluded and
unresolved observations absent from m0 remain outside this candidate
dataset. Spotify observations remain independent pending calibration;
no transitive grouping or new pair inferred from an identity mapping.
Historical play approvals from a different snapshot are **not** reused
and are counted in the summary as stale; before activation, an explicit
re-review/rebase policy is required.

`_canonical_review_summary` returns the candidate count, represented
evidence count, reviewed pairs, qualification/exclusion counts, measured
time, recording count and deterministic digest, plus the stale play
approval count. Both the play-ledger and identity-ledger revisions must
match. A stale snapshot or stale identity is rejected. No active build
pointer, m0 rows, existing projection or source observations are changed.

The synthetic DB fixtures exercise real approved pair consolidation
(14 observations -> 13 candidate rows), evidence conservation, equal
measured duration, exact undo, identity remap without play loss, per-artist
count changes, new plays across rebuilds, stale evidence, conflict and
cross-owner rejection, role grants and owner deletion. The rollback removes
only these rehearsal objects and runs before the matcher-ledger rollback.
No real history is read or copied into CI.

This creates a usable **compare-only candidate history**, not a persisted
new active build or deployable migration. The existing production engine
still serves m0. Remaining gates: real private calibration/sample review,
Spotify event policy, stale play decision re-review, migration generation
and full-chain deployment rehearsal, bounded canonical build/projection
materialization with the existing atomic swap, and owner-approved
activation. No production query, credential, migration, paid dependency
or activation was made here. Local PostgreSQL and Supabase CLI are absent;
CI is the verification path for this change.

## Consolidated analytics integration — transactional rehearsal

`canonical-projection-rehearsal.sql` exercises the existing LDE.6d staged
projection engine against real canonical candidate rows, using its current
partition helpers, monthly/yearly/all-time calculations, rankings, Wrapped,
weekly validation and concert affinity. It does not duplicate the analytics
formulas. It creates a non-activatable, failed-status candidate build and
a temporary staged projection run inside one transaction, preserves
cross-source evidence and existing duplicate flags, checks observation
conservation and aggregate parity, then removes only the candidate
partitions/run and their audit records before returning an aggregate report.
No active build or served projection pointer is swapped. Exceptions roll
back the rehearsal. API roles cannot invoke the function.

This is deliberately limited to 10,000 synthetic candidate listens, with
existing and estimated capacity guards, fresh review revisions, no stale
play approvals, no in-progress builds/projections, and disabled/idle
automatic processing. It refuses to delete another unfinished run.
Regression fixtures compare the unchanged baseline, approved pair
consolidation, unchanged measured duration, weekly/Wrapped/affinity totals,
deterministic replay, revocation restoring baseline, and changed artist
and track rankings after reviewed recording mapping.

This is **not production deployment or activation**. The rehearsal is
single-transaction and not yet a resumable production build. No real data,
database access or credentials were used. Remaining requirements include
private calibration of actual overlaps, explicit Spotify policy and
handling of stale play approvals, a generated migration, full deployment
rehearsal, bounded resumable build and projection materialization,
source-provenance reporting (primary-source day totals differ from
multi-source evidence totals), capacity measurements on the full history,
and an explicitly approved atomic swap. No browser flags were changed.
The projection code still attributes daily source totals and album/time
to the primary observation; cross-source corroboration is represented
by evidence and source masks, not by extra plays.
