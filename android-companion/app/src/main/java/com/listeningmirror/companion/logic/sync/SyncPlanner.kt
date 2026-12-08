package com.listeningmirror.companion.logic.sync

/**
 * When the next upload job should run, as JobScheduler constraints.
 * Pure; HistorySync turns a [JobPlan] into a JobInfo (tested in HistorySyncTests).
 */
data class JobPlan(
    /** Earliest start, from now. 0 = as soon as the constraints are met. */
    val minLatencyMs: Long,
    val unmeteredOnly: Boolean,
    /** Low-battery protection: the system does not start (and stops) the job while the battery is low. */
    val requiresBatteryNotLow: Boolean = true,
    /** Survives reboots (needs RECEIVE_BOOT_COMPLETED). */
    val persisted: Boolean = true,
    /** Retries after a failed run: exponential from this value (the system caps it at 5 hours). */
    val backoffInitialMs: Long = SyncPlanner.BACKOFF_INITIAL_MS,
)

object SyncPlanner {
    /** Default synchronisation interval. */
    const val INTERVAL_MS = 6 * 60 * 60_000L
    /** Upload sooner once this many plays are waiting. */
    const val EXPEDITE_PENDING = 200L
    /** After a run that used its whole budget, the next batch of runs follows shortly. */
    const val CONTINUE_MS = 15 * 60_000L
    const val BACKOFF_INITIAL_MS = 30 * 60_000L

    /**
     * Null means: no job at all. That is the case whenever synchronisation
     * may not run, and whenever the outbox is empty, so an idle phone makes
     * no upload requests and holds no scheduled job.
     */
    fun plan(
        block: SyncBlock?,
        pending: Long,
        settings: SyncSettings,
        lastSuccessWallMs: Long?,
        nowWallMs: Long,
        continuing: Boolean = false,
    ): JobPlan? {
        if (block != null || pending <= 0) return null
        val latency = when {
            continuing -> CONTINUE_MS
            pending >= EXPEDITE_PENDING -> 0L
            lastSuccessWallMs == null -> 0L
            else -> {
                val since = nowWallMs - lastSuccessWallMs
                // A clock moved backwards or far forwards: do not wait longer than one interval.
                if (since < 0) INTERVAL_MS else (INTERVAL_MS - since).coerceIn(0L, INTERVAL_MS)
            }
        }
        return JobPlan(latency, settings.unmeteredOnly)
    }

    /** What the arrival of new plays in the outbox should do to the upload job. */
    enum class NudgeAction {
        /** Leave the job as it is. */
        NONE,
        /** No job exists: plan one. */
        SCHEDULE,
        /** A job is waiting for its 6-hour slot but 200 plays are now waiting: re-plan it to run sooner. */
        EXPEDITE,
    }

    /**
     * Called for every new play, so it must stay cheap and must not churn the
     * scheduler: the pending count is only asked for when it could change the
     * answer, and a job already due soon (expedited, continuing, or due now)
     * is never replaced. A job in backoff after failures is left alone too:
     * replacing it would reset JobScheduler's exponential backoff and hammer
     * a failing server. While a run is in progress nothing changes; the run
     * re-plans when it ends.
     *
     * [scheduledLatencyMs] is the waiting job's minimum latency, null when
     * there is no job.
     */
    fun onNewPlays(running: Boolean, scheduledLatencyMs: Long?, inBackoff: Boolean, pending: () -> Long): NudgeAction = when {
        running -> NudgeAction.NONE
        scheduledLatencyMs == null -> NudgeAction.SCHEDULE
        scheduledLatencyMs <= CONTINUE_MS -> NudgeAction.NONE
        inBackoff -> NudgeAction.NONE
        pending() >= EXPEDITE_PENDING -> NudgeAction.EXPEDITE
        else -> NudgeAction.NONE
    }
}
