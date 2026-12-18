# Private concert discovery cutover (P4 / independence phase 2)

> **Current status:** see the [dated roadmap](ROADMAP.md) and the last section,
> Owner-requested early cutover. The earlier phase descriptions below are
> historical. Public workflows now collect only neutral events; personalized
> ranking runs in the authenticated session. Incomplete catalogue coverage and
> missing similarity evidence are distinct, not verified empty results.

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

The full-library ranking preview uses the existing complete validated weekly series in owner-session memory rather than adding an affinity RPC or a 500-artist cap. It applies the existing minimum-play and location thresholds and approximate recent observed weekly plays, excludes stale and cancelled records, and deduplicates matching event identities. It is not exact score parity with the legacy signal. A Settings-only review compares the preview to the existing public recommendation set, without writing or exposing any private ranking. No actual recommendation cutover until full coverage, stale handling, source reconciliation and private decision persistence are verified. Neutral festival attempts are ordered by oldest attempt to avoid starvation; source network calls stop after a budget, rate limit, five consecutive errors or the 120-minute deadline.

## Independent daily source index (pre-cutover)

The first real catalogue run verified 2,000 of 13,958 Podiuminfo candidates; 11,958 remained unverified. Do not retire the transitional recommendation job on this evidence. The 07:00 Amsterdam workflow now starts with an independent full public day-index refresh (650 request cap; current horizon 549 days), publishes that index together with the neutral catalogue/cache, then runs the existing frozen-snapshot fallback with normal cache reuse. No Last.fm credentials or identity are read by the first job. A failed legacy job cannot block neutral publication. Podiuminfo index and detail requests share a host stop on 403/429; no attempt is made to evade rate limits. Empty unverified agendas retain existing entries. Festival/official detail work runs before the large Podiuminfo detail backlog. Budget-deferred checks no longer poison the detail retry state, and stale details are counted explicitly. This changes ordering, not the coverage gate: complete remains false until real runs establish full coverage and reconciliation. The fallback stays active temporarily; manual place-only search still uses the archived signal. No owner data enters Actions.

If neutral index refresh is incomplete or a transport request fails, do not immediately retry the same sites in the transitional legacy job: leave its existing saved recommendations untouched. The fallback runs only after a healthy neutral index/network pass. Network aggregates are included in public catalogue coverage for diagnosis. No automatic full cutover is implied.

## Owner-requested early cutover

Retire the live legacy snapshot discovery now rather than waiting for full cold-cache coverage. The daily and manual discovery workflows run only the independent public catalogue; no scheduled or manual discovery reads the frozen profile or uses Last.fm credentials. Existing recommendation JSON and Going / Set aside / Archive are preserved, with past recommendations excluded from the deck. The owner-session ranking drives new suggestions. Explicit artist and festival search remains worldwide as before. Location-only listening search now ranks the verified NL/BE catalogue privately in the browser, never posts seeds or results to GitHub or saves them in browser storage, and rejects other explicit countries with an artist-search alternative. A user-selected event can still be added using the existing sanitized manual record. Coverage is incomplete (11,958 Podiuminfo details pending in the last observed run); temporary missing recommendations and delayed refresh of pre-cutover saved festival lineups/artwork are accepted trade-offs. Historical scripts, data and source provenance remain for rollback/audit, not active discovery. The old artwork refresh is no longer run by discovery; the neutral catalogue itself carries verified event artwork. Full coverage and real UI checks still required.

## New announcements first: three request lanes

Owner decision, 18 December 2026. Context: High Parasite + Nailed To Obscurity (dB's, 11 April 2027, Podiuminfo 507879) and Gogol Bordello (TivoliVredenburg, 7 August 2027, 507689) were listed in the public day index for days, but stood at positions 1,201 and 4,504 of a first-check queue ordered only by concert date. New announcements are about 110 a day (0–220 measured between 12 and 18 December), 5–10% of the daily 2,000 Podiuminfo detail requests.

**First-seen record.** The neutral cache now stores, per listed Podiuminfo id, when it first appeared in the public day index (`firstSeen: {legacyAt, ids}`). Ids are pruned when they leave the index. It holds public ids and times only, never listening data. It starts once, from earlier stored day indexes: the index read before the run's refresh, plus the last 14 days of git history of `data/podiuminfo-day-cache.json` when available. Ids in the oldest snapshot form the legacy backlog. An id that appeared later keeps the time it was first stored, so announcements made just before the switch still count as new. Without history, the stored index alone is the baseline.

**Lanes** (`selectDue` in `scripts/lib/neutral-concert-catalogue.mjs`):

| Lane | What | Order | Share of the budget |
|---|---|---|---|
| fresh | never verified, first seen after the record began | oldest announcement first, then nearer date | up to 40%, served first |
| refresh | verified concerts due again; a verified concert whose agenda entry changed goes first | most overdue first (time since check / TTL) | at least 35% |
| backlog | never verified, listed when the record began | longest waiting, then date | at least 20% |

Each lane with work gets its share first (at least one request). What is left goes to fresh announcements first, then to whichever of refresh and backlog has waited longest. A fresh concert stays fresh until it is verified: waiting never demotes it. If more than about 900 arrive in one day, the rest come first the next day. The 2,000-request limit, 1.2 s spacing, host stop on 403/429, TTLs and the privacy model are unchanged.

**Report.** Catalogue coverage has `podiuminfo.queues`. For each lane it reports pending, selected and the oldest wait in hours, plus `newlySeen` and `firstSeenSince`.

**Dry run on real data (18 Dec, no network).** The first run would start the record at 5 December and find 621 unverified new announcements. They fit in one run together with every due refresh and 1,328 backlog checks. Gogol Bordello would be request 476 of 2,000 instead of position 4,504.

Tests: `scripts/catalogue-lanes.test.mjs`, which replays both real cases, the switch-over, the 72-hour carry-over, lane fairness, and publication plus private ranking.
