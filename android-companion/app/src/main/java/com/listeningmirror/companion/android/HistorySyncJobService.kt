package com.listeningmirror.companion.android

import android.app.job.JobParameters
import android.app.job.JobService

/**
 * LDE.4b: the only place uploads happen. JobScheduler starts it when the
 * constraints hold (network, battery not low) inside a maintenance window.
 * The lifecycle (one execution per start, one run at a time, exactly one
 * ending per execution, no stale jobFinished or re-plan after a stop) is
 * HistorySync.jobs, a SyncJobLifecycle, unit-tested on the JVM. A transient
 * failure asks the system to retry with its exponential backoff; any other
 * ending re-plans the next job, or none when nothing can or needs to be sent.
 */
class HistorySyncJobService : JobService() {

    override fun onStartJob(params: JobParameters): Boolean {
        val ctx = applicationContext
        // Not allowed to run: end now. The one-shot job is not retried, so
        // no job remains; the next nudge or settings change plans again.
        if (HistorySync.block(ctx) != null) return false
        return HistorySync.jobs.onStart(
            params,
            work = { shouldStop -> HistorySync.runOnce(ctx, shouldStop) },
            finish = { retry -> jobFinished(params, retry) },
            replan = { outcome -> HistorySync.reschedule(ctx, continuing = outcome == com.listeningmirror.companion.logic.sync.RunOutcome.MORE) },
        )
    }

    /** Constraints no longer met (battery low), or cancelled (paused, unpaired): stop between batches. */
    override fun onStopJob(params: JobParameters): Boolean = HistorySync.jobs.onStop(params)
}
