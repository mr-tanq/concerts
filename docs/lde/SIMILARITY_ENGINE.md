# Similarity Engine — provider validation

> **Current status:** see the [dated roadmap](ROADMAP.md). S6.1b is deployed
> and the diagnostic table exists. S6.2 is merged but **not applied** (18 December
> read-only function-body check). The deployed tick still reads the empty daily
> aggregate for the active packed build; green cron is not successful discovery.
> Earlier phase and deployment notes below are historical. Follow only the S6.2
> gates for its separately approved rollout.

Phase S1: no production changes. The existing complete Vault weekly projection is the source for private seed selection (top 100 all-time plus top 40 recent observed weeks within 90 days). Counts are not exported. The public fixture probe reads no Vault, user files, or credentials. Public examples are the four artists supplied for acceptance testing, not a seed list read from the owner. It validates exact name/ID matches and reports ambiguity, missing results, HTTP errors and actual target membership by provider. It does not imply the APIs will always find a requested artist. ListenBrainz radio returns related artists with recording popularity, not calibrated similarity scores. MusicBrainz is used for identity resolution, not fabricated genre-based matches. Deezer uses anonymous public catalogue endpoints and fails closed if unavailable. No unofficial access or bypass.

Run: node --test scripts/similarity-engine.test.mjs; node scripts/similarity-provider-probe.mjs. CI also runs a bounded live probe, no schedule or credentials. A green run means the probe completed, not that providers or target relationships succeeded. Inspect SIMILARITY_PROVIDER_PROBE before enabling providers. Ambiguous names (notably MONO) require a reviewed MBID/Deezer ID; no guessed first result.

Next gates: provider availability and CORS/private execution design; owner consent for artist-name queries sent externally; private persistence of verified graph with 30-day per-source expiry and failure preservation; combine with neutral catalogue, direct matches outrank similar, preserve existing Going/Set aside and archived history. No private seeds or graph in public Actions, no extra concert scraper, no production DB migration until reviewed. The 18-month NL/BE and festival policy remains unchanged. The spec's dates are leads for later catalogue matching; do not manufacture edges to pass a fixture.

## S2 — private cache contract and ranking preview

Read-only production schema inspection confirms lde.artists (owner_id, display_name, norm_key), lde.listens (build_id, recording_id, ts_start, qualification), lde.agg_daily_artist (build_id, artist_id, day_utc, plays_counted), and lde.owner_state. No need to create a scrobbles table or modify listens. The weekly projection remains the validated active-build source. A private table DDL **draft** in supabase/ops/similarity-cache-draft.sql is deliberately not a deployable migration; no data/API grants, RPCs or runtime writes. SQL review, database tests, owner access and backup/delete lifecycle are required before application. The pure cache contract keeps one successful response per seed and provider, expires evidence after 30 days, keeps good results on errors, and accepts verified empty responses. The optional ranking input joins fresh evidence with the existing neutral catalogue and eligible Vault listening index. Direct matches take priority, similar scores are capped below direct minimum (provisional), no uncalibrated strength bonus, exact names only. No UI, scheduler or production activation; existing calls pass no similarity entries. Reviewed public fixture MBIDs for MONO (Japanese post-rock band, https://musicbrainz.org/artist/ffe02aed-ef7e-4736-a186-c2f1dd55ce8d) and Ólafur Arnalds (https://musicbrainz.org/artist/6655955b-1c1e-4bcb-84e4-81bcd9efab30) avoid ambiguous searches during the public probe only. No manual target edges added. Acceptance still requires actual provider relationships and catalogue coverage. No direct private queries to external providers yet.

## S3a — durable store deployment candidate

The S2 draft is superseded by supabase/ops/similarity-cache-deploy.sql, an explicit transaction, not automatically applied by CI or by the migration harness. The Supabase CLI is unavailable in this environment; a versioned migration and production application remain separate approval gates. The owner-only RPCs reuse the existing private schema and pinned SECURITY DEFINER boundary, deriving the owner from auth.uid() rather than any client parameter. Cache keys reference actual owned artist IDs; foreign keys delete derived evidence when an artist or owner state is deleted. Existing encrypted schema backup includes the table. Maximum 400 rows per owner, 25 related artists per response, server-side 30-day freshness, capacity guard and owner lock. Only valid successful provider batches should be submitted by a future refresh client: the storage RPC itself cannot verify remote API truth. Failed/ambiguous results must not be submitted. No automatic provider calls, schedule, or production writes. Settings' existing private discovery preview now attempts a fresh read of the owner's cache through the reviewed read-only owner client; missing/unavailable RPC falls back to direct matches with an explicit notice. No public recommendation writes. Synthetic PostgreSQL tests load the deploy SQL, exercise cross-owner/role denial, no overwrite of fresh evidence, expiration, malformed batches, deletion cascade and rollback. Rollback removes only derived evidence and the two new RPCs. The next step is a private refresh runner with explicit artist-name disclosure consent and a real acceptance preview; do not put private taste in Actions. The deployment candidate must be reviewed alongside existing schema verification and backup before applying.

## S4 — unattended private refresh

S3 storage was applied separately; read-only production verification confirmed RLS, no anonymous/direct table access, and unchanged canonical listening row count. The new S4 deployment candidates run entirely inside the existing database and pg_cron, not the public crawler. Install the private HTTP transport and core SQL only after CI and review, verify the extension remains inaccessible to API roles, and smoke-test fixed public examples before activating the scheduler. No new API keys or services. Owner activation sends only selected artist names (or public provider IDs) to MusicBrainz, ListenBrainz and Deezer, never counts, history or owner identifiers. Top 100 all-time and top 40 in the last 90 UTC days from the active build. Each tick has six provider attempts, sequential requests spaced by at least 1.1 s, 6 s timeout, 30-day cache, 30-day ambiguity/missing-name cooldown, 24-hour provider failure/backoff. No guessed identities or relationships. A successful empty response is cacheable. The scheduler is initially disabled. Explicit enable/pause SQL included. CI uses synthetic active builds and stub transport; actual HTTP extension availability, provider behavior and acceptance preview remain live gates. Deciding cutover stays separate from the Settings preview until catalogue coverage and decision persistence are confirmed.

## S5 — private Deciding suggestions

Real production aggregate verification (2026-12-12): 22 cache responses, 300 relationships, 283 unique related names and 20 exact-name overlaps with the verified public NL/BE catalogue. The latter is not a count of final recommendations (ranking, dates, duplicates, existing decisions and geographic thresholds still apply). The catalogue is still incomplete. The new For you group in Deciding consumes the complete owner-session Vault weekly data, fresh similarity cache and verified neutral public events; it excludes existing decisions using the shared event identity helper. No external images or network queries using private matches. Pass/Bring back uses owner-only event-ID visibility in the new private table; no history or scores are stored there. Add to Deciding explicitly confirms public event persistence, copies only a neutral source event with a manual marker, and reuses the existing manual flow. No auto-booking or public affinity writes. The separate deployment SQL for private pass decisions requires CI and owner approval; until installed the group fails closed. Legacy deck/crawler remain for rollback until coverage and full cutover review. Private passes are tied to the source ID; a later independently listed equivalent event may require a new pass.

## S5.1 — unified Deciding deck (owner requested)

Replaces the separate For you section. A signed-in owner sees fresh private direct and similar suggestions inside the existing swipe deck, with existing Pass / Later / Interested. Ranking and explanation stay in memory; explicit Interested sends only the neutral public event record to the existing Going persistence, without score or seed. Pass and Bring back remain private and use existing S5 RPCs; private passes are displayed alongside existing Set aside records. No extra confirmation or intermediate Add to Deciding. Existing public decisions and cards retain priority, private duplicates are excluded, session changes clear private cards, and no external artwork is loaded for an unacted-on private suggestion. No SQL changes. Catalogue coverage and legacy crawler cutover remain separate.

## S6 — identity resolution (original deployment procedure)

**Why.** Checked read-only on 12 December 2026: most Deezer refresh attempts end
as *ambiguous*, because a Deezer name search often returns several artists with
exactly the requested name, and S4 never chooses between them. Similar artists
are therefore missing for many seeds.

**Rules** (`supabase/ops/similarity-identity-s6.sql`, function
`lde._similarity_resolve_deezer`). A Deezer search with one exact-name artist is
accepted as before (`unique`). With several, S6 decides only with evidence:

1. **MusicBrainz first.** If MusicBrainz knows exactly one artist with that exact
   name, S6 reads that artist's URL relationships (one extra read-only request,
   `musicbrainz.org/ws/2/artist/<id>?inc=url-rels`). If those verified links
   name exactly one of the Deezer candidates, that candidate is used
   (`musicbrainz`), even when it has fewer fans than the others.
2. **Fans only as support.** If MusicBrainz has no artist with that name, or one
   with no Deezer link at all, the most-followed candidate is used only when it
   has at least 1,000 fans **and** at least 20 times the fans of the next
   (`fan_dominance`). A missing fan count anywhere means no decision.
3. **Otherwise ambiguity stays.** Several MusicBrainz artists share the name;
   MusicBrainz links several candidates; or MusicBrainz links a Deezer artist
   that is not among the candidates (a contradiction, which fan counts never
   override). The attempt records why (`reason`) and waits the usual 30 days.

If MusicBrainz cannot be reached or asks us to slow down, nothing is decided:
the attempt is *failed* and retried after one day. A MusicBrainz pause (401,
403, 429, 503) also pauses the ListenBrainz source for a day, because both use
`musicbrainz.org`. Every cache row records how its identity was established
(`identity_evidence`: `unique`, `musicbrainz` or `fan_dominance`; empty for rows
written before S6).

**Limits kept.** Six attempts per tick, 1.1 s between requests, 6 s timeout,
provider pause on 401/403/429/503, 30-day cache and cooldowns, one-day backoff
after a failure, 400 cached rows, the capacity guard and the single tick lock.
New: at most 12 provider requests per tick, so one tick stays under about 15
seconds of network time. Only artist names and public provider IDs leave the
database, and the transport still has no credentials and the same three hosts.

**Re-evaluation.** Applying S6 makes every *ambiguous* Deezer attempt due again
(`reason = 's6_reevaluate'`). The normal tick works through them within the caps
above (about three names per tick, so roughly an hour for the backlog). Those
that stay ambiguous get a 30-day cooldown again. Cache rows that already exist
are never modified or re-fetched early; *not found* and *failed* attempts keep
their schedule.

**Direct matches never depend on similarity.** Before S6, the private Deciding
deck loaded similar artists together with everything else, so a failed
similarity read hid the direct matches too. The client now treats similar
artists as optional (`similarity: "unavailable"`) and still ranks direct matches
(`js/listening-data/private-concert-discovery.js`). Hidden suggestions still
fail closed, so a pass is never forgotten.

**Tests.** `scripts/lde/db/similarity-identity.test.mjs` (PostgreSQL, stubbed
transport, synthetic names): a less popular artist chosen by its MusicBrainz
link, a popular wrong match refused, an ambiguous MusicBrainz name, too-close
fan counts, unknown fans, provider failures and pauses, the request budget, the
untouched pre-S6 cache row, the re-evaluated attempt, privileges and the
rollback. `scripts/similarity-identity-s6-static.test.mjs` pins the transport
change to the one new stage. `scripts/private-discovery-resilience.test.mjs`
covers direct matches when similarity fails.

### Deployment (owner approval required)

1. Fresh encrypted backup (PRODUCTION_DEPLOYMENT.md). Optional: pause the
   refresh first with `similarity-refresh-pause.sql`.
2. Apply `supabase/ops/similarity-identity-s6-http.sql`, then
   `supabase/ops/similarity-identity-s6.sql`, each as one transaction, in this
   order.
3. Verify, read-only:

```sql
-- New functions exist, are private and keep a fixed search_path.
select p.proname, p.prosecdef, p.proconfig, p.proacl
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'lde' and p.proname in
  ('_similarity_fetch','_similarity_deezer_links','_similarity_resolve_deezer','similarity_refresh_tick');
-- Expect: prosecdef false, proconfig search_path=…, proacl {postgres=X/postgres}.
select has_function_privilege(r, 'lde.similarity_refresh_tick(integer)', 'execute')
from unnest(array['anon','authenticated','service_role']) r;   -- all false
-- New columns, existing cache rows unchanged (identity_evidence empty).
select identity_evidence, count(*) from lde.similarity_cache group by 1;
-- Ambiguous Deezer attempts are due again.
select state, reason, count(*) from lde.similarity_refresh_attempts group by 1, 2;
```

4. After the next ticks, check `cron.job_run_details` for
   `lde-similarity-refresh` (succeeded), the tick result (`requests` ≤ 12),
   and the counts above: `musicbrainz` and `fan_dominance` rows appear, and the
   *ambiguous* count falls. Then check the Deciding deck on the owner's phone.

### Rollback

`supabase/ops/similarity-identity-s6-rollback.sql`, one transaction: removes
only the cache rows S6 added (`musicbrainz`, `fan_dominance`), restores the S4
tick and the S4 transport exactly, drops the two new functions and the two new
columns. Earlier cache rows, hidden suggestions and listening data are not
touched. Attempts re-evaluated by S6 keep their schedule and are retried by
the S4 rules. To stop all refresh immediately instead, use
`similarity-refresh-pause.sql`.

## S6.1a — provider diagnostics (original deployment procedure)

S6 currently collapses transport errors into a generic failure and loses HTTP
status. This narrowly scoped first step records the latest response for each
allowlisted host, stage and outcome in the private
`lde.similarity_provider_diagnostics` table (at most 15 rows). Actual host
identification distinguishes MusicBrainz identity lookups from ListenBrainz
related lookups. Diagnostics contain only timestamp, status, a fixed error
category, elapsed milliseconds and a parsed Retry-After interval when present.
No artist names, IDs, response bodies, raw URLs, raw headers, owner IDs or raw
exception text are retained. The existing transport return contract, provider
allowlist, request cap, spacing and cooldown rules are preserved. No cron,
cache, scoring, listening-data or credential changes.

**Deployment:** after successful CI and owner approval, take a fresh verified
encrypted backup, pause similarity refresh, apply
`supabase/ops/similarity-provider-diagnostics-s6-1.sql` as one transaction, verify
permissions and that the table is empty, then resume while preserving all existing
pause and next-tick values. Do not clear a provider pause to test. Normal eligible
ticks will populate diagnostics; if needed, a single public test artist can be
used after the relevant provider cooldown expires, under the usual tick lock.
Do not retry in a loop. A failed diagnostic write must not interrupt refresh.

Read-only operator check:

```sql
select host,stage,outcome,http_status,category,elapsed_ms,retry_after_seconds,checked_at
from lde.similarity_provider_diagnostics
order by checked_at desc;
select count(*) <= 15 from lde.similarity_provider_diagnostics;
select has_table_privilege(r,'lde.similarity_provider_diagnostics','select'),
       has_function_privilege(r,'lde._similarity_fetch(text,text,text)','execute')
from unnest(array['anon','authenticated','service_role']) r;
```

All API privileges must be false. Rollback: pause refresh and apply
`supabase/ops/similarity-provider-diagnostics-s6-1-rollback.sql`; it restores the
exact S6 transport and drops only the diagnostic table. Resume with existing
cooldowns preserved. Update the production migration ledger only after verified
application. Tests use synthetic HTTP stubs and do not contact providers.
The actual failure reason remains unknown until a diagnostic result is available.
Error-specific cooldown changes (including enforcing provider Retry-After and
deferring rather than failing ambiguous candidates) are intentionally a separate,
reviewable follow-up, not part of this diagnostics-only change.

## S6.1b — adaptive provider backoff (original deployment procedure)

After S6.1a, replace the blanket 24-hour provider pause for new transient
failures with host-specific consecutive-failure tracking. Wait at least
5, 10, 20, 40, then 60 minutes; always honor a longer valid Retry-After.
401/403 retain a minimum 24-hour pause. No immediate retries, new endpoints,
credentials, parallel requests or changes to the S6 request budget and
spacing. Successful responses reset that host's streak. Existing shared
MusicBrainz/ListenBrainz config pause remains an additional conservative gate.
A provider outage defers an existing ambiguous attempt without replacing
its state or reason; unavailable evidence never establishes identity.
The normal tick can wake for future cooldowns without waiting 12 hours.

Deploy only after S6.1a, green CI, verified backup and owner approval,
under the existing global refresh lock. Apply
`supabase/ops/similarity-provider-backoff-s6-1.sql`. Existing cache,
attempts and configured pauses are not modified by the installation.
Do not reset an existing provider pause merely to accelerate the queue.
Verify private table and function permissions, unchanged cache and config,
and subsequent normal ticks. The table holds at most three rows, one
per allowlisted host. Rollback via
`supabase/ops/similarity-provider-backoff-s6-1-rollback.sql` restores the
S6 tick without deleting any listening data, cache, attempts or diagnostics.
No claim of restored provider availability until a live response succeeds.

## S6.2 — packed canonical seed compatibility (prepared; operator approval required)

Deep Listening stores the active build in `lde.listen_blocks` and intentionally
does not materialize `lde.agg_daily_artist` for packed builds. S6.1b's tick
still reads that legacy aggregate, so its successful cron invocation can
select no seeds despite a populated canonical build. The patch changes only
the totals CTE to read the private `lde._canonical` compatibility view for
both formats. It keeps qualified/source-asserted counts, duplicate/private
exclusions, the UTC recency cutoff, deterministic 100 all-time / 40 recent
selection, owner isolation, provider limits, cooldowns and cache semantics.
No extra table or materialized copy is needed.

Deployment is **not part of this PR or merge**. The two ops scripts are
transactional and fail closed on a different S6.1b function-body hash or a
busy refresh lock. They preserve the original function attributes and ACLs
and verify the resulting body. No provider requests or configuration changes
are made by either script.

Before applying:
1. Owner approval, fresh encrypted backup and verified restore on PG17.
2. Verify the actual function body, ACLs, `lde._canonical` compatibility
   view, active build and existing capacity guard/headroom. Rehearse on the
   private restore; compare seed totals and query time/temporary space to the
   old path, including a representative packed build. No history or reports
   may be copied into GitHub. Do not waive the capacity limits.
3. Apply `supabase/ops/similarity-packed-seeds.sql` as one transaction
   under the existing refresh lock; if busy, defer rather than retry in a
   loop. Do not clear any provider pause or force the next tick.
4. Verify function body, privileges, unchanged cache/config and the next
   naturally eligible tick's bounded result. Cron success alone is not
   evidence that seeds were processed.

Rollback: `supabase/ops/similarity-packed-seeds-rollback.sql` restores the
exact prior S6.1b function under the same lock, preserving cache, attempts,
cooldowns and listening history. If refresh must be stopped before rollback,
use the existing owner-approved pause procedure. No new migration, activation
of q2, credentials, schedule or paid service is introduced.
