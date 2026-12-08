package com.listeningmirror.companion.android

import android.app.job.JobParameters
import android.app.job.JobService
import com.listeningmirror.companion.logic.sync.RunOutcome

/**
 * LDE.4b: the only place uploads happen. JobScheduler starts it when the
 * constraints hold (network, battery not low) inside a maintenance window;
 * the work runs on a short-lived background thread and ends with
 * jobFinished. A transient failure asks the system to retry with its
 * exponential backoff; success re-plans the next job, or none when the
 * outbox is empty.
 */
class HistorySyncJobService : JobService() {
    @Volatile private var stopped = false

    override fun onStartJob(params: JobParameters): Boolean {
        stopped = false
        val ctx = applicationContext
        if (HistorySync.block(ctx) != null) {
            HistorySync.reschedule(ctx)   // cancels: nothing may run
            return false
        }
        Thread({
            val outcome = try { HistorySync.runOnce(ctx) { stopped } } catch (e: Exception) { RunOutcome.RETRY }
            if (stopped) return@Thread   // onStopJob already asked the system to reschedule
            val retry = outcome == RunOutcome.RETRY
            jobFinished(params, retry)
            if (!retry) {
                try { HistorySync.reschedule(ctx, continuing = outcome == RunOutcome.MORE) } catch (e: Exception) { }
            }
        }, "lde-history-sync").start()
        return true
    }

    /** Constraints no longer met (e.g. the battery became low): stop between batches and retry later. */
    override fun onStopJob(params: JobParameters): Boolean {
        stopped = true
        return true
    }
}
