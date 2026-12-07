package com.listeningmirror.companion.logic.recorder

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
 */
class RecorderEngine(
    private val store: RecorderStore,
    newId: () -> String,
    utcOffsetMin: (Long) -> Int,
    config: TrackerConfig = TrackerConfig(),
    private val maxPending: Int = MAX_PENDING,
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
    private var settingsDirty = false
    private var consecutiveFailures = 0
    private var lostUnpersisted = 0L
    private var lastFailure: String? = null

    private val records: (String) -> Boolean = { settings.records(it) }
    private var lastElapsedMs = Long.MIN_VALUE

    fun health() = EngineHealth(started, pending.size, consecutiveFailures, lostUnpersisted, lastFailure,
        deletePending, settingsDirty)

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
        val startup = ensureStarted(now) ?: return StepResult()
        // Checked when the observation is processed, not when it was queued:
        // anything queued behind "turn off" is ignored.
        if (!settings.enabled) { flushIfNeeded(); return startup }
        return startup + persist(tracker.observe(observations, monotonic(now), records))
    }

    fun tick(now: Clock): StepResult {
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
        return flush()
    }

    private fun persist(r: StepResult): StepResult {
        for (p in r.completed) {
            if (pending.size >= maxPending) lostUnpersisted++ else pending += p
        }
        pendingEmpty += r.droppedEmpty
        flush()
        return r
    }

    private fun flushIfNeeded() {
        if (pending.isNotEmpty() || pendingEmpty > 0 || deletePending || settingsDirty) flush()
    }

    /** One attempt to bring storage up to date with memory. */
    private fun flush(): Boolean {
        try {
            if (deletePending) {
                store.deleteAll()
                deletePending = false
            }
            if (settingsDirty) {
                store.saveSettings(settings)
                settingsDirty = false
            }
            // Before a successful start the tracker knows nothing, and an
            // empty checkpoint would overwrite the durable one.
            if (started) {
                store.commit(pending.toList(), tracker.openPlays(), pendingEmpty)
                pending.clear()
                pendingEmpty = 0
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
    }
}
