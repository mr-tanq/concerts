package com.listeningmirror.companion.logic.recorder

/**
 * Tracker + settings + outbox. Pure: the Android ListeningRecorder only adds
 * a thread, the clocks and the boot count. Each call ends with one atomic
 * commit, so the outbox always matches what the tracker has decided and the
 * open-play checkpoint is never older than the last call.
 */
class RecorderEngine(
    private val store: RecorderStore,
    newId: () -> String,
    utcOffsetMin: (Long) -> Int,
    config: TrackerConfig = TrackerConfig(),
) {
    private val tracker = PlayTracker(newId, utcOffsetMin, config)
    var settings: RecorderSettings = store.loadSettings()
        private set
    private var started = false

    private val records: (String) -> Boolean = { settings.records(it) }
    private var lastElapsedMs = Long.MIN_VALUE

    /**
     * Calls can arrive with readings taken slightly out of order (a queued
     * observation behind a tick); never let the monotonic clock run back.
     */
    private fun monotonic(now: Clock): Clock {
        if (now.elapsedMs < lastElapsedMs) return Clock(lastElapsedMs, now.wallMs)
        lastElapsedMs = now.elapsedMs
        return now
    }

    /** Recovers whatever was open when the Companion last stopped. */
    fun start(bootCount: Int, now: Clock): StepResult {
        tracker.currentBoot = bootCount
        lastElapsedMs = now.elapsedMs
        val restored = tracker.restore(store.loadOpenPlays(), bootCount, now)
        started = true
        // A play from a source that has since been turned off is not stored.
        val kept = restored.completed.filter { records(it.source) }
        val r = StepResult(kept, restored.droppedEmpty, restored.discarded + restored.completed.size - kept.size)
        return persist(r + tracker.tick(now, records))
    }

    fun observe(observations: List<Observation>, now: Clock): StepResult {
        check(started) { "start() first" }
        if (!settings.enabled) return StepResult()
        return persist(tracker.observe(observations, monotonic(now), records))
    }

    fun tick(now: Clock): StepResult {
        if (!started || !settings.enabled) return StepResult()
        return persist(tracker.tick(monotonic(now), records))
    }

    fun hasOpenPlays() = tracker.openPlays().isNotEmpty()

    /**
     * Changing settings never stores a play in progress for a source that
     * has just been turned off: it is discarded, as if never observed.
     */
    fun updateSettings(new: RecorderSettings): StepResult {
        store.saveSettings(new)
        settings = new
        if (!started) return StepResult()
        if (!new.enabled) return persist(StepResult(discarded = tracker.discardAll()))
        return persist(tracker.discardUnrecorded(records))
    }

    /** Deletes every stored play and forgets the plays in progress. */
    fun deleteAll() {
        tracker.discardAll()
        store.deleteAll()
    }

    private fun persist(r: StepResult): StepResult {
        store.commit(r.completed, tracker.openPlays(), r.droppedEmpty)
        return r
    }
}
