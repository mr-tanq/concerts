# Spotify Extended Streaming History import (LDE.2a)

Status: **implemented and tested with synthetic data only. Not activated.**
No historical import has been run against production. The first real run is
the LDE.3a gate in ROADMAP.md, done by the owner on their own device.

| Piece | Path |
|---|---|
| Parser (pure ES module; browser and Node) | `js/lde/spotify-extended-parser.js` |
| Import client (resumable; transport-agnostic) | `js/lde/import-client.js` |
| Private local interface (CLI; dry run by default) | `scripts/lde/spotify-import.mjs` |
| Test transport (isolated PostgreSQL) | `scripts/lde/import/psql-transport.mjs` |
| Tests | `scripts/lde/import/spotify-parser.test.mjs`, `scripts/lde/import/spotify-import-db.test.mjs` |

**The Last.fm parser is deliberately not written.** It waits for the real
export, so that its format is not guessed (LDE.2b).

## Input

These files come from the "Extended streaming history" download (Spotify
Privacy settings), extracted by the owner:
- `Streaming_History_Audio_*.json` and `Streaming_History_Video_*.json`;
- older exports: `endsong_*.json`, with the same fields.

The account-data `StreamingHistory_music_*.json` (`endTime`/`msPlayed`) is a
different, coarser format. It is reported as **unsupported** and is not
parsed. Spotify's "Read Me First" document in the download is authoritative.
Field meanings below follow it, plus Spotify's support pages. **Confirm them
against the owner's actual download before the LDE.3a import.**

## Field handling

| Source field | Kept as | Notes |
|---|---|---|
| `ts` | `ts`, `ts_basis = "end"` | UTC time the stream **ended**. Strict ISO-8601 with `Z`; calendar-invalid dates are rejected |
| `ms_played` | `ms_played` | A missing value stays `null`: never 0, never estimated |
| track / artist / album names, `spotify_track_uri` | `track`, `artist`, `album`, `uri` | Music. A row missing either name becomes `content = unknown` and is kept |
| `episode_*` / `audiobook_*` | `content = podcast` / `audiobook` (`video` for Video files) | Kept, but never counted as music |
| `reason_start` / `reason_end` | small integer codes (`trackdone` = 1, …) | An unknown string becomes code 0 and is counted in `notes.unmapped_reason`. The raw string is part of the record key |
| `skipped`, `shuffle`, `offline` | booleans, `null` when absent | Missing is not false |
| `offline_timestamp` | `offline_ts_raw`, **verbatim** | Its unit and meaning are unverified. Not used for timing |
| `incognito_mode` | `private_session` | **Excluded by default.** `--include-private` keeps such rows, flagged; the vault does not count them unless `count_private_sessions` is on |
| `platform` | coarse class (android, ios, desktop, web, device, other) | The raw string is dropped |
| `conn_country` | dropped; kept only with `--keep-country` | |
| `ip_addr*`, `user_agent_decrypted`, `username` | **dropped, always** | Never in rows, reports or logs (tested) |
| any other field | not kept | Reported **by name** with a count, never by value |

The vault derives `start_est = ts − ms_played`, flagged as an estimate
(`start_estimated`). Its uncertainty is recorded as **unknown** (null), online
and offline. `ms_played` counts audio played, so pauses, seeks and buffering
put the real start earlier by an amount that has not been measured. No fixed
bound (an earlier draft said ±2 s) is claimed until LDE.3 calibrates it on
real data.

## Idempotency without collapsing repeats

```
record_key = sha256( canonical(semantic fields) + "#" + occurrence_ordinal )[0:128 bits]
```

- The **canonical form** covers the semantic fields only: timestamp, ms,
  URIs, names, raw reason strings, flags, offline timestamp and private
  flag. Dropped personal fields are excluded, so keys never depend on them.
- The **occurrence ordinal** numbers identical canonical records within the
  file set. Two genuinely identical rows therefore keep two keys, while
  parsing the same files again, in any order or split, gives the same keys.
- Keys are computed **before** the private-session filter, so opting in later
  does not change any key.
- **Re-importing** the same files resumes or reuses the same batch (manifest
  hash), and nothing new is written.
- A **later export** that overlaps an earlier one inserts only the new plays.
  Every earlier play is recognised by its key; this is tested.
- An exact **duplicate file** in the selection is ignored and reported.
- Identical records found in **two different files** (for example, files from
  two exports mixed together) are kept and reported
  (`crossFileIdenticalRecords`). The vault then flags them as
  `duplicate_suspect` for the owner to decide. They are never suppressed
  automatically. **Import each export as its own batch.**

## Chunked, resumable upload

- Chunks hold at most 1,000 rows. Each chunk hash is `sha256(keys)`, which
  the server verifies.
- `importParsed` behaves as follows:
  - `lde_import_begin` is idempotent;
  - it sends only the chunks that `lde_import_status` reports as missing;
  - it checks capacity before starting and every 25 chunks;
  - it commits only when the batch is complete.
- If an import is interrupted at any point, running it again resumes it. The
  tests show that the final state equals an uninterrupted run, compared by
  listens hash.
- `rebuild()` runs the bounded build calls and activates the result.

## Dry-run report (counts only)

The dry run reports the following:
- files: accepted, duplicate, unsupported (with reasons), invalid JSON, empty;
- records:
  - totals;
  - invalid ones, by reason code;
  - private sessions excluded or included;
- content mix and per-year counts;
- offline counts, and the count with an offline timestamp present;
- missing `ms_played`, and missing metadata;
- platform classes;
- unknown field **names**, and which dropped personal fields were present;
- identical-record groups;
- date range and chunk count.

It never includes titles, artists or individual play times.

## Using it (owner, later, at the LDE.3a gate)

```sh
# 1. Dry run on your own computer. Nothing is sent anywhere.
node scripts/lde/spotify-import.mjs ~/private/spotify-export/ --report ~/private/spotify-dry-run.json
# 2. Upload with an OWNER SESSION token (not the service role, not a relay secret):
LDE_SUPABASE_URL=… LDE_SUPABASE_API_KEY=<publishable key> LDE_ACCESS_TOKEN=<owner JWT> \
  node scripts/lde/spotify-import.mjs ~/private/spotify-export/ --upload --rebuild
```

The CLI refuses three things:
- export files or reports inside any git working tree;
- uploads when `CI=true`;
- uploads without an owner session.

Getting an owner access token needs Supabase Auth sign-in for the owner
(LISTENING_VAULT.md, deployment step 5). A private importer page in the PWA
will reuse the same two modules; it is not part of this milestone.

## Tests (synthetic fixtures only)

| Area | Covered |
|---|---|
| Minimisation | No IP, user agent, username, raw platform or country in rows; country only on opt-in. **Server-side too:** a tampered client that adds a private-session row (without opt-in) or a field outside the minimised set is refused, and nothing is stored; a country sent without opt-in is dropped |
| Semantics | End-basis timestamp; missing `ms_played`, `skipped` and `shuffle` stay null; offline flag and timestamp kept verbatim; the parser never invents a start |
| Private sessions | Excluded by default; opt-in includes them, flagged; keys are stable across options; different options give a different batch |
| Classification | music, podcast, audiobook, video, unknown |
| Malformed records | not an object, missing or bad timestamp, calendar overflow, out of range, bad `ms_played`: reason codes only, no values |
| Unknown fields | Reported by name, values never kept |
| Repeats | Identical repeated rows get distinct keys; keys are independent of order and file split |
| Files | Duplicate files ignored; cross-file identical records reported; unsupported, invalid JSON and empty files reported |
| Chunks | ≤ 1,000 rows each; server-verifiable hash; stable manifest |
| Large dataset | 200,000 records parsed in about 11 s; keys unique |
| CLI | Dry run is the default; output is counts only; refuses repository paths and CI uploads; needs an owner session |
| End to end (isolated PostgreSQL) | Dry run makes no calls; an interrupted import resumes to the identical state; an interrupted rebuild resumes the same build from its next window; re-import is a no-op; an overlapping later export adds only new plays; stored rows are minimised and keep their semantics; private opt-in is flagged and not counted; capacity stop is honoured |
