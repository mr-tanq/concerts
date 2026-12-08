package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.model.RawPlaybackState

/** What the engine knows about its own durability. Shown on the recorder screen; never contains track data. */
data class EngineHealth(
    val started: Boolean,
    /** Finished plays held in memory because the last commit failed; retried on every step. */
    val pendingPlays: Int,
    val consecutiveFailures: Int,
    /** Finished plays lost because the retry buffer overflowed while storage kept failing. */
    val lostUnpersisted: Long,
    /** Exception class of the last storage failure, or null. */
    val lastFailure: String?,
    /** A delete-all was requested but has not reached storage yet. */
    val deletePending: Boolean,
    /** A settings change is applied in memory but not yet saved. */
    val settingsUnsaved: Boolean,
)

/** Work counters for the battery benchmark (docs/lde/COMPANION_BATTERY.md). Counts only. */
data class EngineCounters(
    val observations: Long,
    val ticks: Long,
    val commits: Long,
    /** Steps whose checkpoint did not change: no database write at all. */
    val commitsSkipped: Long,
    /** Finished plays written to the outbox (LDE.4b schedules an upload only when this grows). */
    val playsStored: Long = 0,
)

/**
 * Tracker + settings + outbox. Pure: the Android ListeningRecorder only adds
 * a thread, the clocks and the boot count. Call it from one thread.
 *
 * Durability rules (tested in RecorderEngineTests):
 *  - The tracker is the source of truth in memory; storage catches up. A
 *    finished play is kept in a retry buffer until a commit that contains
 *    it succeeds, so a failed commit never loses it. Every later step (and
 *    the 30 s tick) retries the buffer together with the current checkpoint.
 *  - Retries are harmless: the store keeps each clientPlayId once, so a
 *    commit that reached disk but still reported failure cannot duplicate.
 *  - If the process dies with plays still buffered, the last durable
 *    checkpoint still has them as open plays under the same clientPlayId;
 *    the next start closes them from that checkpoint (end inferred). They
 *    are degraded, not lost and not duplicated.
 *  - Turning recording (or a source) off takes effect in memory first and
 *    is saved after, so a storage failure cannot keep recording running.
 *    Turning it on is saved first, so a failure cannot start it.
 *  - Delete-all clears memory first (open plays and the retry buffer), so
 *    nothing deleted can be written back; if storage fails, the delete is
 *    retried before any other write.
 *  - Nothing here throws on a storage failure; failures are counted in [health].
 *
 * Battery rules (tested in RecorderBatteryTests):
 *  - No write when nothing changed: a step whose finished plays, counters
 *    and checkpoint are unchanged commits nothing. An idle (paused,
 *    buffering) play's clock fields are not part of the checkpoint, so a
 *    long pause costs no writes; the tracker's resume rule for idle plays
 *    does not need them.
 *  - No timer when nothing can change: [nextWakeDelayMs] is null while no
 *    play is open, so the Android side schedules no tick at all.
 */
/**
 * A delete-all request that survives process death (LDE.4b durability fix).
 * Kept outside the database (a marker file on the phone), because it matters
 * exactly when the database cannot be written. Implementations throw a
 * RuntimeException on failure.
 */
interface DeleteIntent {
    fun isSet(): Boolean
    fun set()
    fun clear()

    companion object {
        /** In memory only: the LDE.4a behaviour (tests, or when no file can be used). */
        val NONE = object : DeleteIntent {
            override fun isSet() = false
            override fun set() {}
            override fun clear() {}
        }
    }
}

class RecorderEngine(
    private val store: RecorderStore,
    newId: () -> String,
    utcOffsetMin: (Long) -> Int,
    config: TrackerConfig = TrackerConfig(),
    private val maxPending: Int = MAX_PENDING,
    private val deleteIntent: DeleteIntent = DeleteIntent.NONE,
) {
    private val tracker = PlayTracker(newId, utcOffsetMin, config)

    /** Recording is off until settings have been read from storage. */
    var settings: RecorderSettings = RecorderSettings()
        private set
    private var started = false
    private var bootCount = -1

    private val pending = mutableListOf<CompletedPlay>()
    private var pendingEmpty = 0
    private var deletePending = false
    /** The durable delete marker must still be removed; nothing new is written until it is. */
    private var intentToClear = false
    private var settingsDirty = false
    private var consecutiveFailures = 0
    private var lostUnpersisted = 0L
    private var lastFailure: String? = null

    private val records: (String) -> Boolean = { settings.records(it) }
    private var lastElapsedMs = Long.MIN_VALUE

    /** The checkpoint as last written, in its comparable form; null = unknown, write next time. */
    private var committedCheckpoint: List<OpenPlay>? = null
    private var observations = 0L
    private var ticks = 0L
    private var commits = 0L
    private var commitsSkipped = 0L
    private var playsStored = 0L

    fun counters() = EngineCounters(observations, ticks, commits, commitsSkipped, playsStored)

    /** True once settings have been read. Before that, nothing is known and the caller should keep feeding. */
    val isStarted: Boolean get() = started

    /**
     * When the Android side should call [tick] next, or null for "not until
     * something happens". Failures retry with backoff (30 s doubling to 15 min).
     */
    fun nextWakeDelayMs(now: Clock): Long? {
        if (!started || needsFlush()) {
            val shift = (consecutiveFailures - 1).coerceIn(0, 5)
            return (RETRY_BASE_MS shl shift).coerceAtMost(RETRY_MAX_MS)
        }
        if (!settings.enabled) return null
        return tracker.nextDeadlineMs(now)
    }

    private fun needsFlush() = pending.isNotEmpty() || pendingEmpty > 0 || deletePending || intentToClear || settingsDirty

    fun health() = EngineHealth(started, pending.size, consecutiveFailures, lostUnpersisted, lastFailure,
        deletePending || intentToClear, settingsDirty)

    fun hasOpenPlays() = tracker.openPlays().isNotEmpty()

    /**
     * Calls can arrive with readings taken slightly out of order (a queued
     * observation behind a tick); never let the monotonic clock run back.
     */
    private fun monotonic(now: Clock): Clock {
        if (now.elapsedMs < lastElapsedMs) return Clock(lastElapsedMs, now.wallMs)
        lastElapsedMs = now.elapsedMs
        return now
    }

    /** Recovers whatever was open when the Companion last stopped. Retried by later calls if storage is unreadable. */
    fun start(bootCount: Int, now: Clock): StepResult {
        this.bootCount = bootCount
        return ensureStarted(now) ?: StepResult()
    }

    /** Null while storage cannot be read: nothing is recorded until it can be. */
    private fun ensureStarted(now: Clock): StepResult? {
        if (started) return StepResult()
        // A delete requested before the process died (or the phone rebooted)
        // and never confirmed by storage is carried out before anything else.
        if (!deletePending && runCatching { deleteIntent.isSet() }.getOrDefault(false)) {
            deletePending = true
            intentToClear = true
        }
        val loaded: RecorderSettings
        val persisted: List<OpenPlay>
        try {
            if (deletePending) { store.deleteAll(); deletePending = false }
            loaded = if (settingsDirty) settings else store.loadSettings()
            persisted = store.loadOpenPlays()
        } catch (e: RuntimeException) {
            failed(e)
            return null
        }
        settings = loaded
        // What is on disk now: if nothing changes, starting writes nothing.
        committedCheckpoint = checkpointKey(persisted)
        tracker.currentBoot = bootCount
        lastElapsedMs = now.elapsedMs
        val restored = tracker.restore(persisted, bootCount, now)
        started = true
        // A play from a source that has since been turned off is not stored.
        val kept = restored.completed.filter { records(it.source) }
        val r = StepResult(kept, restored.droppedEmpty, restored.discarded + restored.completed.size - kept.size)
        return persist(r + tracker.tick(now, records))
    }

    fun observe(observations: List<Observation>, now: Clock): StepResult {
        this.observations++
        val startup = ensureStarted(now) ?: return StepResult()
        // Checked when the observation is processed, not when it was queued:
        // anything queued behind "turn off" is ignored.
        if (!settings.enabled) { flushIfNeeded(); return startup }
        return startup + persist(tracker.observe(observations, monotonic(now), records))
    }

    fun tick(now: Clock): StepResult {
        ticks++
        val startup = ensureStarted(now) ?: return StepResult()
        if (!settings.enabled) { flushIfNeeded(); return startup }
        return startup + persist(tracker.tick(monotonic(now), records))
    }

    /**
     * Applies new settings. Returns true when they are also saved. A play in
     * progress for a source that has just been turned off is discarded, as if
     * never observed; plays that had already finished are kept.
     */
    fun updateSettings(new: RecorderSettings): Boolean {
        val old = settings
        val reduces = !new.enabled || SourcePolicies.ALL.any { old.records(it.source) && !new.records(it.source) }
        if (reduces) {
            // Fail safe: stop first, save after.
            settings = new
            settingsDirty = true
            if (started) {
                if (!new.enabled) tracker.discardAll() else tracker.discardUnrecorded(records)
            }
            return flush()
        }
        // Fail closed: nothing starts unless the choice is saved.
        try {
            store.saveSettings(new)
        } catch (e: RuntimeException) {
            failed(e)
            return false
        }
        settings = new
        settingsDirty = false
        if (started) persist(tracker.discardUnrecorded(records))
        return true
    }

    /**
     * Deletes every stored play and forgets the plays in progress and any
     * buffered plays. Returns true when storage confirmed the delete; if not,
     * it is retried before anything else is written.
     */
    fun deleteAll(): Boolean {
        tracker.discardAll()
        pending.clear()
        pendingEmpty = 0
        deletePending = true
        committedCheckpoint = null
        // Durable first: if the process dies before storage confirms, the
        // next start deletes. If even the marker cannot be written, the
        // request is still held in memory and retried (as in LDE.4a).
        intentToClear = try { deleteIntent.set(); true } catch (e: RuntimeException) { false }
        return flush()
    }

    /** True while a delete-all has not yet been confirmed by storage (also blocks uploads). */
    val deleteRequested: Boolean get() = deletePending || intentToClear

    private fun persist(r: StepResult): StepResult {
        for (p in r.completed) {
            if (pending.size >= maxPending) lostUnpersisted++ else pending += p
        }
        pendingEmpty += r.droppedEmpty
        flush()
        return r
    }

    private fun flushIfNeeded() {
        if (needsFlush()) flush()
    }

    /** The checkpoint without the clock fields of idle plays, which change on every tick but carry nothing. */
    private fun checkpointKey(open: List<OpenPlay>): List<OpenPlay> = open.map {
        if (it.lastState == RawPlaybackState.PLAYING) it
        else it.copy(lastElapsedMs = 0, lastWallMs = 0)
    }

    /** One attempt to bring storage up to date with memory. */
    private fun flush(): Boolean {
        try {
            if (deletePending) {
                store.deleteAll()
                deletePending = false
                committedCheckpoint = null
            }
            // Until the marker is gone, a restart would run the delete again,
            // so nothing new may be stored before it is removed: then a
            // repeated delete can only remove what the owner asked to delete.
            if (intentToClear) {
                deleteIntent.clear()
                intentToClear = false
            }
            if (settingsDirty) {
                store.saveSettings(settings)
                settingsDirty = false
            }
            // Before a successful start the tracker knows nothing, and an
            // empty checkpoint would overwrite the durable one.
            if (started) {
                val open = tracker.openPlays()
                val key = checkpointKey(open)
                if (pending.isEmpty() && pendingEmpty == 0 && key == committedCheckpoint) {
                    commitsSkipped++
                } else {
                    store.commit(pending.toList(), open, pendingEmpty)
                    commits++
                    playsStored += pending.size
                    committedCheckpoint = key
                    pending.clear()
                    pendingEmpty = 0
                }
            }
            consecutiveFailures = 0
            return true
        } catch (e: RuntimeException) {
            failed(e)
            return false
        }
    }

    private fun failed(e: RuntimeException) {
        consecutiveFailures++
        lastFailure = e.javaClass.simpleName
    }

    companion object {
        /** About a week of heavy listening; beyond this, storage has been failing for days. */
        const val MAX_PENDING = 2_000
        const val RETRY_BASE_MS = 30_000L
        const val RETRY_MAX_MS = 15 * 60_000L
    }
}
