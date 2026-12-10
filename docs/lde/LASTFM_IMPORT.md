# LDE.3b: Last.fm historical import

The owner's Last.fm history goes into the private Listening Vault as source
`lastfm_export`. It is parsed locally (in Termux on the phone, or on any
computer with Node 18+), dry-run first, and uploaded only with the owner's
approval after a fresh verified backup. **The export never enters this
repository, CI or any log.** Every test here uses synthetic fixtures
(`scripts/lde/fixtures/lastfm-synthetic.mjs`, invented names, `*.example.invalid`
URLs).

| Part | File |
|---|---|
| Streaming parser (pure, no network) | `js/lde/lastfm-export-parser.js` |
| Capacity estimate (benchmark coefficients) | `js/lde/capacity-estimate.js` |
| Upload client (shared with LDE.2a; bounded, retried, resumable) | `js/lde/import-client.js` |
| Local CLI (dry run by default) | `scripts/lde/lastfm-import.mjs` |
| Tests | `scripts/lde/import/lastfm-parser.test.mjs`, `scripts/lde/import/lastfm-import-db.test.mjs` |

No migration is needed: the vault (LDE.1b) already accepts `lastfm_export`.

## 1. Input format

The ghan.nl exporter's JSON: a root **array of `user.getRecentTracks` pages**,
each `{ "track": [...], "@attr": { user, page, perPage, totalPages, total } }`
(a page wrapped in `recenttracks` is also accepted). Both the plain and the
`extended=1` form are read (`artist["#text"]` or `artist.name`). The file is
streamed with a byte-level JSON array splitter, so a 116 MB export is never
held as one string: a synthetic export of the owner's size (144,557 scrobbles,
723 pages, 116.6 MB) parses in about 4–5 s at a peak of about 215 MB RSS.

The verified characteristics of the real export (reported by the owner, not
measured here): 115.63 MB, 723 pages, 144,557 dated scrobbles, 335 undated
entries (all now playing), 29 potential duplicates, 28 Nov 2008 to
10 Dec 2026. JSON is the primary source; the CSV (144,551) is not used.

## 2. Semantics

| Field | Stored as |
|---|---|
| `date.uts` | `ts` exactly (second precision), `ts_basis = start`: Last.fm scrobbles the start time. No uncertainty is invented |
| artist, track, album | Exactly as exported: no trimming, case folding or Unicode normalisation. Three repairs PostgreSQL forces, each counted in `report.notes`: NUL removed (`nul_removed`), lone surrogate → U+FFFD (`unicode_repaired`), cut at 1,000 characters (`truncated`) |
| empty album | `null` (counted as `albumMissing`) |
| MusicBrainz ids | Validated UUIDs, kept in the observation's `uri` as `mbid:track=…;artist=…;album=…` (only the parts present; stored as `provider_uri`). Invalid ids are counted (`mbid_invalid`) and not stored |
| duration | **None.** Last.fm states no play duration: `ms_played` stays null, nothing is estimated. The vault qualifies these plays as `source_asserted` (counted, never timed) |
| empty artist or track | Kept, content `unknown` (counted in `records.unknownMetadata`) |
| now playing (`@attr.nowplaying`) | **Excluded** and counted (`entries.nowPlaying`); a now-playing entry carrying a date is counted separately |
| image, url, loved, streamable, `@attr.user` | Not imported. The user name is never written to the report or the manifest |

Times must lie between 2002-01-01 and now + 1 day; others are counted as
invalid (`invalidReasons`) and produce a warning.

**Record key.** `sha256(JSON[uts, artist, artist mbid, track, track mbid,
album, album mbid]) + "#" + n`, first 32 hex characters, where `n` numbers
identical records in order. The key does not depend on page size, page
order, the plain or extended form, images or URLs, so a re-export or a later,
overlapping export maps the same scrobble to the same key: the vault stores
it once.

## 3. Duplicates: kept, never silently dropped

A Last.fm account can legitimately hold two identical scrobbles (an exporter
page boundary repeat looks the same as a real repeat). The importer keeps
**every** record and reports:

- `identicalGroups` / `identicalExtraRecords`: same second, same names and ids;
- `pageBoundaryIdentical`: of those, the ones straddling two pages;
- `sameSecondOtherTrack`: two different tracks in the same second;
- `expectedDuplicateSuspects`: what the vault's build should flag.

The vault build flags the same recording from the same source within 30 s
as `duplicate_suspect`: it is **still counted**, and a review item asks the
owner to confirm (`duplicate_confirm`, excluded from then on) or dismiss it.
The owner's 29 potential duplicates should appear here.

## 4. Upload safety

- **Dry run by default**, with no network call at all.
- **Upload is gated**: `--upload` needs the owner's session token, a
  `--backup-verified` date (today or yesterday, UTC), and no warnings unless
  `--accept-warnings`. It refuses under `CI=true`, and refuses an export or
  report inside a git working tree.
- **Capacity**: before the first chunk the CLI reads `lde_capacity_status()`
  and re-estimates with the live size; it refuses when the projected peak
  reaches the stop threshold (350 MB). The server also refuses at stop.
- **Bounded and resumable**: chunks of 1,000; `--max-chunks n` sends at most
  n and leaves the batch staging; running the same command again continues.
  `lde_import_begin` is idempotent on the manifest hash, and only chunks the
  server reports missing are sent. Transient failures (network, 5xx, 429, 408)
  are retried with backoff; `lde_*` refusals are not.
- **Idempotent**: re-importing the same export adds nothing (`already`). A
  later export of the same account adds only the new scrobbles.
- **Rollback**: `lde_import_rollback` removes exactly one batch (LIFO per
  source). Companion observations are never touched; this is tested.
- **Rebuild**: with automatic processing (LDE.6d) on, it rebuilds and projects
  by itself after the quiet period, so the CLI does nothing more. Otherwise,
  pass `--rebuild --timezone Europe/Amsterdam` (or rebuild later).

## 5. Capacity on the Free plan

Estimated with the coefficients of [STORAGE_BENCHMARK.md](STORAGE_BENCHMARK.md)
(+15% margin) for a synthetic export of the owner's size: **about +83 MB once
served** (observations, identity, one build and its projection), plus about
**48 MB transient** at the blue/green rebuild peak. On a database of a few
hundred MB the verdict depends on the current size: run the dry run with
`--current-mb` (from `lde_capacity_status()` or `supabase/ops/capacity-check.sql`).
The thresholds are warn 300, stop 350, critical 425 and plan 500 MB
([CAPACITY.md](CAPACITY.md)). If the verdict is `warn` or `stop`, do not upload:
report the numbers.

## 6. Wrapped, Self and history

Last.fm plays count as plays in statistics, rankings, Listening History and
Wrapped, and as `source_asserted` in the qualification breakdown.
**Listening time is never derived from them**: Wrapped's time story appears
only for measured time (Spotify `ms_played`, Companion). Months with both
Last.fm and Companion plays are reported as overlapping
(`months_with_multiple_sources`), not reconciled; cross-source reconciliation
is LDE.3c. With `--declare-complete` the coverage is "complete, declared by
owner" for the export's date range, otherwise "unknown".

## 7. Termux: the real-data dry run

Nothing is uploaded and no network call is made. Only counts are printed.

```sh
# one time
pkg update && pkg install nodejs-lts git
termux-setup-storage                       # allow access to shared storage
git clone https://github.com/mr-tanq/concerts ~/concerts

# each time
cd ~/concerts && git fetch origin && git checkout <branch or main> && git pull
mkdir -p ~/lde-private && chmod 700 ~/lde-private
node --version                             # 18 or newer
node scripts/lde/lastfm-import.mjs ~/storage/downloads/<export>.json \
  --current-mb <database MB> \
  --report ~/lde-private/lastfm-dry-run.json
```

Keep the export **outside** `~/concerts` (the CLI refuses a file inside a
git working tree). `--current-mb` is optional: without it the report gives
the added size but no verdict. The summary goes to the terminal; the full
report JSON goes to `~/lde-private/lastfm-dry-run.json` (mode 600, counts
only, no names). Do not paste the report into an issue, PR or chat. The
counts in the summary are enough to compare.

Expected against the verified export:

| Summary line | Expected |
|---|---|
| pages | 723 (declared 723) |
| dated scrobbles | 144,557 |
| now playing (excluded) | 335 |
| invalid | 0 |
| duplicates: identical extra | about 29 (all kept) |
| range | 2008-11-28 .. 2026-12-10 |
| durations stated | 0 (none estimated) |
| warnings | none |

Any difference, or any warning, is reported before an upload is considered.

## 8. The upload (only after approval)

Not part of LDE.3b's delivery. When the owner approves:

1. Take and **verify** a fresh backup ([BACKUP_RESTORE.md](BACKUP_RESTORE.md)).
2. Re-run the dry run with `--current-mb` from `lde_capacity_status()`; the
   verdict must be `ok`.
3. In the same Termux shell, set `LDE_SUPABASE_URL`, `LDE_SUPABASE_API_KEY`
   (publishable key) and `LDE_ACCESS_TOKEN` (the owner's session token; never
   the service-role key). Do not put them in a file in the repository or in
   shell history you share.
4. `node scripts/lde/lastfm-import.mjs <export> --upload --backup-verified <YYYY-MM-DD> --max-chunks 20`
   and repeat until it reports `committed` (145 chunks in all). Add
   `--declare-complete` (to every run of the batch) only if the export is the complete history.
5. With automatic processing on, wait for it to rebuild and project;
   otherwise add `--rebuild --timezone Europe/Amsterdam`.
6. Check `lde_capacity_status()` and the review items (duplicate suspects).
