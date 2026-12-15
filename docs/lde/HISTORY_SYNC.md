# LDE.4b: Companion listening history synchronisation

**Status:** implemented and tested, **activation disabled**. The migration
`supabase/migrations/20261208090000_lde4b_device_history_ingest.sql` is
**prepared, not applied**. The Companion (1.6-sync-preview) contains the sync
engine, but the build-time switch `HistorySyncActivation.ACTIVATION_ALLOWED`
is `false`. In this state:
- the phone cannot pair, turn uploads on or upload;
- it schedules no job and makes no request.

No real listening history has been uploaded.

## 1. What it does

The LDE.4a recorder writes finished plays to an outbox on the phone. LDE.4b
moves those plays into the owner's Listening Vault (LDE.1b) as observations of
source `companion`. It moves them in batches, idempotently, and only with the
owner's consent.

```
recorder ──► outbox (SQLite, noBackupFilesDir)
               │  JobScheduler job: network + battery not low, about every 6 h
               ▼
        lde_device_upload (anon + device token)  ──►  lde.observations (source companion)
               ▲                                       lde.companion_observations
               │  per-item acks: accepted | duplicate | rejected
outbox: acked plays removed, rejected plays set aside, the rest retried
```

## 2. Credentials and pairing (isolated from the relay)

| | Relay | History (LDE.4b) |
|---|---|---|
| Table | `private.transport_devices` | `lde.ingest_devices` (capability `history_write` only) |
| Secret | Pasted by the owner; bcrypt hash | 256-bit token **generated on the phone**; the server stores only its SHA-256 |
| Phone storage | `DeviceSecretStore`, Keystore alias `lm_transport_write_secret` | `HistoryCredentialStore`, its own alias `lm_history_write_token`, its own file under `noBackupFilesDir/history` |
| RPCs | `publish_playback`, … | `lde_device_pair`, `lde_device_upload` |
| HTTP code | `RelayHttp` | `HistoryIngestClient` (HTTPS only, logs nothing) |

The two are not interchangeable: tests prove that a relay secret cannot
upload and that no relay function changed. A static test proves that the relay
code does not reference the history code.

**Pairing:**
1. The signed-in owner calls `lde_device_pairing_code(label)` and gets a
   one-time code, `XXXXX-XXXXX-XXXXX-XXXXX`:
   - Crockford base32, 100 random bits, from `gen_random_uuid()`, the server's
     strong random source;
   - valid for 10 minutes and used once;
   - one live code per owner;
   - only its hash is stored.
2. On the phone, the owner types the code. Case, spaces and dashes are ignored,
   and O, I and L read as 0, 1 and 1.
3. The phone generates its token and sends `lde_device_pair(code, sha256(token))`.
   The token itself is never sent during pairing.
4. The server creates the device, consumes the code and returns the device id.

**Limits:**
- at most 5 active devices per owner;
- every failed pairing gives the same error (`lde_pairing_invalid`);
- every failed upload authentication gives the same error
  (`lde_device_unauthorized`), whether the device is unknown, the token is
  wrong or malformed, or the device is revoked.

**Owner controls** (signed-in owner session only):

| Control | Effect |
|---|---|
| `lde_device_list()` | Devices, upload counts, last upload. No secrets |
| `lde_device_revoke(device)` | Stops that device at once. Deletes no data |
| `lde_device_ingest_set(true, 'ENABLE COMPANION HISTORY UPLOADS')` | The Vault-side switch. **Off by default**; without it every upload is refused (`lde_device_ingest_disabled`). Turning it off needs no confirmation. `lde_delete_all` resets it to off |
| `lde_device_delete_history('delete companion')` | Turns ingestion off, then deletes every Companion play (bounded; call until `done`). Other sources are kept |

## 3. Upload protocol

`lde_device_upload(device, token, plays)` takes 1–100 plays and at most
256 KiB. The phone keeps each request under 200 KB.

**Wire fields** (a closed list). Any other field makes the item `invalid`. A
unit test checks that the client and server lists are identical:

```
id (client_play_id, UUID), seq (device_seq), source, artist, track, album,
media_id, duration_ms (stated), played_ms, start_ms, end_ms, utc_offset_min,
end_reason, flags
```

**Not sent:**
- boot counts, monotonic clock values, positions, pause and seek counts;
- the Companion's own qualification, confidence and countable verdicts (the
  Vault recomputes these with q1);
- the package name, device identifiers and relay credentials.

**Per-item acknowledgements**, by position and id:

| Answer | Meaning | Phone |
|---|---|---|
| `accepted` | Stored now | Removes the play from the outbox |
| `duplicate` | Already stored (a retry) | Removes it |
| `rejected` + code (`invalid`, `out_of_range`, `source_not_allowed`) | Can never be stored | **Sets it aside:** kept on the phone and in the export, never resent, counted on screen |

**Request-level errors store nothing and acknowledge nothing.** These are
authentication, ingestion off, size, capacity (`lde_capacity_stop`) and a
rollback in progress. The phone keeps every play and retries later.

**Idempotency:**
- `record_key` is the 16 bytes of `client_play_id`, and
  `unique (owner, source, record_key)` already exists in LDE.1b;
- a resent batch, the same id twice in one request, and a play the recorder
  committed again after it was uploaded are all stored once.

**Mapping into the Vault:**

| Vault field | Value |
|---|---|
| `ts_basis` | `start` (the Companion observes the start) |
| `start_est` | `start_ms` |
| `ms_played` | `played_ms` |
| `private_session` | **NULL (unknown)**. Android cannot see Spotify private sessions; D3 still applies |
| `content` | `video` for YouTube plays whose artist is not resolved (flag 128), so they are stored but never counted as music (D4); `music` otherwise |
| `lde.companion_observations` | Device, `device_seq`, app, end time, UTC offset, end reason, flags |

Each upload with new plays is one committed `import_batch` (source
`companion`, `ingest_device_id` set). The next rebuild includes it.
`lde_import_rollback` (newest first) and the deletes work as for imports.

**LDE.1b fix included:** the index `import_batches_one_staging` also covered
`rolling_back`. Because of that, `lde_delete_source` and `lde_delete_all`
failed with a unique violation whenever a source had two or more committed
batches. Companion uploads always create several. The index now covers
`staging` only. `lde_import_begin` still refuses to start while a batch of
its source is rolling back (its own check). This is regression-tested.

## 4. Offline outbox and resumable synchronisation

**Rules on the phone** (`SyncRunner`):
- **Ack before delete:** a play leaves the outbox only after the Vault
  acknowledged that play by position and id. An answer that does not match
  the batch exactly removes nothing. That covers a missing, extra, reordered
  or wrong-id ack, or an accepted ack without an id. The batch is simply sent
  again later, and the Vault answers `duplicate`.
- **Lost responses:** if the server stored a batch but the answer was lost,
  nothing is removed. The retry is acknowledged as `duplicate`, and nothing is
  stored twice (tested).
- **Local failures:** if acknowledging locally fails, nothing is lost. The
  next run gets `duplicate` and removes the plays.
- **Bounded runs:** a run sends at most 10 requests (1,000 plays). A larger
  backlog continues 15 minutes later, so one job never runs for minutes.
- **Stopping:** the system can stop the job, for example when the battery
  becomes low. The run ends between batches, never in the middle of applying
  acknowledgements.
- **Resuming:** the outbox *is* the resume state: whatever has not been
  acknowledged is sent again. Pages are read by `device_seq`, so memory stays
  flat.
- **Concurrent recording:** plays recorded during an upload simply wait for
  the next run.
- **Revalidated before every batch:** the run re-checks a gate from fresh
  state before reading each page and again right before sending it. The gate
  covers activation, consent (uploads switched off meanwhile), the pairing
  (still paired with the same key the run started with: unpairing or pairing
  again ends the old run), and a pending delete (the durable marker, plus the
  outbox's delete generation, which changes on every delete-all). A closed
  gate ends the run as `blocked_<reason>` between batches. An answer already
  received is still applied, because the Vault has those plays. Pausing and
  unpairing also cancel the job, which stops a run in progress.
- **Status races:** status updates are serialised. A refusal of a key the
  phone no longer holds (unpaired or re-paired during the run) does not mark
  the current key as refused.

## 5. Scheduling and battery

| Rule | How |
|---|---|
| Native scheduler only | One `JobScheduler` job (`HistorySyncJobService`, id 4402). No WorkManager dependency, no wake lock, no alarm (static test) |
| 6-hour interval | The next job's minimum latency is 6 h after the last success. If the clock moved, it waits at most one interval |
| Sooner when needed | 200 or more plays waiting: no latency. Budget used up: 15 minutes |
| Empty outbox: nothing | `SyncPlanner.plan` returns no job when nothing is pending, so the job is cancelled. With no job there is no wake-up and no request. A run that finds the outbox empty sends nothing (tested) |
| New plays | The recorder calls `HistorySync.nudge` only when its count of stored plays grows. With activation off, `nudge` returns at once. When active, `SyncPlanner.onNewPlays` decides: plan a job if none exists; move a job waiting for its 6-hour slot forward once 200 plays are waiting (at most one re-plan per crossing); otherwise nothing. It never replaces a job that is due soon (expedited or continuing), a job in failure backoff (that would reset the backoff), or a running job. The outbox is counted only near the threshold, from an in-memory estimate |
| Job lifecycle | `SyncJobLifecycle` (pure, unit-tested): each start is its own execution with its own stop flag; at most one upload run at a time; each execution ends exactly once, either with one `jobFinished` and a re-plan, or stopped by the system with neither; a stop for an unknown or finished execution answers `false`. A re-plan never replaces a running job; a pause or unpair cancels it |
| Network | `NETWORK_TYPE_ANY`, or `UNMETERED` if the owner chose "Wi-Fi only" |
| Low battery | `setRequiresBatteryNotLow(true)`: the job neither starts nor continues while the battery is low; `onStopJob` ends it between batches |
| Retries | A transient failure returns `jobFinished(needsReschedule = true)`. The system then retries with exponential backoff from 30 minutes (capped by Android at 5 h). There is never a loop in the app |
| Owner paused ingestion | No backoff spam: the next regular run |
| Token refused | Stops completely until the phone is paired again |
| Reboots | `setPersisted(true)` (needs `RECEIVE_BOOT_COMPLETED`, no runtime prompt) |
| Network cost | One HTTPS request per 100 plays, keep-alive, every 6 h inside Doze maintenance windows. With about 20–50 plays a day, about one request every 6 h |

## 6. Consent, privacy and status

- **Separate consent:** uploading has its own notice (`SyncDisclosure`, v1),
  separate from the recorder's. It covers:
  - what is sent and what is not;
  - that private sessions cannot be detected;
  - that only the owner can read the Vault;
  - the 6-hour batching and the battery rule;
  - that a play leaves the phone only after confirmation;
  - how to stop, unpair and delete;
  - that deleting on the phone does not delete what was already uploaded.

  Consent counts only for the current notice version.
- **Phone controls** (`HistorySyncActivity`, not exported):
  - turn uploads on (the notice, then "Turn on") or off;
  - pair;
  - unpair, which forgets the key and deletes its Keystore entry. This is
    always available, even with activation off;
  - Wi-Fi only;
  - "upload now", which still waits for the battery and network constraints.
- **Vault controls:** revoke a device, ingestion on or off, delete Companion
  history, delete everything.
- **Status shown:**
  - activation;
  - uploads on or off;
  - paired, and whether the key was refused;
  - plays waiting;
  - plays not accepted;
  - last successful upload;
  - last attempt and its result code;
  - totals;
  - what is blocking.

  Settings and status are small files under `noBackupFilesDir/history`,
  never backed up. A setting that cannot be read is treated as off.
- **Nothing is uploaded while a delete is pending.** If the owner asked to
  delete the phone's history and storage has not confirmed it yet, uploads
  are blocked (`DELETE_PENDING`). A running upload also stops before its next
  batch.
- **Logs** carry outcome codes and counts only (static test). The token's
  `toString` is redacted.
- **Server messages:** errors and acks carry codes, never values. Audit rows
  hold counts only.

## 7. Provider policy review for cloud storage

> A reasoned reading for a personal, non-commercial, single-user tool. It is
> not legal advice. It extends the local-recording review in
> [COMPANION_RECORDER.md §4](COMPANION_RECORDER.md#4-provider-policy-review)
> and uses the same sources. They were not re-fetched for this review, so
> re-check them before activation.

LDE.4b changes one thing: a copy of the owner's own plays is stored in the
owner's own Supabase project (the Listening Vault), readable only by the
owner. Nothing is shared with third parties, nothing is published, and no
provider API is used.

| Source | Relevant terms | Cloud storage conclusion |
|---|---|---|
| Spotify (`spotify_android`) | The Spotify Developer Policy governs the Spotify Platform (Web API, SDKs). It prohibits transferring Spotify data to third parties and building user profiles, and requires easy deletion. The Companion does not use the Platform: it reads Android's media session | **Allowed for owner-only storage.** The data is the owner's own listening, kept in the owner's own database, deletable at any time (`lde_device_delete_history`, `lde_delete_all`), and never shared. If the Vault ever became multi-user or shared, that would need a new review (LDE.8) |
| YouTube Music (`youtube_music_android`) | The YouTube Terms of Service prohibit automated access and collecting other users' data; they allow personal, non-commercial use | **Allowed for owner-only storage.** The service is not accessed. The data is the owner's own playback |
| YouTube (`youtube_android`) | As above | **Allowed**, with D4 enforced on the server: unresolved artists are stored as `video` and never counted |
| Other media apps (`android_media`) | Unknown | **Not reviewed: never uploaded.** `CloudPolicy` on the phone sets such plays aside without sending them, and the server refuses them too (`source_not_allowed`). They are not recorded in 4a anyway |
| Ambient recognitions (`ambient_android`) | An unofficial endpoint; its terms do not cover storing results | **Allowed for owner-only storage since LDE.4c, by owner decision (15 December 2026).** Only artist, title, album and timing of songs the owner heard are uploaded, never audio. Counted like any other listening ([COMPANION_RECORDER.md §10](COMPANION_RECORDER.md#10-ambient-recognitions-lde4c)) |
| The storage provider (Supabase) | The project's region, the provider's terms and its data-processing terms decide where the data sits and who processes it | **To be confirmed by the owner before activation:** the project region, and that the plan's terms are acceptable for personal listening history. The Vault already holds (or will hold) imported Spotify history under the same conditions |

Data minimisation is enforced on the server, not only on the phone: there is
a closed field list, and anything else is refused without echoing it.

## 8. Recorder durability: what LDE.4b fixes

| Limitation (COMPANION_RECORDER.md §5) | Now |
|---|---|
| **Delete during a storage failure:** held in memory only and lost if the process died | Durable. `deleteAll` first writes a marker file (`lde-recorder.delete-pending`; tmp + fsync + rename). The next start carries out the delete before reading or writing anything else, and removes the marker afterwards. Until the marker is removed, nothing new is committed, so a repeated delete can only remove what the owner asked to delete. If the marker itself cannot be written, behaviour is as before (memory plus retry). Uploads are blocked while it exists. Tested in `RecorderDeleteIntentTests` |
| **Outbox capacity:** 50,000 plays, then "outbox full", with only export or delete to drain it | Once activated, uploads drain the outbox (ack before delete). Plays the Vault rejects are set aside and counted, never dropped silently |
| **Initial database open failure** (fixed in 1.5-battery) | Unchanged: bounded retries (30 s → 15 min) |
| **Up to 30 s of playing time lost at process death** | Unchanged. This is inherent to checkpointing; those plays are marked `low` confidence |

A note on the local copy: after an upload is acknowledged, the play is
removed from the phone, so the recorder screen and the export show only
plays not yet uploaded. Rejected plays stay. The Vault is the long-term
copy.

## 9. Activation checklist (all required, in order)

> **Superseded for the procedure by [HISTORY_SYNC_ACTIVATION.md](HISTORY_SYNC_ACTIVATION.md)**
> (9 December 2026). That runbook audits this list as gates G1–G7, adds G6
> (install safety: the candidate must update the installed app), and replaces
> item 5's code change with a separate `historySync` build type: the
> published build keeps activation off; only the CI-artifact candidate can
> activate. Status: G1 (real-device validation) has **no recorded evidence**;
> production ingestion stays off.

1. Real-device validation of 1.5-battery: COMPANION_BATTERY.md §5 runs R1–R7,
   and the 7-day recorder soak in COMPANION_RECORDER.md §8.
2. A fresh **encrypted backup**, verified (BACKUP_RESTORE.md).
3. Production Vault deployment: LDE.1a, LDE.1b, then this migration. Each is
   applied by the owner and checked:
   - advisors clean;
   - `lde` not exposed by PostgREST;
   - the relay works on phone and web;
   - posture queries as in `device-ingest.test.mjs`.
4. The owner confirms the storage-provider items in §7.
5. The **owner's explicit approval**. (Originally a code change setting
   `ACTIVATION_ALLOWED = true`; now the `historySync` candidate build, with
   `SyncGateTests.activationFollowsTheBuildType` checking that only that build
   type can activate.)
6. On the Vault side:
   - `lde_device_ingest_set(true, …)`;
   - create a pairing code;
   - pair the phone;
   - turn uploads on on the phone.
7. A 7-day soak covering:
   - the outbox drains;
   - no duplicates (`plays_duplicate` only after retries);
   - airplane mode and app kills cause no loss;
   - the battery stays within COMPANION_BATTERY.md targets.

**Rollback:** turn uploads off on the phone, or turn ingestion off in the
Vault (immediate). For the database, `supabase/ops/lde4b-rollback.sql` deletes
Companion uploads and returns the schema exactly to LDE.1b (tested). Take a
backup first.

## 10. Tests

**Database** (`scripts/lde/db/device-ingest.test.mjs`, 22 subtests, throwaway
cluster, synthetic data):
- posture: anon-only device RPCs, authenticated-only owner RPCs, RLS and no
  grants on the new tables;
- the relay is untouched and its secrets are not interchangeable;
- pairing: single use, expiry, uniform refusal, hash-only storage, forgiving
  input;
- ingestion is off until explicitly enabled;
- uniform authentication refusal;
- idempotent batches and lost-response retries;
- per-item validation that never blocks good items and never echoes data;
- request limits store nothing;
- D4;
- q1 builds over Companion plays;
- isolation between owners;
- revocation;
- the device limit;
- the capacity guard and rollback-in-progress;
- audit text;
- Companion-history deletion, and `delete_all`;
- the LDE.1b delete regression;
- the rollback script.

`vault.test.mjs` now allows exactly the two device RPCs for anon.

**Companion** (JVM unit tests):
- `HistorySyncTests`: 37 tests:
  - the runner against a Vault double with server semantics: empty outbox,
    batching, lost responses, offline periods, mid-run failure, set-aside,
    mismatched acks, unauthorized and paused, bounded runs, stopping, the byte
    budget, local storage failure, concurrent recording, re-committed plays,
    cloud policy;
  - the codec: closed wire list, matched against the migration's allow-list,
    end reasons and apps; escaping; token never in the pairing request; the
    SHA-256 vector; code normalisation; error classification; strict JSON;
    local state;
  - the planner: no job when blocked or empty; the 6 h, expedite and continue
    latencies; constraints;
  - the gate, the notice, and static checks (network code only in the client,
    credential isolation, activation checked first, native constraints, no wake
    locks, logs, the recorder only nudges).
- `SyncHardeningTests`: 24 tests:
  - revalidation: pause, unpair, re-pair, delete-all and delete marker during
    a run send no further batch; the gate is checked before every request; a
    closed gate sends nothing; partial runs keep their last success;
  - expedite: one re-plan when 200 plays are waiting, none below it, none
    while running, in backoff or already due soon, no counting when there is
    no job;
  - lifecycle: normal finish, retry without re-plan, exceptions, stop mid-run
    and before the worker starts (no stale `jobFinished` or re-plan),
    stale and duplicate stops, old versus new executions, overlapping
    executions never uploading at once (real threads), thread start failure,
    and activation still disabled.
- `RecorderDeleteIntentTests`: 6 tests.

## 11. Known limitations

- **Spotify private sessions** are uploaded like other plays (D3). The
  workaround is unchanged: switch the Spotify source off before a private
  session.
- **Deleting on the phone does not delete uploads.** Use
  `lde_device_delete_history` or `lde_delete_all` in the Vault. A delete
  requested while an upload is already in flight cannot recall that request.
- **There is no web UI yet for pairing and device management.** The owner RPCs
  are callable from an owner session (the LDE.2a CLI pattern). A small owner
  page is follow-up work.
- **After `lde_delete_all`, ingestion is off again**, and devices stay paired
  until revoked.
