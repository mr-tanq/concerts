# LDE.3c reviewed Last.fm + Companion release

## Scope and decision

The first production matcher is **m1-reviewed**. Last.fm is the historical
baseline; Companion captures new observations. Spotify historical import and
cross-source matching are optional later work, not a release prerequisite.
The Spotify playback connection is untouched. Global artist aliases and the
experimental recording-identity ledger remain compare-only; strict existing
Vault recording identities are sufficient for this release. The old
prototypes are not installed as production migrations.

Only explicitly reviewed Companion/Last.fm pairs can be consolidated. The
raw observations, source tracks, qualification q1 and measured duration
remain unchanged. The retained Companion listen has a two-source mask and
a role-2 Last.fm evidence link. Repeated listens and all other observations
remain separate. No automatic approvals, fuzzy matching or transitive
groups. The first release intentionally refuses cross-UTC-month pairs
rather than complicating the bounded existing monthly builder.

The private ledger supports up to 1,000 active pairs per owner. Exact
observation IDs survive a new build, unlike prototype snapshot-bound
events. The current build and its fingerprint must match at approval;
server eligibility is rechecked on every build. New conflicting neighbors
or changed exclusions leave the pair separate and increment
unapplied_reviewed_pairs. Revoking restores the separate rows. Pair and
owner deletion cascades remove associated ledger records. Only the
privileged local operator can list, approve, revoke or enable; no new
browser API role grants. The feature starts OFF for all owners, preserving
m0 fingerprints and metadata exactly. The existing staged auto processor
computes projections before activation and keeps the previous served
dataset until the atomic swap, including when returning from m1 to m0.

## Migration preparation, verification and deployment gates

The assembly workflow uses the official pinned Supabase CLI to create
the migration filename, then checks the exact generated SQL. If an
existing migration timestamp is ahead of the CLI clock, the newly created
file is moved to the next version after the last existing migration.
No credentials or real data enter the workflow. The migration must be
committed and its bytes compared to the generator **before merge**. Both
normal and LDE CI must pass with the final migration included. The new
suite exercises the real auto processor at small and current-history-scale
synthetic sizes, including continued uploads, invalidated pair,
revoke, disable and projection parity. The local environment does not
have PostgreSQL server or Supabase CLI; no local execution is claimed.

Production gates (owner explicitly authorizes each state-changing step):

1. Fresh encrypted backup with tested restore. Verify the deployed
   schema/migration history and current capacity. Require current m0/q1,
   complete p2 projection and idle automatic processing. If the schema
   differs from the baseline used by the generator, stop and investigate.
2. Apply only the reviewed matcher migration, leaving every owner
   disabled. Verify grants and RLS, unchanged active build/fingerprint,
   unchanged served statistics and existing phone/relay/Spotify behavior.
3. Privately list the eligible pairs from the current fresh active build:

       SELECT lde._reviewed_pair_list('<OWNER_UUID>'::uuid);

   Inspect actual candidate names and times privately. Review all available
   proposed matches and non-match examples; if fewer than the originally
   planned 50 of a class exist, explicitly document the limited sample and
   the owner's acceptance. A candidate is not an approval. Do not copy
   private listening history into GitHub, CI logs or a public file.
4. Approve only the exact reviewed IDs in one transaction using
   lde._reviewed_pair_approve_batch(owner, build_id, pairs_jsonb,
   'APPROVE REVIEWED LISTEN PAIR'). Each element must contain companion_id
   and lastfm_id (decimal strings); no automatic SELECT-all shortcut.
   If a new upload changed the active build, rerun the private review.
5. Separately approve enablement:

       SELECT lde._reviewed_matcher_enable('<OWNER_UUID>'::uuid,true,'CHANGE REVIEWED MATCHER');

   Keep the existing auto configuration and schedule; no new cron job.
   Observe progress and capacity through the existing status RPC, and
   confirm the active matcher changes to m1-reviewed only after a complete
   p2 run. Compare raw observation totals, reviewed_pairs, unapplied_reviewed_pairs,
   measured time, primary evidence, history, Self, Insights, Wrapped and
   affinity. Do not claim full reconciliation: other overlaps remain
   separate and cross_source_reconciled stays false. Daily per-source
   statistics attribute one play to its primary observation; raw source
   totals and source masks retain corroboration.
6. If anything is wrong, do not delete observations or change the
   Companion. Revoke a specific ledger ID with
   lde._reviewed_pair_revoke(owner,id,'REVOKE REVIEWED LISTEN PAIR'), or
   disable with lde._reviewed_matcher_enable(owner,false,'CHANGE REVIEWED MATCHER').
   The existing auto processor rebuilds m0 and p2 using blue-green staging
   before swapping. Verify the m0 version and conserved raw rows. Keep
   the private ledger for audit; a schema downgrade is not necessary.

No production migration, approval or activation is performed by this PR.
No Spotify import, new paid dependency, credential, or scheduler change.
