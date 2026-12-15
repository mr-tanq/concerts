# LDE.4a: Companion local listening recorder

Status: implemented in Companion **1.4-local-recorder** (versionCode 13). The recorder is **off by default**, and nothing it records leaves the phone. Before LDE.4b (upload) can start, the 7-day soak below must pass.

## 1. What it does

When the owner turns it on, the Companion writes each finished play to a private outbox on the phone. A play covers one listen to one track in one app, from start to end.

**What it records:** Spotify, YouTube Music and YouTube, and, since LDE.4c, the songs Ambient mode recognizes around the phone (§10). Each source can be switched separately.

**What it never records:**
- any other media app (podcast apps, browsers, video calls, …).

**What it reads:** the same Android MediaSession information that the Mirror relay already reads. It does not listen to audio, read notification content, or call any provider API.

**Where plays are stored:** `noBackupFilesDir/lde-recorder.db`. Android excludes this folder from Google cloud backup and device-to-device transfer, and so does the existing relay secret store.

**Uploads:** none. The recorder code contains no network code, and a unit test checks this (`RecorderStaticChecks`).

**Relay unchanged:** the relay, Mirror, `CurrentListeningState`, `StateJson` and ambient recognition work exactly as before. The recorder runs after the relay on the same snapshot, on its own thread, and every step is wrapped so a recorder fault cannot propagate.

### Owner controls (Companion → "Recorder settings, export and delete")

| Control | Behaviour |
|---|---|
| Turn recording on | Shows the disclosure (`RecorderDisclosure`, version 2), then asks for consent. The disclosure states that **Spotify private sessions are not detected** and are recorded like any other playback, and how to keep them out (turn the Spotify source off first). Recording starts only after "Turn on" **and** the setting is saved. The accepted version is stored: when the text changes materially, the version is raised and recording stays off until the owner accepts the new text ("Review the updated notice…"). |
| Turn recording off | Stops recording at once, on the recorder thread, behind any queued observations; anything queued after it is ignored. Plays in progress are **discarded**, not stored. Plays that had already finished are kept. It works even when the database cannot be read or written: the switch then offers "Turn off anyway", applies it in memory and keeps retrying the save. |
| Per-source switches | Spotify, YouTube Music and YouTube. Switching a source off discards its play in progress. "Other media apps" is shown but cannot be switched on (its policy is not reviewed). |
| Export to a file… | Writes JSON Lines to a file the owner picks with Android's document picker (see §6). |
| Delete all recorded listening | Asks for confirmation, then removes every stored play, every play in progress, any plays waiting to be written, and the counters, and vacuums the file (best effort). Settings and the device sequence counter are kept, so sequence numbers are never reused. It runs on the recorder thread, so no queued step can write a deleted play back. If storage fails, the delete is retried before any other write, and the screen says so. |
| Status | Plays stored / capacity, countable, in progress, first/last, not stored (empty or outbox full), "uploaded: never". While storage is failing it also shows the failure, how many plays are waiting, whether a delete or a settings change is waiting, and any plays lost after the retry buffer filled. |
| Recent plays | Shows the last 10 plays on screen only. Useful during the soak. |

Logs (`LdeRecorder`) contain counts and exception class names only, never track data. A test checks the log strings.

## 2. How a play is detected

**Code:**
- `logic/recorder/`: pure Kotlin, no `android.*` imports, fully unit-tested;
- `android/ListeningRecorder.kt`: the thread, the clocks and the boot count;
- `android/SqliteRecorderStore.kt`: the store.

**Inputs:**
- **Observations:** every visible media session, grouped per app. Each app is tracked separately, so two apps playing at once never merge. If an app has several sessions, the one that is playing wins, then Android's priority order.
- **Identity and position:** the same normalizers the relay uses (`YouTubeMetadataResolver`, `TitleNormalizer`, `DurationNormalizer`, `PositionNormalizer`).
- **Spotify adverts:** items with `spotify:ad:` ids have no identity, so they are never a play.

### Observed time is not track duration

| Field | Meaning |
|---|---|
| `played_ms` | **Observed** playing time: the monotonic clock (`elapsedRealtime`) summed only between two instants at which the app was known to be `PLAYING`. Pauses, buffering, skipping and missing metadata add nothing. Re-listening after a seek back adds real time; seeking forward adds nothing. |
| `track_duration_ms` | The duration the app **stated**, or `null`. It is never inferred from positions and never substituted for `played_ms`. |
| `start_ms` / `end_ms` | Wall-clock start, and `start + (monotonic end − monotonic start)`. A wall-clock jump mid-play can therefore never make a play end before it started; the jump is flagged instead. `end_ms` is when audio was last heard, not when the end was noticed. |

### Rules

| Situation | Result |
|---|---|
| App reports `PLAYING` with a named track and no play is open | A play starts. If it starts more than 10 s into the track, it is flagged `joined_in_progress`. |
| Same snapshot delivered again, 20 s relay heartbeat, recorder checkpoint tick | Nothing changes. Time accrues from clock differences, so repeating a reading adds nothing. |
| Pause, then resume | The same play continues; `pause_count` goes up by one. |
| Not playing (paused, buffering, unnamed item) for more than 30 min | The play ends (`pause_timeout`) at the moment audio was last heard. A later resume is a new play, flagged `joined_in_progress`. |
| Position differs from the expected position by more than 3 s | A seek; `seek_count` goes up by one. The play continues. |
| Same recording back at < 5 s after the play reached ≥ 90 % of the stated duration, or the last 15 s | Repeat: the play ends (`repeat`) and a new one starts. Repeat-one and a track queued twice both produce two plays. |
| Back to the start when the end was **not** near | A seek, and the play continues. If no duration is known, the play is also flagged `ambiguous_restart`. |
| Different recording in the same app | The play ends (`track_change`). Media ids decide when both sides have one, so a live version and a studio version with the same title are different recordings. Otherwise the titles must match, and the artists must match or one of them must be unknown. |
| Metadata completes during the play (artist or duration arrives late) | The same play continues, flagged `metadata_updated`. |
| A track change arrives as two callbacks in either order | Within the first 3 s of a play, a position jump re-anchors the play and an identity change replaces the play's identity. This avoids a false seek or join, and avoids a ghost play of the previous track. Side effect: two skips less than 3 s apart merge into one play. |
| `STOPPED` / `NONE` / `ERROR` | The play ends (`stopped`). |
| The app's session disappears | The play ends (`session_gone`). |
| Still `PLAYING` more than 60 s past the stated end with no new event | The play ends (`stale_no_end`). It is credited up to the stated end and no further. Flagged `end_inferred`. |
| The play ended with 0 ms observed | Counted in "not stored, empty", but not stored. |

### Interruptions, process death and reboots

**Checkpoints:** open plays are saved whenever they change, and every 30 s while something is **playing**, plus a final checkpoint when the listener disconnects. At most 30 s of playing time can be lost. While nothing is open there is no timer at all; while a play is only paused there is one wake-up, at the idle timeout. An idle play's clock fields are not rewritten (no write during a pause; see [COMPANION_BATTERY.md](COMPANION_BATTERY.md)).

**Process death (same boot):** the restored play waits for the first observation of that app.
- **Resumed** only if:
  - it is the same recording,
  - the app is playing or paused,
  - and, for a play that was **playing** at the checkpoint: it was seen again within 120 s of the checkpoint, and the position matches where the play should be, within ±5 s;
  - or, for a play that was **paused** (idle) at the checkpoint: the idle timeout has not passed, and the app is at the same position within ±5 s (still paused, or just resumed). Its position cannot have moved, so the checkpoint's age does not matter.

  A resumed play keeps its id and is flagged `resumed_after_process_death`. If the app paused during the gap, only the distance the position moved is credited.
- **Otherwise:** it ends at its checkpoint (`process_death`, `end_inferred`). This also happens if the app is never seen within 120 s. A paused play restored after its idle timeout ends as `pause_timeout` when audio was last heard: that end was observed, so it is not `end_inferred`.

**Reboot:** the boot count changed (`Settings.Global.BOOT_COUNT`), or the monotonic clock went backwards. The play ends at its checkpoint (`device_restart`, `end_inferred`), stamped with the old boot count.

### Storage failures

The database can fail like any SQLite file: disk full, locked, I/O error. `RecorderEngine` handles this without throwing to the caller:

- **The tracker leads; storage catches up.** A finished play stays in an in-memory retry buffer until a commit that contains it succeeds. Every later step, and a retry tick (30 s, doubling to 15 min while storage keeps failing), retries the buffer together with the current open-play checkpoint, in one atomic commit. A failed commit therefore never loses a finished play, and storage is never left with half a step.
- **No duplicates on retry.** The store keeps each `client_play_id` once. A commit that reached disk but still reported failure is retried harmlessly, without spending a sequence number.
- **The database cannot be opened at start-up.** The store is opened on first use, so this is just another storage failure: the same retry tick (30 s, doubling to 15 min) retries the open, with or without media events, and the recorder starts normally once it succeeds.
- **Process death while plays are buffered.** The last durable checkpoint still holds those plays as open, under the same `client_play_id`. The next start closes them from that checkpoint (`process_death`, `end_inferred`, `low`). The play is degraded, not lost, and not duplicated. If the ambiguous commit had in fact reached disk, the recovered copy is ignored as a duplicate.
- **Unreadable at start.** Settings are treated as off and nothing is recorded until the settings and checkpoint can be read. Each later step retries the start.
- **Bounded buffer.** At most 2,000 finished plays are buffered, about a week of heavy listening. Beyond that the oldest are kept and the rest are counted as lost on the status screen.
- **Delete and the off-switch** are applied in memory first and retried in storage (see the controls above).

## 3. Qualification, confidence, countable

- **`qualification`** uses the vault's q1 rule, with `played_ms` = M and the stated duration = D:
  - if D is known: qualified when D ≥ 30 s and M ≥ min(D/2, 240 s); otherwise not qualified.
  - if D is unknown: qualified when M ≥ 240 s; not qualified when M < 30 s; otherwise `indeterminate`.
- **`confidence`** describes how well the play was *observed*:
  - `low`: the end was inferred (reboot, process death, stale);
  - `medium`: any of joined in progress, resumed, identity incomplete, artist unresolved, or wall clock adjusted;
  - `high`: otherwise.
- **`countable`** is advisory; the vault decides at import time. It requires:
  - qualified;
  - artist and track both known;
  - the source's rule: `youtube_android` also needs a resolved artist (topic channel or title parse; not just an uploader name), which is owner decision D4;
  - `android_media` is never countable.

## 4. Provider policy review

> This is a reasoned reading for a personal, non-commercial, on-device tool. It is not legal advice. The review covers **recording on the owner's own phone only**. LDE.4b (upload) and any multi-user use need a fresh review.

The recorder does not use any provider's API, SDK or website. It reads what Android's own `MediaSession` framework exposes to a notification listener that the owner has explicitly authorised. This is the same information that appears on the lock screen and in the media controls.

| Source | Policy reviewed | Relevant terms | Conclusion |
|---|---|---|---|
| Spotify (`spotify_android`) | Spotify Developer Policy (effective 15 May 2025) and the compliance tips | The policy covers the *Spotify Platform* (Web API, SDKs, widgets). It prohibits analysing Spotify content or the service to build user profiles or usage statistics, requires easy deletion of data, and prohibits transferring data to third parties. | The recorder does not use the Spotify Platform, so the Developer Policy does not directly apply. In its spirit: the history stays on the owner's device, it is the owner's own listening for the owner's own use, deletion is one tap, and nothing is shared. **Enabled (reviewed, local personal).** |
| YouTube Music (`youtube_music_android`) | YouTube Terms of Service | Prohibits accessing the service by automated means (robots, scrapers) and collecting identifying information about users. Allows personal, non-commercial use. | The Companion does not access YouTube's service at all. It reads the phone's local media session for the owner's own playback. **Enabled (reviewed, local personal).** |
| YouTube (`youtube_android`) | YouTube Terms of Service | As above | **Enabled**, with the D4 count rule (an unresolved artist is not counted). |
| Other media apps (`android_media`) | None | Unknown apps, unknown terms, and unknown content (podcasts, audiobooks, calls) | **Not reviewed: cannot be enabled.** |
| Ambient recognitions (`ambient_android`) | The SongRec/Shazam endpoint is unofficial; its terms do not cover storing results | Artist, title and album of a song the owner heard, kept for the owner only; no audio is kept | **Enabled since LDE.4c, by owner decision (15 December 2026)**, accepting that the endpoint is unofficial. Counted like any other listening (§10). In 4a it was not recorded. |
| Android / Google Play | Google Play User Data policy: prominent disclosure and consent for unexpected background collection, plus a Data safety section | The Companion is sideloaded, not on Play | The spirit is followed anyway: off by default, an in-app disclosure that says what, where and why, explicit consent before the first recording, and easy export and deletion. |

**Sources** (accessed for this review):
- https://developer.spotify.com/policy/
- https://developer.spotify.com/compliance-tips
- https://www.youtube.com/terms
- https://support.google.com/googleplay/android-developer/answer/10144311 (User Data: prominent disclosure and consent)
- https://support.google.com/googleplay/android-developer/answer/9888170 (Permissions and APIs that access sensitive information)

**Adding a source** means three things:
1. a review row here;
2. a `SourcePolicy` entry with `REVIEWED_LOCAL_PERSONAL`;
3. a test.

## 5. Known limitations

- **Spotify private sessions (D3):** Android does not expose whether a Spotify session is private, so plays in a private session are recorded like any other. Until the import compares them with Spotify's own export, the workaround is to switch the Spotify source off during a private session.
- **Spotify Connect and casting:** when the phone controls playback on another device, Spotify still publishes a phone session and those plays are recorded. That is the owner's listening, but it is not "on the phone".
- **Playback speed** is ignored: 1× is assumed, as in the relay.
- **Rapid skips:** skips less than 3 s apart merge into one short play (see the settle rule).
- **No duration:** with no stated duration, "back to 0" is never treated as a repeat. It stays one play, flagged `ambiguous_restart`.
- **Delete during a storage failure:** fixed in LDE.4b. The request is a durable marker file that the next start carries out before anything else (see [HISTORY_SYNC.md §8](HISTORY_SYNC.md#8-recorder-durability-what-lde4b-fixes)).
- **Outbox capacity:** the outbox holds 50,000 plays. When full, new plays are counted as "outbox full" and not stored; the oldest are kept. Until LDE.4b uploads are activated, export and delete are the only way to make room (about 2–3 years of heavy listening). Once activated, acknowledged uploads leave the outbox.
- **Lost observation:** at most one 30 s checkpoint interval is lost when the process dies or the phone reboots, and those plays are marked `low` confidence.

## 6. Export format

JSON Lines (`lde-listening-YYYYMMDD-HHMM.jsonl`), UTF-8.
- **Header line:** `format: "lde-companion-export"`, `version: 1`, the export time, and the counts.
- **Play lines:** exactly these fields, in this order:

```
device_seq, client_play_id, source, package, artist, track, album, media_id,
track_duration_ms, played_ms, start_ms, end_ms, utc_offset_min,
start_position_ms, max_position_ms, pause_count, seek_count, end_reason,
flags[], qualification, confidence, countable
```

Not exported: device identity, relay credentials, boot counts and monotonic clock values. The file is the owner's private data: **never commit it to this public repository.** LDE.4b will define how the vault ingests these fields.

## 7. Tests

68 synthetic tests (invented tracks only) in `android-companion/app/src/test/java/com/listeningmirror/companion/logic/recorder/`, run by `./gradlew :app:testDebugUnitTest` and in CI. `RecorderTests.kt` has 48, `RecorderEngineTests.kt` has 20:

- **Tracker:**
  - off by default and needs consent;
  - simple play;
  - heartbeats and duplicates;
  - pause/resume, with observed time separate from duration;
  - pause timeout;
  - seek forward;
  - seek back without repeating;
  - repeat-one;
  - same title with a different media id;
  - unknown-duration restart;
  - buffering;
  - session gone;
  - empty play;
  - reboot;
  - process death: resume, resume while paused, different track, position jump, never seen again;
  - late metadata;
  - both callback orders of a track change (no false seek, no ghost play);
  - two apps at once;
  - stale playing capped at the duration;
  - wall-clock jump;
  - unresolved YouTube artist;
  - other apps never recorded;
  - source switched off mid-play;
  - recording switched off;
  - delete all.
- **Rules:** the q1 table; confidence; countable per source.
- **Mapper:** per-app session choice and position; adverts; YouTube artist resolution; same-recording rules.
- **Store:** dedupe and sequence numbers never reused; capacity; atomic failed commit; codec round trip with tabs, newlines, backslashes and Unicode; damaged settings fall back to off.
- **Export:** escaping (quotes, control characters, U+2028); exact field whitelist; no internal clocks; stable flag names.
- **Static checks:** no network code in the recorder; the database lives in `noBackupFilesDir`; the recorder activity is not exported; the relay is fed before the recorder; logs carry no track data.
- **Engine durability** (`RecorderEngineTests`, with a store that fails before writing, fails after writing, or fails reads, saves and deletes):
  - a failed commit keeps the finished play and the next step stores it;
  - many failed steps lose nothing and store in order, once;
  - a commit that reached disk but reported failure is not duplicated;
  - the retry buffer is bounded and counts what it drops;
  - process death while plays are buffered recovers them once from the checkpoint;
  - process death after an ambiguous commit;
  - unreadable storage at start, then recovery and resume;
  - recording stays off until settings can be read;
  - turning off works when the save fails, and plays finished before are kept;
  - turning on is not applied unless saved;
  - switching a source off is fail-safe;
  - observations queued behind turn-off are ignored;
  - observations queued behind delete start a fresh play;
  - a failed delete is retried first and nothing deleted is written back;
  - a delete requested before storage was readable stops old checkpoints coming back;
  - storage failures never throw.
- **Disclosure:** names the private-session limitation and what to do; consent to the earlier notice no longer records; the screen uses the shared text.

The SQLite store mirrors the in-memory store's contract. It has no JVM test, because there is no Android test runtime and no new dependency. The soak test covers it on a real device.

## 8. Seven-day real-device soak test

**Goal:** prove on the owner's phone that the recorder is accurate, does not duplicate, survives the real lifecycle, and leaves the relay untouched. Do this before any LDE.4b work.

**Privacy:** the soak notes record **counts and yes/no results only**, never track names. Keep notes and exports off GitHub.

### Setup (day 0)
1. Install 1.4-local-recorder from the `companion-latest` release once this PR is merged, or from the PR's CI artifact.
2. Confirm the relay works as before: Mirror shows phone playback, and the ambient toggle works.
3. Open Recorder settings and turn recording on. Check that the disclosure appears and mentions Spotify private sessions, and that Spotify, YouTube Music and YouTube are on and "Other media apps" cannot be enabled.
4. Note the Companion's battery use (Settings → Battery) as a baseline.

### Daily scripted checks (about 10 minutes a day)

| Day | Scenario | Expected in "Recent plays" / status |
|---|---|---|
| 1 | Play 5 tracks through in Spotify; skip 2 tracks after 10 s | 5 `track_change` plays qualified and `high`; 2 plays not qualified |
| 2 | Pause a track for 5 min, then resume; also pause another for over 30 min | First: one play, `pause_count` 1. Second: `pause_timeout`, then a new play when resumed |
| 3 | Seek forward to near the end; seek back to the start mid-track; use repeat-one for 2 loops | One play with seeks; no repeat for the mid-track restart; one separate play per loop |
| 4 | YouTube Music: 3 tracks. YouTube: a music video from a "- Topic" channel and a non-music video | YTM plays countable; Topic video countable; non-music video stored but not countable |
| 5 | While a track plays, force-stop the Companion (App info → Force stop), then reopen it within 1 min | The play resumes (`resumed_after_process_death`) with no duplicate. A force-stop of more than 2 min ends it as `process_death` |
| 6 | Reboot the phone mid-track | The play ends as `device_restart`, `low`; recording continues after boot once Notification Access reconnects |
| 7 | Normal use all day, including Bluetooth/headphone disconnects, calls, and a podcast app | No podcast plays; a call shows as a pause (or a stop, depending on the app); no crash |

### Every day
- Nothing has a duplicate `client_play_id`. Optional check on the exported file, run locally: `jq -r .client_play_id file.jsonl | sort | uniq -d` prints nothing.
- Compare against Spotify's own "Recently played" for a 1-hour window. Record only the number of plays matched, missed and extra.
- Mirror and relay behave as before: the web Mirror updates, the heartbeat holds, ambient recognition works.
- "Not stored, outbox full" is 0. "In progress" is 0 or 1 per playing app.

### Pass criteria (all must hold)
1. **Accuracy:**
   - ≥ 98 % of fully played Spotify and YouTube Music tracks are recorded as qualified;
   - 0 extra plays for tracks that were not played;
   - `played_ms` is within ±5 s of the real listening time on the scripted plays.
2. **Duplicates:** 0 duplicate `client_play_id`; heartbeats and repeated callbacks create no plays.
3. **Lifecycle:** the day 5 and day 6 results are as expected; no lost play except the documented inferred ends.
4. **Relay unchanged:** no Mirror regression is observed; the relay heartbeat continues; ambient recognition is unaffected.
5. **Resources:** recorder-attributable use under 1 % of battery per 24 h, measured with the protocol in [COMPANION_BATTERY.md](COMPANION_BATTERY.md) §5 (the recorder only wakes while something is playing, about one small SQLite write per 30 s); the outbox file stays under about 1 MB for a week.
6. **Privacy:**
   - export and delete-all work;
   - after delete-all the status shows 0 plays;
   - turning recording off stops new plays immediately;
   - the status never shows "storage FAILING" or lost plays (if it does, record the failure type, which is shown without track data);
   - `adb logcat -s LdeRecorder` shows no track data.

If any criterion fails, record the scenario (without track names) and fix it under LDE.4a before LDE.4b.

## 9. Differences from the architecture summary

- **Ambient recognitions:** not recorded at all, instead of "recorded but not counted". Their terms are not reviewed (§4).
- **Recording switched off:** plays in progress are discarded rather than stored, so switching off takes effect at once.
- **Storage:** the outbox uses the platform `SQLiteDatabase` with an absolute path in `noBackupFilesDir`, not `SQLiteOpenHelper` (which would place it under `databases/`, a folder that is backed up). The manifest's default `allowBackup` therefore does not affect it.
- **Upload, batching and `history_write` pairing:** remain LDE.4b.

## 10. Ambient recognitions (LDE.4c)

Owner decision, 15 December 2026: songs that Ambient mode recognizes around the phone (radio, TV, a room) are recorded and **count like any other listening**, with no marker in the statistics.

**How a song becomes a play.** Ambient is not an Android media session, so the recorder files it under a package name of its own (`listeningmirror.ambient`, which no app can use) and source `ambient_android`. The tracker then applies its normal rules:
- a play starts at the first recognition of a song;
- played time grows while the same song keeps being recognized (about every 30 s, since Shazam states no track length);
- it ends when another song is recognized (`TRACK_CHANGE`), or after 3 minutes with nothing recognized (`STOPPED`, ended where the song was last heard).

**Safeguards:**
- **Quiet moments.** A moment with no recognition (a quiet passage, talk over the song, a failed request) stops the clock but keeps the play open. If the same song is recognized again within 3 minutes, it continues the same play, so a song is not counted twice. The silent time is not counted.
- **Stale recognitions.** If no recognition arrives for 4 minutes (the loop's longest wait plus margin), the clock stops. Time never grows for music nobody heard. In that rare case, at most those 4 minutes are credited.
- **No double counting with the phone.** Ambient listens only while the phone itself plays nothing, so a Spotify song from the phone's speaker is never also an ambient play.
- **Relay unchanged.** The Mirror receives ambient exactly as before; the recorder is fed from the same point, wrapped so it cannot affect recognition.

**Counting.** Recognition never states a track length, and the owner cannot skip music in the room. So a song heard for 30 s or more is qualified; a shorter one (a jingle) is kept but not counted. The phone (`PlayRules`) and the Vault agree: the Vault stores ambient plays with q1's natural-end code (`reason_end` 1, migration `20261215090000_lde4c_ambient_ingest.sql`).

**Consent.** The notice is now version 3 and mentions ambient. Recording pauses until the owner accepts it again ("Review the updated notice…"). The Ambient source is on by default and can be switched off on its own.

**Known limitations:**
- Music recognized from another of the owner's devices (Spotify on a computer near the phone) is counted as ambient. If that Spotify history is also imported, the song is counted twice. The Vault does not merge sources (m0).
- Time is measured from the first recognition, so the start of a song heard before Ambient matched it is not counted.
- Tests: `AmbientRecorderTests` (phone), `scripts/lde/db/ambient-ingest.test.mjs` (Vault).
