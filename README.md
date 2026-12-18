# Listening Mirror

A personal music diary: what you're listening to right now, the concerts worth
going to next, and every night you've been to since 2001.

GitHub Pages serves the static PWA. GitHub Actions refresh public source
catalogues, caches and concert metadata; existing concert decisions and archive
records are JSON in `data/`. Supabase supplies the now-playing relay and the
private Listening Vault (LDE), including owner-only listening history, builds,
projections and similarity evidence. New personalized matches are ranked in the
authenticated browser, not in public Actions.

See the [current deployment status](docs/lde/ROADMAP.md) and
[architecture and runbooks](docs/lde/README.md). A merged SQL file is not a
production deployment.

## The app

The default Classic Mirror appearance has five tabs, built for a phone
(installable to the home screen as a PWA). The optional Ink & Strata appearance
uses Today / Live / Mirror / Self / Story and entity pages, on the same data and services.
Choose either in Settings; the Master Spec is a design reference, not a
statement that every planned feature is live.

| Tab | What it is |
|---|---|
| **Mirror** | What's playing now (Spotify Web, or Spotify / YouTube / YouTube Music / ambient radio via the Android companion), with synced lyrics and the ambient-recognition remote. |
| **Realm** | Your concerts and listening as a hand-drawn atlas — countries and cities that matter to you glow. |
| **Live** | *Deciding* — swipe on concerts discovered from your listening (right = going, left = pass, Later = skip for now). *Going* — your plan, filtered by **Tickets / Interested / All**, with list or calendar view, next-night countdown, timetables, warm-up setlists, TicketSwap and work-day badges. *Set aside* — everything you passed on, restorable. |
| **Self** | Who you are according to what you play: listening landscape over time, editorial moments, top artists. |
| **Archive** | Every concert since 2001: overview, milestones, on-this-day, search by artist / venue / city / year, and per-night sheets with setlist, who you actually saw, and notes. |

Explicit saved concert decisions, tickets, notes and "I went" use the existing
GitHub-backed concert records. A private recommendation's score, taste evidence
and listening history remain private; saving an event copies only its sanitized
source record. The GitHub Contents API uses a fine-grained token kept in the
browser's storage.

## Layout

```
index.html, css/, js/          the static app (no build step)
sw.js, manifest.webmanifest    PWA: home-screen install, always-fresh code, offline shell
data/archive.json              permanent concert history — the source of truth
data/planned.json              Going (with tickets, work arrangements, schedules)
data/recommendations.json      retained legacy recommendations / saved decisions
data/recommendation-history.json  what you passed on
data/neutral-concert-catalogue.json  verified neutral public events + coverage
data/identity.json, listening-timeseries.json  legacy snapshot / explicit rollback inputs
data/*-cache.json              source caches kept by the discovery jobs
scripts/                       everything the workflows run, plus *.test.mjs
android-companion/             Android app: media relay + ambient recognition → Mirror
android-app/                   minimal Android WebView wrapper around the site
supabase/migrations/, ops/      reviewed Vault migrations and operator SQL (not auto-applied)
supabase/migration.sql         historical one-time concert import, not relay schema
```

## Data sources

- **Listening Vault (LDE)** — your personal listening history and statistics. The private catalogue cutover is in place; no live Last.fm listening API reads.
- **Podiuminfo** — NL/BE concert agenda, scanned day by day.
- **Festivalinfo** and official festival sites — festival line-ups and artwork.
- **setlist.fm** — setlists for archive nights and warm-up setlists for Going.
- **TicketSwap** — resale availability for Going concerts.

Discovery is NL-first by design (`data/config.json`: home city, search
countries, radius, score weights). Adding another source means one adapter in
`scripts/sources/` returning the same concert shape.

## Workflows

| Workflow | When |
|---|---|
| Discover concerts | Manual invocation of the same neutral catalogue workflow |
| Discover concerts (daily deep refresh) | 07:00 Europe/Amsterdam daily — full source-index scan; manual trigger also available |
| Refresh concert schedules | every 30 min — timetables / set times for Going |
| Fetch artist origins | weekly |
| Listening history and projections | Companion uploads / approved imports → Supabase automatic processing, not public Actions |
| Fetch setlists | archive changes, daily or manual; protected publication |
| Fetch requested warm-up setlists | on request, daily or manual; protected publication |
| TicketSwap, Search a concert | on request or manual |
| Plan / Dismiss / Import concert | manual fallbacks for what the app does directly |
| Tests | PRs to main and qualifying code pushes — syntax check + full `scripts/*.test.mjs` |
| Build Android companion APK | on changes in `android-companion/`, or by hand |

### Secrets (Settings → Secrets and variables → Actions)

| Secret | Used for |
|---|---|
| `SETLISTFM_API_KEY` | setlists |
| `PARSE_API_KEY` | TicketSwap refresh |

## Local development

```sh
npm ci
node --test scripts/*.test.mjs      # full test suite
python3 -m http.server              # then open http://localhost:8000
```

### Discovery cutover (December 2026)

The 07:00 Europe/Amsterdam daily and manual discovery runs now refresh the neutral public concert catalogue only. New recommendations are ranked inside the authenticated Listening Vault session using LDE and its private similarity cache. Catalogue completeness and similarity evidence are separate: a partial, stale or unavailable source must not be presented as a verified empty result. Similarity refresh is scheduled but the packed-seed compatibility SQL (S6.2) is review-only until separately applied; see the [roadmap](docs/lde/ROADMAP.md). Existing saved decisions remain intact. Location-only personalised search uses verified Netherlands/Belgium catalogue coverage; explicit artist/festival searches remain available for other locations. Historical Last.fm snapshot files and legacy code are retained only for diagnostics/rollback, not active discovery.
