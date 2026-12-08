# Companion battery audit (1.5-battery)

**Goal:** the least battery use possible without losing listening accuracy, durability, privacy or any Mirror behaviour.

**Target:** the LDE.4a recorder adds **less than 1 % battery per 24 hours**. This must be confirmed on a real device with the protocol in §5.

This page covers:
- §1 the audit of every Companion component that does periodic, background or network work;
- §2 what this release changes and why Mirror cannot tell the difference;
- §3 what was deliberately not changed (owner decisions);
- §4 the benchmarks;
- §5 the real-device measurement protocol;
- §6 the design for the future upload (LDE.4b).

## 1. Audit

Two facts frame everything below:
- **No wake locks or alarms.** The Companion holds no wake locks, sets no alarms and uses no JobScheduler or WorkManager. A unit test (`TransportBatteryStaticChecks`) keeps it that way.
- **Timers stop in deep sleep.** Every timer is a `Handler.postDelayed` or `Thread.sleep`. Both run on the uptime clock, so they **stop while the CPU is in deep sleep** and never wake the device. This is why the Companion is Doze-compatible. It also means the costs below occur only while something else keeps the CPU awake: the screen, a playing media app (players hold their own wake lock), or the microphone service.

| Component | Trigger | Before (1.4) | Cost driver | After (1.5) |
|---|---|---|---|---|
| `PlaybackRelayForegroundService` | Always, while Notification Access is on | A `specialUse` foreground service. It does no work itself; it only keeps the process alive. | Notification only | **Unchanged.** Required for background observation (see §3). |
| `MediaNotificationListenerService` + `AndroidMediaSessionProvider` | MediaController callbacks | Event-driven; no polling | A snapshot per callback, for any session | **Unchanged.** Already event-driven. |
| Relay heartbeat (`RelayPublisher`) | Every 20 s while the CPU is awake | Ran **even when nothing was playing**, re-sending "nothing" every 20 s (≈ 180 HTTPS requests per awake hour) | Radio wake-up and tail, TLS, CPU | Runs only while a state is shown or the last publish failed. It sleeps after "nothing" is accepted, and the next state change wakes it. |
| Relay publishes on events | Each provider snapshot, debounced 750 ms | Sent even when the selected state had not changed (other sessions' callbacks, position re-reports) | As above | Skipped when Mirror would render the same state (§2) |
| Ambient-clear spam | Recognition loop, every 5 s while the phone plays media and ambient is armed | Each `onAmbientState(null)` triggered a publish: **≈ 720 extra HTTPS requests per playing hour** | As above | "Nothing" after "nothing" is no change, so nothing is sent |
| Per-request overhead (relay and ambient control) | Every request | A Keystore decrypt (an IPC to the keystore daemon), a new TCP and TLS connection (`disconnect()` closed the socket), and (relay only) a rename of the sequence file | CPU, flash, handshake bytes and radio time | Secret decrypted once per process; connections reused through the platform keep-alive pool; sequence file written once per 100 publishes |
| Ambient control poll (`AmbientRecognitionService`) | Every 3 s, **only after the owner arms ambient** | ≈ 1,200 HTTPS requests per awake hour | Radio and TLS | Same interval (latency is a Mirror feature; see §3), but each poll is now cheap: reused connection, no decrypt |
| Ambient recognition loop | Microphone capture while armed and nothing plays on the phone | Adaptive (6 s to 180 s between samples) | Microphone, CPU (FFT) | **Unchanged.** Owner-armed and visible. |
| Concert reminders | Every 30 min after 09:00, while the service runs | One conditional GET (ETag; usually 304) | Radio | **Unchanged.** At most about 30 small requests a day, and none in deep sleep. |
| Recorder timer (LDE.4a) | A fixed 30 s tick | Ran all day while the listener was connected, **even with recording off** (2,880 wake-ups a day) | CPU wake-ups | Event-driven. No timer while nothing is open or recording is off; 30 s only while something is **playing**; one wake-up at the idle timeout while paused; retries back off from 30 s to 15 min. |
| Recorder writes | Every tick and every observation | A SQLite transaction every time, even when nothing changed: it deleted and re-inserted every checkpoint row and rewrote the counters, under a rollback journal (several fsyncs and journal file create/delete) | Flash writes and fsyncs | No write when nothing changed (including a whole pause and start-up); only the checkpoint rows and counters that moved; WAL with `synchronous=FULL` (one fsync per commit) |
| Recorder input | Every provider snapshot | Handed to the recorder thread even with recording off | Allocation, thread hop | Not forwarded while recording is off. The latest snapshot is replayed when the owner turns recording on, so a track already playing is not missed. |
| Allocation | Every observation | A `Regex` compiled on every title comparison | Garbage collection | Compiled once |

## 2. What changed, and why behaviour is identical

**Mirror's contract.** These rules come from `js/relay-config.js` and `js/android-listening-provider.js`:
- Mirror shows the stored relay state while the row is younger than 60 s, and nothing once it is older.
- Mirror interpolates a playing position from `capturedAt` itself.

Every relay change below follows from those two rules:
- **"Nothing" after accepted "nothing" is skipped.** The row already says nothing, and once it ages out Mirror shows nothing anyway.
- **The heartbeat sleeps once "nothing" is accepted.** It is needed only to keep a *shown* state fresh. It keeps running while any state is shown, including a paused track, and after a failed publish. A new state, an ambient match, or saving the relay secret wakes it.
- **Failure recovery is never suspended.** Every publish attempt ends as accepted or failed (`RelayAttemptState`). A failed post *and* a relay sequence number that could not be persisted (nothing is sent) both count as failures. A failure forgets what the relay last accepted, keeps or wakes the heartbeat, even one that was sleeping after an accepted "nothing", and schedules the 2 s / 5 s / 15 s retries; after that, the heartbeat retries every 20 s until an attempt is accepted.
- **The recorder database is opened lazily** (`LazyRecorderStore`). If it cannot be opened when the Companion starts, the recorder still exists, reports the failure on its screen, and retries the open on its own timer (30 s, doubling to 15 min). No media event is needed, and once it starts there is no timer while nothing is playing. A failed open closes its handle, so retries leak nothing.
- **An unchanged state is not re-sent** (`RelayPublishPolicy.sameForMirror`). "Unchanged" means every field is equal except `capturedAt`, and the position is within 1 s of where Mirror's own interpolation puts it. A seek, pause, resume, track change, artwork change or duration change is always sent. The heartbeat still re-anchors the position every 20 s from the freshest snapshot.
- **The first publish after start is still immediate.** The stored row may hold an older state.

**Transport:**
- **Sequence numbers:** `publish_playback` accepts any sequence greater than the stored one, so gaps are harmless. The Companion now persists a *ceiling* 100 numbers ahead, before handing out any number below it. After a crash or restart it continues above the ceiling, so a value is never reused. A failed write still fails the publish (fail closed). An existing counter file is read as a ceiling, which is equally safe.
- **The secret is cached in memory, process-wide.** `save()` and `clear()` update the cache. A failed decrypt is not cached.
- **Connections are reused:** the response or error body is read to the end and the stream closed. `disconnect()` is called only after an exception.

**Recorder:**
- **No commit when nothing changed.** For this comparison, an idle play's clock fields (`lastElapsedMs`, `lastWallMs`) are excluded from the checkpoint. On start the engine compares against what it just read, so a start with nothing to do writes nothing.
- **A new resume rule for idle plays, so pauses need no checkpoint writes.** A paused play's position cannot move, so its checkpoint stays valid however old it is:
  - it is resumed after a process death if the idle timeout has not passed and the app is at the same position, within ±5 s;
  - if restored after the timeout, it ends as `pause_timeout` when audio was last heard, which is an observed end;
  - if it played on while the Companion was dead, it ends at the checkpoint: unobserved time is never credited.
- **Durability is unchanged:**
  - at most 30 s of *playing* time can be lost;
  - finished plays are never lost to a failed write (the retry buffer from the hardening pass);
  - WAL keeps `synchronous=FULL`;
  - after delete-all, the WAL is checkpointed and truncated, so deleted plays do not linger in the `-wal` file.

**Diagnostics:** the recorder screen shows the recorder's work counters (events, wake-ups, writes, writes skipped). The relay settings screen shows requests sent and skipped, and whether the heartbeat is sleeping. Both are counts only, for the benchmark.

## 3. Deliberately not changed (owner decisions)

Each of these would save more battery, but would change what Mirror does or what the Companion guarantees.

| # | Option | Saving | Behaviour cost |
|---|---|---|---|
| B1 | Stop the heartbeat after a track has been **paused** for N minutes (e.g. 10) | No relay traffic during long pauses while the CPU is awake | Mirror drops the paused track about N + 1 minutes after the pause, instead of showing it until the Companion stops |
| B2 | Ambient control poll every 3 s while the screen is on, every 15–30 s while it is off | Up to 90 % of control requests while armed | Remote ambient on/off from Mirror can take up to 15–30 s with the phone screen off |
| B3 | Recorder checkpoint every 60 s instead of 30 s | Halves recorder writes during playback | Up to 60 s (instead of 30 s) of playing time lost if the process dies |
| B4 | Stop concert-reminder checks after the evening (e.g. 21:00) | 2–4 small requests a day | A reminder for a concert added late in the day is not sent |
| B5 | A push channel (Supabase Realtime) instead of polling ambient control | Most of the remaining control traffic | Needs a WebSocket client: either a new dependency (not allowed) or a hand-written client (risk) |

The relay foreground service itself must stay. Without it, Android may suspend MediaSession observation in the background. That would break both the Mirror and the recorder.

## 4. Benchmarks

### Synthetic (unit tests, run in CI on every change)

`RecorderBatteryTests.aTypicalDayStaysWithinTheWakeupAndWriteBudget` simulates one day:
- 3 h of listening (4-minute tracks, events only at track changes, like Spotify), plus 2 × 20 min of pauses;
- the rest of the day silent.

Measured on this branch:

| Per synthetic day | 1.4 (fixed tick, write every step) | 1.5 (this release) | Test bound |
|---|---|---|---|
| Plays recorded | 45 | 45 (all qualified) | exactly 45 |
| Recorder wake-ups | 2,880 (every 30 s, all day) | **360** (only while playing, when the player already keeps the CPU awake) | 350–370; at least 4× fewer |
| SQLite commits | ≈ 2,930 (every tick and event, rollback journal) | **410** (WAL, one fsync each) | ≤ 420 |
| Wake-ups during silence or pauses | ~2,520 | **0** (plus one per pause that reaches the idle timeout) | 0 |

Other tests pin each rule:
- no timer while nothing is open or recording is off;
- 30 s only while playing;
- one wake-up per paused play;
- no writes for repeated callbacks, other apps or pauses;
- retry backoff of 30 s, 1, 2, 4, 8 and 15 min;
- paused plays survive a process death without idle checkpoints.

On the relay side:
- `RelayPublishPolicyTests`: when a state is "unchanged", and when the heartbeat may sleep;
- `RelayRecoveryTests`: a sequence-persistence or network failure keeps or wakes the heartbeat, retries with bounded backoff, and recovers;
- `RecorderOpenRetryTests`: an unopenable database gives 30 s → 15 min retries driven by ticks alone, then full recovery (including a play left open before a reboot) and no timer when idle;
- `SequenceReservationTests`: one write per 100 values, no reuse after a restart, fail closed;
- static checks: connection reuse, a single secret decrypt, and no wake locks or alarms anywhere.

### Estimates (to be replaced by the §5 measurements)

These are order-of-magnitude figures, not measurements.

**Recorder, per day** (the synthetic day above):
- 410 commits × about 2–5 ms of CPU ≈ 1–2 s of CPU in total.
- ≈ 360 timer callbacks of well under 1 ms each.
- Even at 1 W while running, that is ≤ about 3 J ≈ 0.2 mAh. A 3,900 mAh phone's 1 % is 39 mAh, so this is about **0.005 % per day, roughly 200× below the target.**
- The recorder adds no wake-ups of its own: it only runs while a player already holds the CPU awake, and it makes no network requests.

**Relay, per awake hour:**

| Situation | 1.4 HTTPS requests | 1.5 HTTPS requests |
|---|---|---|
| Nothing playing | ≈ 180 | **≈ 0** |
| Playing | ≈ 180 + events | ≈ 180 + changed events |
| Playing with ambient armed | ≈ 900 | **≈ 180** |

The TLS handshakes and Keystore decrypts behind those requests drop to roughly one per connection lifetime and one per process.

## 5. Real-device measurement protocol

**What it measures:**
- the target: recorder-attributable use under 1 % per 24 h;
- that 1.5 is no worse than 1.4 overall.

**What it needs:** `adb` and the phone. No paid tools. Battery Historian is optional, free and open source, and runs on the computer, not in the app. Record only numbers, never track names.

**Before each run:**
1. Charge to ≥ 90 %, then unplug and keep the phone unplugged. On a USB-connected phone, use `adb shell dumpsys battery unplug` and restore with `adb shell dumpsys battery reset`.
2. Close other heavy apps. Use the same network, brightness and location settings for every run.
3. `adb shell dumpsys batterystats --reset`.

**After each run:**
- `adb shell dumpsys batterystats --charged com.listeningmirror.companion > run-NAME.txt`. Read:
  - the Companion UID's *Estimated power use* (mAh);
  - CPU time;
  - *Mobile/Wi-Fi radio active* time;
  - network packets;
  - the wake lock section, which should be empty for this app.
- Read the screen counters: on the recorder screen, the *work* line; on the relay settings screen, requests sent / skipped and the heartbeat state.

| Run | Duration | Setup | Pass criterion |
|---|---|---|---|
| R1 idle | 24 h | Recording ON, nothing played, ambient not armed, screen mostly off | Recorder *work* shows **0 wake-ups and 0 writes**. Companion UID mAh ≤ the 1.4 baseline. |
| R2 playback, recorder ON | 1 h | Spotify playing, screen off | Recorder: about 120 wake-ups and about 120–130 writes; `played_ms` accurate (see the recorder soak) |
| R3 playback, recorder OFF | 1 h | Same as R2, recorder off | Recorder: 0 wake-ups. **Recorder share = (R2 − R3) Companion mAh, scaled to the day's listening hours: must be < 1 % of capacity (< 39 mAh for 3,900 mAh)** |
| R4 paused | 1 h | A track paused, screen on | Recorder: ≤ 1 wake-up and 0 writes after the pause. Relay: heartbeat continues (paused state shown; owner decision B1). |
| R5 nothing shown | 30 min | No media session, screen on | Relay settings: heartbeat **sleeping**, requests sent not increasing |
| R6 ambient armed | 1 h | Ambient armed, Spotify playing | Relay requests about 180 + events, not about 900 |
| R7 A/B whole app | 24 h each | 1.4 vs 1.5 on a typical day | 1.5 ≤ 1.4 for Companion UID mAh and radio-active time |

If any run fails, note the counters and the batterystats excerpt for the Companion UID (no track data) and investigate before LDE.4b.

## 6. Designing LDE.4b uploads for battery

> Implemented in LDE.4b (activation disabled): see [HISTORY_SYNC.md §5](HISTORY_SYNC.md#5-scheduling-and-battery). Differences from this design: one-shot jobs re-planned after each run (6 h after the last success) instead of a periodic job; no gzip (PostgREST does not accept compressed request bodies), plain JSON under 200 KB; no relay piggyback.

The recorder's outbox is already the right shape for efficient upload. For LDE.4b:
- **Batches, not streams:** one HTTPS request carries up to 100 plays, the vault's existing batch limit, as one gzip-compressed JSON array. Plays are never uploaded one by one, and never on the play's own event.
- **When to upload:** schedule with the platform `JobScheduler` (built in, no dependency). Constraints:
  - any network (prefer unmetered when more than about 500 plays are pending);
  - `setRequiresBatteryNotLow(true)`;
  - persisted across reboots.

  Run it at most every 6 hours, or sooner when 200 plays are pending. JobScheduler runs jobs in Doze maintenance windows alongside other apps' traffic, so the radio is woken once for many apps and the Companion never holds a wake lock. On top of this, piggyback: if the relay connection is warm (a publish in the last few seconds), an upload due within the hour may run then, sharing the radio tail.
- **Idempotent and resumable:**
  - each play carries its `client_play_id` and `device_seq`;
  - the server answers per item ("accepted" or "duplicate");
  - rows leave the outbox only after that acknowledgement (as in the architecture);
  - a failed batch is retried by JobScheduler's exponential backoff, never by a tight loop.
- **Bounded work:**
  - upload pages through the outbox by `device_seq` (the export already does), so memory stays flat;
  - after a long offline period, at most N batches per job run, so one job never runs for minutes.
- **Single secret, single connection:** reuse `RelayHttp` (keep-alive) and the cached secret, or a separate `history_write` secret cached the same way.
- **Nothing extra while idle:** with an empty outbox the job is not scheduled at all.

**Expected cost:** with about 20–50 plays a day, about one batch request every 6 hours inside a maintenance window, which is negligible next to the relay.
