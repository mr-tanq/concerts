# Private concert discovery cutover (P4 / independence phase 2)

## Phase 2a — candidate preview, not production activation

The existing automatic crawler runs in public GitHub Actions and writes personalized matches, explanations and caches to the public repository. Do not give that runner the owner's private affinity or credentials. Existing privacy guards stay unchanged.

Proposed no-new-service path: separate a neutral public source catalogue from private personalization in the owner's session. The existing Podiuminfo day cache includes *all* agenda candidates, not only matched artists; the concert detail cache is restricted by legacy matching. Festivalinfo monthly caches and official edition caches also need a neutral catalogue contract. Agenda titles are coarse evidence; they cannot be published as verified recommendations.

This phase provides a pure preview over the actual Podiuminfo day-cache shape and the existing owner-only affinity response shape. It ranks candidates in memory, rejects malformed or unsafe links, preserves exact normalized artist matching, marks stale/missing days and truncated artist coverage, and requires authoritative verification for every candidate. Synthetic tests only. It does not import the owner client, call an RPC, persist or render private data, change any workflow, or replace recommendations.

## Remaining activation gates

1. Build a neutral catalogue with authoritative verified event pages, country and lineup evidence for Podiuminfo, Festivalinfo and official sites. Benchmark all-source coverage, request volume, cache size and existing eight-hour cadence. Do not use private taste to select public catalogue records or verification jobs.
2. Review a narrowly scoped owner-session affinity read, with projection and session guards; reconcile the 500-artist RPC cap with the larger legacy library. No service credentials in the browser or GitHub Actions. No new public affinity data, logs, artifacts or recommendations.
3. Private in-memory ranking and shadow comparison; retain exact-match rules, existing score priorities, dismissals/plans, deduplication, stale/cancelled events and manual search. Design private storage for newly personalized decisions before allowing any GitHub-backed writes. Signed-out behavior must not reveal private results.
4. Owner review of coverage, latency, parity and on-device behavior. Verify complete real discovery runs; preserve the frozen legacy path until the owner approves cutover. Similar-artist replacement and snapshot removal remain separate.
5. If a neutral catalogue cannot achieve acceptable coverage within existing free resources, return to the owner with a measured alternative private runner design; do not silently create services or weaken privacy.

No schema change, production read, new credential, hosting change or paid dependency is approved by this preparatory PR. No claim that Phase 2 is live.

## Phase 2b — neutral catalogue pilot

The standalone collector reads the complete public day-index cache, verifies a bounded number of individual Podiuminfo pages using the existing parser and country evidence, and keeps independent neutral detail caches. Festivalinfo and official sources now have explicit opt-in neutral modes without artist filters. Output event fields are allowlisted; no personalization. Synthetic tests exercise all three adapters. Existing production workflows and discovery remain unchanged. The collector reports missing/stale days, deferred/failed details and source-specific counters; no claim of full coverage. A measured real-source benchmark, independent cache lifecycle, cancellation handling, cross-source deduplication and public catalogue publication design remain required before activation. No new credentials or owner data are involved.

## Phase 2c — bounded catalogue benchmark

The benchmark uses only the existing public day index and allowlisted public source pages. The default run is offline and counts the whole configured search horizon; --live samples at most 12 Podiuminfo, 8 Festivalinfo and 4 official requests, sequentially with 1.2 s spacing and no retry/redirect. A second pass is strictly offline, using only in-memory neutral caches. It emits aggregate counters, timings and serialized sizes, not event records or private data. The dedicated workflow is read-only, with no scheduled trigger or credentials. Source errors and rate limits are recorded; a green workflow means the benchmark ran, not that coverage is complete. The neutral pilot now accepts the configured 18-month horizon. Do not extrapolate a convenience sample into a verified full catalogue. The production crawler, snapshots, recommendations, database and cadence remain unchanged. Full cold verification and refresh strategy, deduplication and cancellation gates still require measured evidence.

## Phase 2d — incremental refresh pilot

Benchmark run 48815130421: 549 indexed days, 13,860 unique agenda candidates, 22 successful live HTTP requests (12 Podiuminfo, 8 Festivalinfo, 2 official), no reported rate limiting, 15 returned event records in 25.452 s; warm offline pass returned the same count in 3 ms, with 82 festival checks blocked by the sample cap. Full coverage is not established.

The 18-month index contains 768, 1400, 5200 and 6492 candidates in date bands <7, <30, <90 and beyond 90 days (UTC date distance from 2026-12-11). Pilot Podiuminfo detail TTLs of 1, 7, 30 and 90 days imply a static steady-state demand of about 405 refreshes per eight hours, excluding first verification, newly announced events, failures, festival work and index refreshes. This is a capacity estimate, not a measured operating cost.

The neutral collector now splits a bounded request budget between first checks and overdue refreshes, and returns separate neutral retry state with bounded backoff so failing candidates cannot monopolize every batch. A verified date contradiction suppresses the obsolete detail; transient errors keep evidence explicitly stale. No production persistence or workflow is introduced. TTLs are provisional, not cancellation guarantees; explicit cancellation evidence, cross-source deduplication, independent festival budgets, cold-start ramp, coverage and measured long-run capacity remain activation gates. Existing discovery stays unchanged.

## Owner-confirmed daily full scan policy

The owner chose one daily full discovery at 07:00 Europe/Amsterdam, superseding the eight-hour cadence. Scan the entire existing 18-month window and all existing sources daily, regardless of listening affinity at the neutral catalogue stage. Reuse unchanged verified details, recheck changed or expired evidence, and keep a visible backlog for deferred verification; never silently truncate the source index or call an incomplete run complete. Manual refresh stays available. This scheduling PR changes the existing snapshot-based discovery's cadence and forces Festivalinfo index/selected editions and official edition refreshes as well as the existing Podiuminfo day-index refresh. The neutral pilot is still inactive; private Vault ranking, change-aware neutral cache, full coverage and real daily runtime verification remain gates. GitHub's scheduler is timezone-aware but actual start times may be delayed.

## Vault-first application cleanup

Normal Self and weekly sections now show the private Vault or an unavailable state, never silently replace the owner's current statistics with the archived snapshot. Explicit diagnostic rollback/compare modes and frozen public files remain until the final privacy and discovery cutover. Support discovery and concert warm-up read the private in-memory view only, and clear private displayed counts on session changes. Missing artist counts from a truncated ranking are unknown, not zero. Historical import source identifiers, parsers and reconciliation are retained; user-facing labels use Imported history. Automatic and manual server-side taste discovery still need the frozen input until private catalogue ranking is verified. No paid similar-artist API is enabled.

## Phase 2e — real daily parallel catalogue

After the existing 07:00 local discovery completes, build and publish a separate, unpersonalized catalogue using its full day index, independent neutral caches and all configured source countries. No extra scheduled workflow or credentials. The provisional daily shadow limits are 2,000 Podiuminfo detail requests, 500 Festivalinfo requests and 12 official requests, with at least 1.2 s between requests, no retry/redirect and source stop on 403/429. All index dates are considered; unfinished details are reported, not silently counted as verified. This is intentionally not a complete cold-start verification. Reuse unchanged fresh details, invalidate when the agenda title changes, and cache explicit Podiuminfo cancellation headings. Festival/official indexes refresh each run. Publish only neutral cache and event records; existing recommendations and actions remain untouched. Daily runtime, coverage, backlog, freshness, cancellation and cross-source reconciliation need real-run review. No paid dependency. The existing job still uses the frozen signal until cutover.
