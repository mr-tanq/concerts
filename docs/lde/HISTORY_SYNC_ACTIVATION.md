# Companion History Sync: single-owner activation

> **Current status:** see the [dated roadmap](ROADMAP.md). Ingestion is enabled
> and a paired device has uploaded (read-only check, 18 December). The initial
> activation gates below are historical; battery/soak acceptance is not implied.
> Do not re-pair, reset, revoke or re-enable a working device just to follow this
> old activation procedure.

This runbook turns on continuous listening-history collection from the
owner's Android Companion into the owner's Listening Vault. It covers the
gates, the activation candidate build, the owner's controls in Listening
Mirror Settings, activation, verification and the emergency pause.

**Historical status (9 December 2026): prepared, NOT activated at that time.**
- Production ingestion stays disabled: `lde4b_ingestion_disabled` is ok, with
  0 owners with ingestion on, 0 devices and 0 pairing codes.
- The published Companion (`companion-latest`) cannot activate.
- No real-device or battery validation has been recorded (G1 below). That is
  the main open gate.

Nothing in this change touches production. It adds:
- a separate APK build;
- owner controls that call LDE.4b RPCs which are already deployed;
- read-only and pause SQL for the owner to run;
- documentation.

The design is in [HISTORY_SYNC.md](HISTORY_SYNC.md).

## 1. Gates (audit of HISTORY_SYNC.md §9)

Each gate needs evidence. "Reported" means that the owner stated it and this
repository holds no independent proof of it.

| Gate | What it requires | Evidence required | Status |
|---|---|---|---|
| **G1** Real-device validation | Two protocols on the owner's phone: COMPANION_BATTERY.md §5 runs R1–R7, and the 7-day recorder soak in COMPANION_RECORDER.md §8 (accuracy ≥ 98 %, 0 duplicates, lifecycle, relay unchanged, < 1 % battery per 24 h) | The counts-only record in §8 below, filled in by the owner. It contains no track names | **OPEN.** No run has been recorded anywhere. Not claimed |
| **G2** Fresh backup | An encrypted backup taken and verified on activation day (BACKUP_RESTORE.md) | The manifest's verification line (sizes and hashes only, kept off GitHub) | **OPEN.** It must be taken on the day |
| **G3** Production deployment | LDE.1a, LDE.1b, LDE.4b, LDE.5 and LDE.6b applied, and `lde-deploy-verify.sql` all ok | The owner runs the verify query on activation day | **Reported:** LDE.6b with 25/25 checks ok. Not re-checked from here: this change makes no production query |
| **G4** Storage provider | The owner confirms the §7 items: the project region and acceptable plan terms. The sources in §7 were not re-fetched, so re-read them | Owner confirmation | **OPEN** |
| **G5** Owner approval | The owner's explicit decision to collect continuously | This request approves **preparing** the release. The activation itself is attested in Settings (§4) when ingestion is turned on | Preparation approved; activation is pending |
| **G6** Safe install (new) | The candidate must install **as an update** of the app already on the phone. If Android refuses and the app is uninstalled, the phone loses everything it holds (see §3): the recorder database, the unsent outbox, the relay pairing and the history credential | Android shows "Update", not "App not installed"; the recorder's plays and the relay still work after the update | **OPEN.** See §3 |
| **G7** Controlled soak | 7 days after activation: the outbox drains, no duplicates, airplane mode and app kills lose nothing, battery stays within the targets | The daily status lines (§5) | After activation |

Gates G1–G6 must hold before ingestion is turned on. G7 must hold before
history sync becomes part of the default (published) Companion build. That
promotion is a separate, reviewed change.

## 2. The activation candidate build

- **Published Companion** (`companion-latest`, debug build type): `1.7-sync-ready`.
  - `HistorySyncActivation.ACTIVATION_ALLOWED` is **false**.
  - The History screen lists the blockers.
  - Nothing can pair, schedule or upload.
- **Activation candidate** (new build type `historySync`): `1.7-sync-ready-history-sync`.
  - It is identical to the published build except that
    `BuildConfig.HISTORY_SYNC_ACTIVATION` is `true`.
  - It has the same application id, so it is an update of the existing app,
    not a second app.
  - CI builds it on every run and uploads it only as the Actions artifact
    `listening-mirror-companion-history-sync-candidate-apk`, kept for 90
    days. It is **never** published to a release. A unit test checks the
    workflow for this.

Even in the candidate, nothing is uploaded until all of these hold:
1. The owner pairs the phone with a code from Settings.
2. The owner accepts the disclosure (`SyncDisclosure` v1).
3. The owner turns uploads on in the Companion.
4. The Vault has ingestion enabled.

Every LDE.4b property is unchanged and still tested in both variants (304
unit tests each):
- **Batching:** a 6-hour JobScheduler job (id 4402) that needs "battery not
  low", is persisted, and uses exponential backoff. There are no wake locks.
  It can optionally require an unmetered network.
- **Consent:** the versioned disclosure. An outdated version is not consent.
- **Idempotency:** each play carries a client id. The server acknowledges
  every item, and a retried batch comes back as `duplicate`.
- **Offline recovery:** the outbox keeps every play until it is
  acknowledged, and deletes it only after the acknowledgement.

The relay, Spotify OAuth and Ambient Remote code is not modified.
`SyncStaticChecks.historyCredentialsAreIsolatedFromTheRelay` checks that the
history code stays separate from the relay.

## 3. Install safety (G6)

**Current upgrade path:** see [Permanent Companion APK signing](../COMPANION_SIGNING.md). Once the owner provisions the key, all main builds use the pinned certificate. The historical instructions below describe the previous ephemeral debug signing workflow and are retained as history; do not follow the uninstall guidance without the new migration checks.

Neither APK has a signing configuration in this repository. Each CI run
therefore signs both APKs with that runner's own throwaway debug key. Android
refuses to update an app with an APK signed by a different key.

**The safe path costs nothing and needs no new credential.** The candidate
and the published APK **from the same main workflow run** share a key:

1. **Before any change, export the phone's data.** Open Recorder settings →
   Export, and keep the file off GitHub.
2. Install the `companion-latest` build `1.7-sync-ready` that this change
   publishes when it is merged. Its release notes name the commit
   (`built from abc1234`).
   - If Android refuses the update because the previous APK came from another
     run, this is the existing situation for every Companion update.
   - Uninstalling then loses the recorder database and the relay pairing.
     That is why the export comes first.
   - Do this now, while uploads are impossible, not on activation day.
3. On activation day, find the **same commit's** "Build Android companion APK"
   run on main and download `listening-mirror-companion-history-sync-candidate-apk`
   (an Actions artifact, kept 90 days).
4. Install it. Android must offer **Update**.
   - If it says "App not installed" or "conflicts with an existing package",
     **stop**. Do not uninstall. G6 is not met.
5. After the update, check the following. Nothing was lost:
   - the version is `1.7-sync-ready-history-sync`;
   - "Recent plays" is still there;
   - Mirror still shows phone playback;
   - the ambient toggle still works.

Note: the Companion's recorder export (format `lde-companion-export`) cannot
be ingested into the Vault yet. An export protects the data, but it does not
upload it.

If the 90-day artifact has expired, a stable signing key would remove the
problem. That needs a keystore stored as a repository secret, which is a
credential change. It was deliberately **not** done here and needs the
owner's approval.

### 3a. Hotfix 1.7.1 (9 December 2026): "Upload now" threw a SecurityException

**What happened.** On the owner's phone, the 1.7 candidate threw a
SecurityException when "Upload now" was pressed. Pairing had worked and
ingestion was enabled, but "last attempt" stayed "never" with 5 plays waiting.

**Cause.** The manifest did not declare `android.permission.ACCESS_NETWORK_STATE`.
- The upload job's `JobInfo.setRequiredNetworkType()` requires that
  permission, so `JobScheduler.schedule()` refuses the job without it.
  Android enforces this for apps targeting Android 14+, and the app targets
  API 35.
- The JVM unit tests could not see this.

**Fix.**
- The permission is declared. It is a normal permission: granted at install,
  with no prompt.
- A unit test maps each JobInfo constraint the job uses to the permission it
  needs:
  - `setRequiredNetworkType` → `ACCESS_NETWORK_STATE`;
  - `setPersisted` → `RECEIVE_BOOT_COMPLETED`.

  It fails if a new constraint is added without being reviewed.
- CI checks the built APKs' permissions with `aapt2`.
- A refused schedule no longer throws:
  - it is recorded with a fixed code;
  - "Upload now" says it failed;
  - the History screen shows a `scheduler` line until the next successful
    schedule.

**Unchanged.** The battery constraints (6 h, battery not low, persisted,
backoff, optional unmetered) and every other behaviour.

**Installing 1.7.1.** It comes from a different CI run, so it is very likely
signed with a different key, and Android will then refuse it as an update
(section 3).
- If Android refuses it, uninstalling is unavoidable. Uninstalling loses:
  - the recorder database, including the waiting plays;
  - the relay pairing;
  - the history pairing.
- So before uninstalling:
  1. Export the recorder (Recorder settings → Export).
  2. Note the relay setup.
  3. In Settings → Companion history, revoke the old phone entry.
- After installing, pair again.

On main, the published APK and the candidate of the same run share a key.
Later updates installed from that same run avoid this.

**Real-device verification still required.** Check all of these:
1. "Upload now" shows "Upload queued".
2. "last attempt" gets a time.
3. The waiting count drops to 0.
4. `lde-history-sync-status.sql` counts the plays.

## 4. Owner controls in Listening Mirror Settings

The controls are in Settings → Listening Vault (preview) → *Companion
history*. They appear only when the vault preview flag is on and the owner is
signed in as the owner with the email sign-in link (Magic Link, PKCE).

| Control | RPC | Notes |
|---|---|---|
| Show paired phones | `lde_device_list` | Shows: the ingestion state, each phone's label, when it was paired, its last upload, its counts and whether it is revoked. Never a token or a code |
| Create a pairing code | `lde_device_pairing_code` | Valid 10 minutes, single use, at most 5 active phones. Shown once and kept only in memory. Cleared when it expires, when it is used, and on sign-out or a change of owner. A code that arrives after a sign-out is discarded |
| Revoke | `lde_device_revoke` | That phone's credential stops working at once. No data is deleted |
| **Pause uploads now** | `lde_device_ingest_set(false)` | The emergency pause. No confirmation, never blocked |
| Turn uploads on… | `lde_device_ingest_set(true, phrase)` | Refused **in the browser, before any request**, unless every gate G1–G6 is ticked and `ENABLE COMPANION HISTORY UPLOADS` is typed exactly. The server checks the phrase again |
| Delete uploaded companion history… | `lde_device_delete_history` | Needs `delete companion`. Runs in bounded rounds until done, and turns ingestion off. Imports and plays still on the phone are kept |

Security:
- `js/lde/device-admin.js` is the only site module allowed to name a device
  RPC. It names exactly these five.
- The phone-only RPCs (`lde_device_pair`, `lde_device_upload`) appear nowhere
  in the site.
- Requests use `cache: "no-store"` and `credentials: "omit"`. Only the
  owner's bearer token is sent. Nothing is written to storage and nothing is
  logged.
- The server enforces the owner on every call (`lde._owner()`): another
  account sees and controls nothing of the owner's.

The privacy guard (`scripts/lde-privacy-guard.test.mjs`) and two test files
check all of this:
- `scripts/lde-device-admin.test.mjs` (unit tests);
- `scripts/lde/db/device-admin.test.mjs` (end to end on PostgreSQL, synthetic).

## 5. Activation procedure (owner, about 30 minutes)

Do this on one sitting, phone in hand. Stop at the first failure and use §6.

1. **G3.** In the Supabase SQL editor, run `supabase/ops/lde-deploy-verify.sql`.
   - Every check must be ok, including `lde4b_ingestion_disabled`.
2. **Baseline.** Run `supabase/ops/lde-history-sync-status.sql`.
   - Every count must be 0.
   - Keep the output. It contains counts only.
3. **G2.** Take and verify the encrypted backup (BACKUP_RESTORE.md).
4. **G6.** Install the candidate as an update (§3, steps 3–5).
5. **Pair.** On the web: Settings → Companion history → name the phone →
   *Create a pairing code*.
   - On the phone: Companion → Upload listening history → *Pair with a code
     from the Vault…*, then type the code.
   - Back on the web, press *Refresh*. Check:
     - the phone is listed;
     - the code is no longer shown;
     - uploads are still **OFF**.
6. **Enable the Vault side.** In *Turn uploads on…*:
   - tick G1–G6 only if each is true;
   - type the phrase;
   - press *Turn uploads on*.
7. **Enable the phone side.** Turn uploads on in the Companion and accept the
   notice. Optionally restrict uploads to Wi-Fi.
8. **First upload.** Press *Upload now*. It still waits for "battery not low"
   and the network.
   - Within minutes, the phone shows its last successful upload time and 0
     pending.
   - `lde-history-sync-status.sql` then shows:
     - `owners_with_ingestion_on = 1`;
     - `active_devices = 1`;
     - `companion_plays` > 0;
     - `plays_rejected` 0, or explained.
9. **Expected change in the deployment check.** From now on
   `lde-deploy-verify.sql` reports `lde4b_ingestion_disabled` **false by
   design**. Every other check must stay ok. `lde-history-sync-status.sql`
   replaces it.

## 6. Verification during the 7-day soak (G7)

**Every day**, run `lde-history-sync-status.sql` and record one line:

```
day N: companion_plays=…, plays_duplicate=…, plays_rejected=…, hours_since_last_upload=…, phone pending=…, battery Companion %=…
```

Pass criteria for each day:
- `hours_since_last_upload` is about 12 or less while the phone has been
  online with enough battery.
- The phone's pending count returns to 0 after an upload.
- `plays_duplicate` grows only after retries: a duplicate is acknowledged,
  never stored twice.
- `plays_rejected` stays 0, or every rejection has a stated reason.

**Once during the soak:**
- **Airplane mode:** play 5 tracks with airplane mode on. The phone shows 5
  pending. Turn airplane mode off. After the next upload, `companion_plays`
  has grown by 5 and pending is 0.
- **App kill:** force-stop the Companion during an upload window, then reopen
  it. No play is lost, and none is duplicated (the counts stay consistent).
- **Battery:** the Companion's share stays within COMPANION_BATTERY.md (the
  recorder below 1 % per 24 h). The upload job adds at most 4 short runs a
  day.
- **Relay:** Mirror phone playback and Ambient Remote behave as before.

After 7 passing days, G7 is met. Making history sync part of the default
build is then a separate reviewed change. Until then, `companion-latest`
stays activation-off.

**Do not update the Companion during the soak.** A later `companion-latest`
comes from another CI run, so Android will probably refuse it as an update
(§3). Even if it installs, it cannot sync: its outbox keeps recording but
nothing uploads.

## 7. Emergency pause and rollback (fastest first)

| Level | How | Effect | Undo |
|---|---|---|---|
| 1. Phone | Companion → Upload listening history → turn uploads off | The phone stops scheduling uploads. Plays keep accumulating locally | Turn back on |
| 2. **Vault pause (normal)** | Settings → Companion history → **Pause uploads now** | The Vault refuses every upload from the next request on. Phones keep their plays and retry later. Nothing is deleted | *Turn uploads on…* again (gates and phrase) |
| 3. Vault pause by SQL | Run `supabase/ops/lde-history-sync-emergency-pause.sql` in the SQL editor | The same as level 2 for every owner, and it clears pending pairing codes. It is audited as `device_ingest_off_sql` and can be run more than once | As level 2 |
| 4. Revoke phones | Settings → Revoke, or `supabase/ops/lde-history-sync-revoke-all.sql` | Each phone's credential stops working at once. The phone must be paired again. Nothing is deleted | Pair again with a new code |
| 5. Delete uploads | Settings → *Delete uploaded companion history…* (`delete companion`) | Every Companion-uploaded play is deleted, and ingestion is turned off | None (re-upload is not possible for plays already acknowledged) |
| 6. Remove LDE.4b | Take a backup, then `supabase/ops/lde4b-rollback.sql` | The schema returns to LDE.1b. Companion uploads are deleted | Re-apply the migration |

After levels 3 and 4 together, `lde-deploy-verify.sql` returns to all ok,
including `lde4b_ingestion_disabled`. The DB test checks this.

## 8. G1 evidence record (owner; counts only, keep it off GitHub until reviewed)

```
Phone model / Android version:
Companion version during the runs:
R1 idle 24 h:            recorder wake-ups=…, writes=…, Companion mAh=…, 1.4 baseline mAh=…   PASS/FAIL
R2 playback recorder ON: wake-ups=…, writes=…, Companion mAh=…                                  PASS/FAIL
R3 playback recorder OFF: Companion mAh=…; recorder share (R2−R3, scaled)=… mAh (< 1 % of capacity) PASS/FAIL
R4 paused:               wake-ups after pause=…, writes=…, heartbeat shown=yes/no              PASS/FAIL
R5 no media:             heartbeat sleeping=yes/no, requests increasing=yes/no                 PASS/FAIL
R6 ambient armed:        relay requests=… (≈180 + events)                                      PASS/FAIL
R7 A/B 24 h:             new mAh=…, old mAh=…, radio-active new/old=…                           PASS/FAIL
Soak days 1–7:           matched/missed/extra per day=…, duplicate ids=0?, day 5/6 as expected=yes/no
Relay unchanged:         yes/no
```

G1 is met only when every line reads PASS.
