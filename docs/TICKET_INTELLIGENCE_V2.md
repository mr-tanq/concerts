# Ticket Intelligence V2

## Repository audit

Baseline: `main` at `439bddff0bcc878817288a8b8caed23a9db11d01`. Listening Mirror is a static, mobile-first GitHub Pages PWA. The Live tab reads the recommendation deck and Going plan from repository JSON. TicketSwap is already mounted in Going cards and their concert sheets. The card creates a GitHub Contents API request in `data/ticketswap-requests.json` after a user action. An Actions worker checks the planned concert identity and writes `data/ticketswap.json`. The browser tracks the matching request ID through GitHub so it can display a result before Pages catches up.

Reuse `planned.json` for owned-ticket state and concert identity, the existing event matcher, the card's disclosure and text styles, the Contents API's SHA conflict handling, and the existing Pages snapshot. Discovery already has Last.fm affinity, a scored recommendation deck, location configuration, official festival sources, and venue and organizer links. The existing search adapters carry `ticketUrl`, `sourceUrl`, and sometimes `officialUrl`; several links lead to aggregators and need source verification. The audit found no dedicated Ticketmaster price adapter. Treat Ticketmaster as a future source when linked or otherwise available through an authorized integration.

The Supabase migration serves the Android media and now-playing relay through private data and RPCs. Keep that boundary intact for V2.1. New private ticket storage could eventually use a dedicated schema and scoped access after reviewing relay credentials and testing ownership controls. Paperworld's repository metadata and trusted test gate already establish a project boundary. Luna should read a Listening Mirror-owned projection in a later phase.

Current main has the repaired POST adapter and strict automatic matching with a human review path. PR #9 proposes a one-minute browser TTL and basic candidate filtering. Its refresh timestamp starts before the request completes, its promise can overwrite a newer result, the early-return on populated panels still prevents reopening from revalidating, and the duplicated matching heuristic omits venue and country conflicts. V2.1 incorporates the TTL and review filter through shared code, an in-flight promise that is independent of freshness, and a timestamp guard. PR #39 was closed after an external scraper repair. Preserve the active adapter.

Other risks include first-page bias, incomplete category coverage, a main-branch runtime that depends on successful GitHub writes, concurrent request commits, the discontinuity between observed credit balance and ledger initialization, and an offline service-worker fallback that can return an old successful snapshot. Use observation age in the UI even when transport succeeds. The current Actions concurrency group allows one running and one pending run and can replace pending runs. Refresh workers read current main at startup to pick up coalesced writes. The existing processing limit is three concerts per run. Unprocessed requests may require another manual trigger. Resolve durable queue draining before introducing scheduled monitoring.

## V2.1 behavior

- Keep existing user-triggered checks. A GET of the static snapshot is free. There is no new polling schedule. The existing browser only polls GitHub for the result of a manual check.
- Revalidate a reopened panel after 60 seconds. Concurrent cards share one snapshot fetch. Keep usable prior data on failure, surface the saved observation time, and reject older snapshots when a newer GitHub result has arrived. The service worker can serve an offline copy, whose observation time still applies.
- Resolve events using local date, artist billing, venue, city, country, and safe TicketSwap URLs. A user can confirm ambiguous artist billing when date, city and venue agree and the country is compatible. Never submit a selection to the provider directly from the browser. The worker repeats the policy against previously stored candidates and the current concert identity. Legacy confirmations without location evidence are re-resolved on the next paid check. Legacy automatic matches remain reusable for unchanged identity.
- Search can surface weak matches for diagnostics. Missing pagination metadata means completeness is unknown. A unique strong match in the returned page still follows the existing automatic selection policy. Event ID validation on the listings response and each listing guards against cross-event attribution.
- A complete empty page shows zero. An incomplete empty page shows zero in the checked listings. A missing or invalid response shows an unknown state or the last usable observation with a failure message. Deduplicate listings by ID before computing quantity. Omit invalid or non-EUR totals. The minimum with incomplete coverage or invalid prices is the lowest observed valid price.
- Successful availability advances `checkedAt`. Each attempt advances `lastAttemptAt`; failed attempts keep the last successful availability, price, coverage and timestamp for the same concert identity. A candidate that conflicts with a previously observed event must complete successfully before replacing its event association.
- Keep the existing version 1 snapshot readable. V2.1 stores only the existing compact summary, safe matching metadata and safe diagnostics. Raw listing bodies and seller data stay out of snapshots and logs.

## API adapters and activation

Use the existing Parse.bot scraper ID `4a34adf3-5a3c-4e01-ad98-1cc9204d5dbd`, server-side `PARSE_API_KEY`, and a bounded request timeout. The working adapter accepts direct JSON and the observed success envelope. GET appears in the supplied documentation. Keep POST for the two active endpoints. Verify a different method, any new endpoint, and ambiguous field units in a separately approved, minimal live contract check. The reported health indicator was 0/11 before the owner confirmed that search worked again. Fixtures represent documented or existing contracts and give no evidence of live behavior.

| Endpoint / cost | Request | Adapter, coverage and activation |
| --- | --- | --- |
| `search_events` / 1 | Required `query`; up to 20/page | Active POST. Use event ID, name, date, venue, city, country and safe URL. Read `page_info.hasNextPage` and `endCursor`; verify the cursor input before sending one. |
| `get_event_listings` / 1 | `event_id`, EUR, AVAILABLE; current limit 30, documented default 20/max 50. Documented `after`, RESERVED and SOLD | Active POST for first-page AVAILABLE. Validate event and status, IDs, counts and page metadata. Later retain category ID/title, safe listing URL, lot size, original/seller/final prices and converted-price provenance. A cursor advances coverage only for the same event/status/currency. |
| `get_event_type_market` / 1 | Type ID or URL; EUR; independent available/sold limits up to 100 and cursors | Deferred. Validate requested category and parent event; retain available/sold ticket counts, organizer display price, and independent listing samples. Attach currency, basis, listings counted and coverage to buyer floor/p10/p25/median/max and seller floor. |
| `get_market_batch` / 1 | EUR; array of type IDs/URLs; AVAILABLE_ONLY up to 10, FULL_MARKET up to 5; per-group limits up to 100 | Deferred. Verify JSON array encoding. Validate response IDs, `found`, parent event and per-item errors. An absent sold group in AVAILABLE_ONLY is expected. Preserve successful siblings of failed results. Reconcile requested/found/operations counts for diagnostics. |
| `get_event_demand` / 1 | `event_id`, EUR | Deferred. Preserve headline, intro, recently-sold text and raw price-level text alongside amount and conversion provenance. Record returned category eligibility, instant-sellable and update timestamp. The documented cap is 50 auto-buy enabled entrance categories. Extract counts only from unambiguous patterns. |
| `get_events_sold_sample` / 1 | 1–10 distinct event IDs, per-event objects with `id`/`after` when needed, 1–100 rows/event (default 25), EUR | Deferred. Validate event membership per result; retain pagination plus source coverage. Use to discover categories with no active listings and compute sampled SOLD medians. Neither a completed sale nor its timestamp is established by SOLD status. |

`list_events`, `get_trending_events`, `get_rising_events` (1 each), `get_historical_event_type_sold` (2), and `get_event_sold_bulk` (5) have no active adapter. Keep costs and supported request types allowlisted. Before enabling any adapter, add request and response contract fixtures with malformed, partial, wrong-currency and wrong-identity cases. Verify response envelope, method, units, status, pagination, reference IDs, and credit accounting before enabling live use.

## Data models

| Record | Fields and invariants |
| --- | --- |
| Concert match | Internal concert ID, identity tuple (artist/date/venue/city/country), source event ID, safe URL, title, location evidence, automatic/user-confirmed provenance. Re-resolve on changed identity. |
| Snapshot v1 | Version, publication time; entries keyed by concert ID with identity, event, status, request ID, last attempt, last success, last error, count, lowest buyer total in EUR cents and coverage. Search result status is distinct from market availability. |
| Listing observation | Provider event and type IDs, listing ID, verified URL, status, remaining quantity and lot size; original, seller and final buyer money, observed time and coverage. Dedupe within a sample. Avoid seller profile data. |
| Money | Integer minor amount, ISO currency, source field and conversion provenance. Unknown is null. Validate currency and units before conversion or comparison. Record service fees only as verified fields or the difference between comparable known seller and buyer totals on the same basis. |
| Category | Provider type ID, event ID, title, entrance/other/unknown, organizer display price, and explicit official category mapping when supported by evidence. Attendance, days, seating and access terms are part of equivalence. A missing type is unknown. |
| Market observation | Event/type, observation time, fetch status and sample boundaries; buyer floor, price range and median, SOLD sample median, quantities, face-value evidence, official offer reference and demand signals. Record sample size, coverage per group, currency and basis. A SOLD listing contributes at observation time only as part of a sample, never as a dated trade. |
| Official offer | Event, category, seller, official purchase and source URL, face amount, current base, fees and final amount, currency, availability state, evidence and verification time. Keep separate from both TicketSwap original and organizer price. Unknown fields stay null. |
| Watch | Authenticated owner, internal concert ID, quantity, category preference, maximum final buyer amount, alert types, state, next eligible check, and suspension reason. Past events and owned tickets are ineligible. |
| Alert | Watch ID, condition, qualifying offer fingerprint, eligibility transition, evidence, created time and delivery state. Persist dedupe keys and process via idempotent outbox. |
| Credit ledger v1 | UTC date to accounted usage, per-endpoint estimated/verified/accounted totals and count of unverified requests, nullable remaining budget before initialization, and backoff deadline. No API credentials or response bodies. |
| Opportunity | Event and category, evidence references, freshness, provenance, affinity, eligibility, scoring reasons, and optional savings. Computed from existing records. |

## Credit policy and operations

The supplied 194 is an initial configurable balance estimate. It has no assumed renewal. Before first approved operation reconcile it against the account display. Set repository variables `TICKETSWAP_INITIAL_CREDITS` (default 194), `TICKETSWAP_DAILY_LIMIT` (8), `TICKETSWAP_MONTHLY_LIMIT` (40), and `TICKETSWAP_CREDIT_RESERVE` (20). Zero daily or monthly limit suspends new requests. UTC caps and the rolling ledger balance must all permit the next debit. The monthly cap controls spending within a calendar month; changing months does not add balance. After initialization, changing the initial variable leaves the persisted balance intact. On a known top-up or outside debit, reconcile the ledger explicitly while both workflows are idle. Never initiate a top-up.

The live refresh and diagnostic use the same Actions concurrency group and latest main checkout. Before HTTP, the worker commits the estimated debit to the ledger on main. A failed write prevents the call. An interrupted run retains the debit at its estimate. A successful push is required for each charge; branch protection or a competing write can pause work. Current balance and daily usage are estimates wherever provider charges are unavailable. Verified charges reconcile the difference. Enable `TICKETSWAP_TRUST_CREDIT_HEADERS=true` only after verifying `X-Credits-Charged` and `X-Credits-Remaining` against the account. Remaining headers can lower the local balance. The ledger exposes aggregate operational counts in the existing GitHub data store. Supabase or a separate service is unnecessary for this phase.

Deduplicate identical endpoint/parameter requests, reuse successful responses for five minutes within a worker, and serialize distinct calls. Across workers reuse the shared availability snapshot and remembered event ID, with the existing per-concert manual cooldown and six-hour bulk refresh eligibility. Raw provider response caching across runs is deferred. A failed request has zero automatic retries, consumes its estimated debit absent verified reporting, and pauses further requests for at least one minute or the supported numeric `Retry-After` value up to an hour. HTTP 402 suspends the remaining budget. An outage, unknown price or partial response cannot trigger a paid retry loop. The diagnostic smoke workflow is manual and consumes the same budget.

For scheduled monitoring in a later phase, reuse resolved type IDs, try AVAILABLE_ONLY batches of up to ten, and reserve FULL_MARKET batches of up to five for high-interest or stale deep samples. Use sold samples to recover IDs where availability is empty. Keep the scheduler disabled until explicitly approved.

## Delivery and acceptance criteria

| Phase | Deliverable and acceptance |
| --- | --- |
| V2.1 Foundation | Offline regression suite proves transport/envelopes, URL and identity checks, candidate conflicts, malformed data, dedupe, partial/empty listings, unknown prices, currency mismatches, stale/racing snapshots, preserved last good data, and budget/cooldown safety. Existing cards still open and read saved results. Both live entry points share the spending guard. Draft PR review precedes any operational changes. |
| V2.2 Ticket Intelligence | Add contract-verified category adapters, request planning, observation storage and progressive disclosure for counts, price components, direct listing links, categories, ranges, medians and demand. Show sample coverage, missing fields and separate successful check time. Plot real observation history with gaps. A failed batch item cannot erase a successful sibling or fabricate zero. |
| V2.3 Official vs Resale | Verify independent official offer evidence from authorized Ticketmaster or primary venue/organizer sources, starting with concert links already available. Compare only equivalent ticket terms, currencies, available quantity and verified all-in prices at compatible freshness. Savings = official final minus resale final; percentage = savings divided by positive official final. Display Unknown or Not verified when the current offer is unresolved. Render separate Official Tickets and TicketSwap links. Include tests for inclusive fees, unknown fees, category mismatch, official sold out, URLs and stale evidence. |
| V2.4 Smart Ticket Watch | Add watch CRUD, category/quantity and final price preferences, availability and threshold transitions, price drops, last-minute opportunities and pause/resume. Automatically stop for owned and past events. Prototype cadence offline using proximity, interest, cache age and available budget; verify idempotent delivery across restarts and unchanged states. Scheduling requires explicit approval. Ticket purchases stay manual. |
| V2.5 Discover Deals | Start from scored upcoming recommendations and Going, affinity from Last.fm, and user location/radius filters. Reuse cached snapshots and cap the candidate shortlist before costing any enrichment. Rank musical relevance before generic popularity. Explain below-official, price dropping, limited supply and high demand with comparable samples, freshness and uncertainty. Use Insufficient data when evidence is missing. No additional paid AI dependency. |
| V2.6 Luna | Provide versioned read-only projections for watches, opportunities, verified comparisons, evidence and budget, with operation scopes, owner authorization, response timestamps and audit fields. Queue proposed priority changes for explicit review. Test access isolation, stale data and schema compatibility before Paperworld integration. Keep Listening Mirror the source of truth. |

Keep each phase separately reviewable. Test status and copy at narrow mobile widths and desktop, with keyboard navigation and assistive labels. Later-phase fixtures should cover many categories, independent cursors, batch partial failures, text-only demand variations, official fee and availability uncertainty, and duplicate notification delivery. Existing discovery and PWA regressions run in the repository's all-module syntax and Node test workflow. Live smoke tests require separate authorization.

### V2.2 availability and history increment

The existing budgeted `get_event_listings` check supplies the first market view without any additional provider calls. Snapshot v1 has two optional fields. `market` holds the number of active listings, EUR buyer floor/range/median (one price per unique active listing), grouped ticket types, and the lowest observed offer. Category rows use exact provider type IDs and an explicit unknown category when absent. A listing link requires a safe TicketSwap listing path. Stored links omit search and fragment values. This increment uses the same EUR integer Money representation as the existing buyer-total adapter; malformed or ambiguous components remain unknown. The buyer–seller difference uses two amounts from the same currency bundle and is labeled as a difference. An independently verified fee schedule requires its own evidence.

`marketHistory` holds the last 24 successful observations for the same concert identity and TicketSwap event. The prior saved availability snapshot can contribute its actual check timestamp and existing values. Unknown prices and zero-availability checks have no price bar. Partial checks are labeled as samples. Failed refreshes retain the last useful details without creating an observation. Older published snapshots continue to use the basic panel. The browser shows a price-drop observation only when both recent checks have explicit complete coverage and valid prices throughout. Individual categories or the set of listings can change between observations.

SOLD sampling, demand and type-market aggregates still await verified endpoint contracts and approval. This increment leaves those sources dormant and makes no completed-sale, demand, overall market coverage, or official availability claims.

### V2.3 official offer evidence

Official availability and price use a separate versioned snapshot, `data/official-ticket-offers.json`, keyed by planned concert identity. The comparison panel also recognizes existing official venue/organizer links and direct Ticketmaster event links. Aggregator links retain their existing UI and do not supply official prices. Official offers currently enter through a reviewable local import, rather than an automated checkout scraper. The import performs no network requests and makes no purchase.

After checking the official seller's current checkout for one ticket, run `node scripts/record-official-offer.mjs path/to/offer.json` from the repository root and review the JSON diff. Input keys are `concertId`, `seller`, `category`, `sourceUrl`, `purchaseUrl`, `verifiedAt` (ISO timestamp), `evidence` (short source note without customer or checkout session data), `quantity` (1), `availability` (`available`, `sold-out`, or `unknown`), `currency` (ISO code), and optional integer minor amounts `faceCents`, `baseCents`, `feesCents`, `finalCents`. Supply `feeInclusive: true` only with a verified all-in final amount, and leave unknown amounts null. An optional `resaleTypeId` requires `equivalenceEvidence` documenting matching event date, access, seating and ticket terms. The importer validates the ID against the same concert's TicketSwap snapshot, and stores the exact TicketSwap event ID. Use public event or offer URLs without cart tokens or personal data.

The browser compares only fresh, same-currency, available offers, with a maximum age of six hours for both sides. TicketSwap must show an explicitly single-ticket listing for the mapped category. Missing lot-size fields and older snapshots without a single-ticket buyer total cannot produce a savings figure. The label identifies sampled data or a single-ticket subset where relevant. Absolute savings and the percentage use the official final total as the reference. The UI displays the verified source, timestamp, and separate purchase links. TicketSwap-reported face value remains separate. The checked-in offer store starts empty because no official checkout evidence has been supplied.

### V2.3.1 official ticket providers

The on-demand collector checks one upcoming planned concert. It reuses direct official URLs and the official event pages already saved by concert schedule discovery. Dutch venue and organizer hosts are scoped by the existing publisher registry. Direct Dutch and Belgian Ticketmaster event URLs have a separate primary-ticket policy. A venue offer can link to a known Stager purchase page already recorded for the concert. Podiuminfo and Festivalinfo links remain discovery evidence and do not establish price or stock. No Cloudflare Worker sources, Wrangler configuration, or dedicated Ticketmaster feed were found in this repository. The collector has no Worker or paid API dependency.

Run `node scripts/refresh-official-tickets.mjs CONCERT_ID` for an offline source preview. Pass `--live` for a one-shot public check and local snapshot update. The GitHub workflow **Refresh official ticket offers** provides the same explicit dispatch, defaults to a preview and has no schedule or push trigger. The ordinary TicketSwap check does not trigger any official-page requests.

The structured-data provider matches one Event or MusicEvent by date, venue, city and billing, checks a supplied country and skips ambiguous matches. It reads named offers and explicit stock states. Aggregate prices, undated checkout evidence and ambiguous availability are not promoted to current offers. A plain structured price is displayed as a published price. Separate base and fees require explicit component labels. An all-in amount additionally requires an explicit inclusive total and single-ticket quantity, consistent currency and consistent known components. Ticketmaster collection only accepts explicitly named primary standard ticket offers. Unsupported pages keep official price or availability unknown. Use the manual import for unsupported checkout providers and fee evidence.

The optional `data/official-ticket-category-mappings.json` is an array of reviewed mappings. Each mapping supplies `concertId`, `identity` (the snapshot identity), `sourceUrl` (the canonical evidence URL), `offerKey` (the structured offer SKU), `category` (the exact official label), `resaleEventId`, `resaleTypeId`, and `equivalenceEvidence`. The collector automatically reapplies an exact mapping only when there is a unique matching official SKU and a category under the current matching TicketSwap event. An absent or stale mapping still allows displaying evidence and does not allow a savings comparison.

The collector obeys the publisher's robots policy and declines checks when it cannot verify permission. It allows only HTTPS requests to an approved publisher, with bounded same-publisher redirects, response size and timeout, and no authentication or repeated attempts. Identical in-process requests share one fetch. Persisted results last one hour, and temporary failures suppress new requests for 15 minutes. Publisher access and rate-limit responses pause the host for at least an hour and honor a longer `Retry-After`. Failed refreshes keep prior evidence with its original timestamp and suppress a current comparison. Automated evidence is stored separately from manual records and contains no raw HTML. The browser retains the existing six-hour freshness policy.

### V2.3.2 public validation and in-app checks

The 2026-11-26 audit found 13 of 101 upcoming planned concerts with URLs eligible for the collector. The current candidate hosts are TivoliVredenburg (3), Paradiso (2), 013 (2), Patronaat (2), and AFAS Live, MOJO, Muziekgieterij, Effenaar, Doornroosje and Ticketmaster NL (1 each). Counts include some concerts with multiple sources. Eligibility means that the app knows an approved event URL. It does not imply that stock, fees or a checkout price will be available.

The bounded live sample used the official reader with per-host robots checks and no account or checkout calls. The three accessible event pages were re-read once to inspect their public markup. The final adapter was also checked against those saved public responses. These are observations, not production offers.

| Publisher and sampled event | Live advertised price | Live availability | Fee evidence | Ticket categories |
| --- | --- | --- | --- | --- |
| TivoliVredenburg, MONO, 17 Feb 2027 | €34.50 | In stock in event structured data | Event page says service fees included. Fee amount and all-in price remain unknown. | Unstated. The separate U-pas offer was excluded. |
| Paradiso, Hermanos Gutiérrez, 13 Dec 2026 | €55.40 | Sold out in event structured data | The corresponding ticket block excludes a €4.50 monthly membership. No verified all-in total. | Unstated |
| Patronaat, Terror + Bane + Start Today + Peace of Mind, 2 Dec 2026 | €30.50 | Unknown. A purchase link alone cannot establish stock. | Unstated | Unstated |
| Ticketmaster NL, Moonspell + Iotunn + TodoMal, 18 Apr 2027 | Unknown | Unknown | Unknown | Unknown. Publisher access was unavailable, so the check stopped. |

Belgian Ticketmaster, named categories, explicit fee breakdowns, all-in single-ticket prices, and category mapping are covered by offline fixtures. They were not verified live in this sample. No Cloudflare account or authorized ticket Worker was connected. Repository history identified `c4484427` as an archive recovery from a legacy Worker seed. There is no tracked Worker runtime, authenticated endpoint or Wrangler configuration for this ticket flow.

**Check official tickets** lives inside Official vs Resale. It sends the planned concert's identity and a request UUID to `data/official-ticket-requests.json` using the existing GitHub Contents credentials and SHA conflict handling. A main-branch push touching that queue triggers the official-only workflow. The worker reads the latest main, validates upcoming planned identity, processes up to three recent requests, and records the acknowledgement and attempt timestamp alongside the offer snapshot. The browser waits for its acknowledgement through GitHub. This short-lived status check does not poll publishers. Unsupported sources and failures have explicit outcomes, and manual evidence remains visible. The existing manual workflow dispatch is still available and defaults to dry run. There is no recurring trigger and no Parse.bot call in this path.

### V2.4 Smart Ticket Watch

The Going view has a Watchlist, and each Going concert can be watched from its TicketSwap panel. Watching requires a separate, verified private GitHub repository. Preferences live in `data/ticket-watches.json` and private observations, scheduler estimates, lifecycle status and up to 12 recent notifications per watch in `data/ticket-watch-state.json`, both inside that private repository. See [Smart Ticket Watch readiness](TICKET_WATCH_READINESS.md). The Watchlist shows timestamps, saved observations and in-app alert history. It never purchases tickets or credits. A paused, past, owned or removed concert cannot enter a monitoring pass. A verified schedule end can stop same-day checks. Re-adding a removed watch starts a new watch and alert history.

A qualifying listing must explicitly supply the desired exact lot quantity, with an EUR final buyer amount where pricing is required. The limit is per ticket. Listings with unknown lot size and incomplete pages cannot prove absence. For confirmed availability, threshold and last-minute alerts, a positive observation can suffice even when results are partial. Price-drop alerts compare observations with complete relevant price coverage. Signals re-arm on definite transitions and are deduplicated by watch, event and observation. Last-minute means within two calendar days of the concert date. Observations can age out and failed checks retain the prior successful data. By default manual TicketSwap checks also evaluate matching watches from the saved snapshot with no extra provider traffic. Notifications are shown in the app.

The scheduler preview reports the estimated next pass, due watch count and protected credit reserve. The live scheduler and manual TicketSwap workflow share the serialized credit worker and durable ledger. The planner reuses event and category IDs, uses availability batches of up to ten types, and falls back to existing event listings for all-category or unresolved watches. Cadence adapts to concert proximity, preference specificity and spendable credits. Optional FULL_MARKET batches use at most five types. An explicit enrichment run can spend at most two additional credits on event SOLD sampling and demand after core work. SOLD listings are sampled observations, and demand text is preserved without inferred counts. Evidence is never treated as a verified transaction.

There is no scheduled trigger. The Smart Ticket Watch workflow defaults to a no-provider preview. A live dispatch also requires both repository flags `TICKETSWAP_WATCH_ENABLED` and `TICKETSWAP_WATCH_CONTRACTS_VERIFIED`. Repository budgets, remaining balance and reserve still apply. Preview from the checkout with `node scripts/run-ticket-watches.mjs`. Review the estimate before authorization. The new adapters use the documented GET transport with JSON query encoding for arrays; existing endpoints retain POST. New endpoint method, array encoding, envelopes, page shape, identity fields, exact lot counts, EUR price semantics and credit headers still need explicitly approved live validation. Until that validation succeeds, leave the contract and live flags unset.

### V2.4.2 unified Ticket Intelligence window

Going cards and concert sheets use one **Ticket Intelligence** action. A native dialog uses the application's existing Back stack, restores focus and scroll after dismissal, and expands to a full-screen mobile view. The window reuses the selected concert's artwork, both snapshot caches, the authenticated request controls and the private Watch store. Opening it reads stored evidence only. Official and TicketSwap refreshes are separate explicit actions with the existing queue and credit protection.

The hero shows observed buyer totals, advertised official prices, explicitly verified fees and source timestamps. Savings and percentages require the existing same-event, same-category, fresh, single-ticket all-in comparison. The buyer median and supply bars describe checked listings. SOLD medians describe sampled listings. Demand wording is retained, and only exact labeled counts are parsed. People and tickets are separate quantities. The private Watch runner retains available demand price-level fields from an already authorized response without adding requests. Insights use deterministic comparisons and actual observed changes.

The responsive canvas chart follows recorded dates, preserves gaps, and provides labeled touch and keyboard points plus an observation selector. History category filtering appears when a recorded point has a validated category association. Official history is limited to compatible, still-stored verified totals from one seller/category. The current store often retains only a single official observation. Aggregate resale history cannot be retroactively split by category.

The review gallery uses the real application with browser-intercepted snapshots and private GitHub responses. Every screenshot is labeled **OFFLINE FIXTURE**. No review prices, stock, notifications or dates are written into production snapshots. [Browser review and screenshots](ticket-intelligence-review/README.md)

### V2.4.3 direct official ticket intelligence

Stored Podiuminfo and Festivalinfo ticket links are intermediaries. Their robots policies disallow `/ticket/*`, so they are never followed. The official seller is resolved from the venue's own verified event page instead, with the existing schedule discovery, a seller registry (`js/ticket-links.js`) and the identity rules of the schedule parser. The result is cached on the concert's official record as `seller` and keyed by identity.

Provider adapters read the following, where published:

- 013, Doornroosje and AFAS Live: event-page prices.
- Paradiso and Parallel: event-record base price, service fee and stock.
- Ziggo Dome: categories and on-sale state from its public data.

Successful checks add to a per-concert price `history`. The dashboard shows seller, category, base price and fees separately. Advertised prices form their own chart series. "Official tickets" links only to a verified destination. All-in totals remain unverified, so savings comparisons are unchanged. Live results, blocked sources and limitations: [Direct official ticket audit](DIRECT_TICKET_AUDIT.md).


### Provider failure handling

TicketSwap data is fetched through Parse.bot, not Supabase. The worker preserves
the previous observation on a failed check, and the saved error includes the
HTTP status and sanitized upstream metadata when the provider supplies it.
An HTTP 503 alone does not establish whether Parse.bot or TicketSwap caused
the outage.

The serialized worker persists a conservative credit debit before each API
call. A provider failure now records a per-endpoint consecutive failure count
in the existing credit ledger (optional field, compatible with older ledgers).
Transient failures wait 5, 10, 20, 40, then at most 60 minutes by default.
429 uses a separate 1-minute initial exponential delay, capped at 60 minutes.
401/402/403 wait at least 24 hours; 402 also sets remaining credits to zero.
Both delta-seconds and HTTP-date Retry-After are supported, and a valid longer
provider delay is never shortened to the default cap. The shared cooldown
prevents spending on any endpoint during that interval. Successful requests
reset the streak of their own endpoint. Existing credit accounting, caps,
reserve, matching rules and previous results are unchanged.

No new automatic retries, schedules or paid calls are introduced. A check
during cooldown is rejected before the debit or network request. Tests use
mock transports only. Actual provider availability must be verified separately
through an authorized live check after cooldown.
