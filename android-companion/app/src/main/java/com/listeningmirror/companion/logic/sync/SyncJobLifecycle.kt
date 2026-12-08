package com.listeningmirror.companion.logic.sync

import java.util.concurrent.atomic.AtomicInteger

/**
 * LDE.4b: the JobService lifecycle, kept pure so it is unit-tested
 * (HistorySyncTests, SyncJobLifecycleTests). One process-wide instance.
 *
 * JobScheduler can call back in awkward orders: onStopJob while the worker
 * thread is mid-request, a new onStartJob for the same job id while the
 * worker of a stopped execution is still finishing its last request, a
 * cancel (pause, unpair) at any time, or an onStopJob for an execution that
 * has already finished. The rules:
 *  - Every start is its own execution with its own stop flag; stopping one
 *    never resumes, finishes or reschedules another.
 *  - At most one upload run at a time across all executions; a newer
 *    execution waits for an older, stopped one to reach its next batch
 *    boundary.
 *  - Each execution ends exactly once: finished by its worker (one
 *    jobFinished, then a re-plan unless the system retries), or stopped by
 *    the system (no jobFinished, no re-plan: the system owns the job then).
 *  - A stop for an execution that is unknown or already finished answers
 *    false, so the system schedules nothing extra.
 */
class SyncJobLifecycle(private val launch: (Runnable) -> Unit) {

    private class Execution(
        val params: Any,
        val work: (shouldStop: () -> Boolean) -> RunOutcome,
        val finish: (retry: Boolean) -> Unit,
        val replan: (RunOutcome) -> Unit,
    ) {
        val state = AtomicInteger(RUNNING)
        val stopped: Boolean get() = state.get() != RUNNING
    }

    private val active = ArrayList<Execution>()
    private val runLock = Any()

    /**
     * True while an execution is running and has not been stopped. A stopped
     * execution's worker may still be finishing its last request, but the
     * system owns the job again, so it does not count.
     */
    val isRunning: Boolean get() = synchronized(active) { active.any { !it.stopped } }

    /** Always true: the work continues on a worker thread. */
    fun onStart(
        params: Any,
        work: (shouldStop: () -> Boolean) -> RunOutcome,
        finish: (retry: Boolean) -> Unit,
        replan: (RunOutcome) -> Unit,
    ): Boolean {
        val ex = Execution(params, work, finish, replan)
        synchronized(active) { active += ex }
        try {
            launch(Runnable { execute(ex) })
        } catch (e: RuntimeException) {
            // No thread: give the job back to the system's backoff.
            synchronized(active) { active.remove(ex) }
            if (ex.state.compareAndSet(RUNNING, FINISHED)) ex.finish(true)
        }
        return true
    }

    /** True asks the system to run the job again later; false when there is nothing (left) to stop. */
    fun onStop(params: Any): Boolean {
        val ex = synchronized(active) { active.lastOrNull { it.params === params } } ?: return false
        return ex.state.compareAndSet(RUNNING, STOPPED)
    }

    private fun execute(ex: Execution) {
        try {
            val outcome = try {
                synchronized(runLock) { if (ex.stopped) RunOutcome.STOPPED else ex.work { ex.stopped } }
            } catch (e: Exception) {
                RunOutcome.RETRY
            }
            // Stopped meanwhile: the system already holds the job (and will
            // retry it); a late jobFinished or re-plan here would be stale.
            if (!ex.state.compareAndSet(RUNNING, FINISHED)) return
            // No longer running before the re-plan, so the re-plan may schedule.
            synchronized(active) { active.remove(ex) }
            val retry = outcome == RunOutcome.RETRY
            try { ex.finish(retry) } catch (e: RuntimeException) { }
            if (!retry) try { ex.replan(outcome) } catch (e: RuntimeException) { }
        } finally {
            synchronized(active) { active.remove(ex) }
        }
    }

    private companion object {
        const val RUNNING = 0
        const val STOPPED = 1
        const val FINISHED = 2
    }
}
