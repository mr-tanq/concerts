package com.listeningmirror.companion.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import com.listeningmirror.companion.logic.ConcertReminder
import java.time.Duration
import java.time.ZonedDateTime
import java.util.concurrent.atomic.AtomicBoolean

/** Independent, persisted best-effort daily check. No exact-alarm permission,
 * new foreground service, or dependency on media playback. */
class ConcertDayJobService : JobService() {
    private data class Run(val params: JobParameters, val stopped: AtomicBoolean = AtomicBoolean(false))
    private var active: Run? = null
    private val main = Handler(Looper.getMainLooper())

    override fun onStartJob(params: JobParameters): Boolean {
        if (active != null) return false
        val run = Run(params)
        active = run
        val app = applicationContext
        Thread({
            val completed = try {
                ConcertReminders.check(app) { run.stopped.get() }
            } catch (_: Exception) { false }
            main.post {
                if (active !== run || run.stopped.get()) return@post
                active = null
                val nextId = if (params.jobId == JOB_A) JOB_B else JOB_A
                // Alternate IDs so completion of the old job cannot remove
                // its replacement. Persist the successor before finishing.
                val scheduled = schedule(app, nextId, retry = !completed)
                jobFinished(params, !scheduled)
            }
        }, "concert-day-check").start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        val run = active ?: return false
        if (run.params.jobId != params.jobId) return false
        run.stopped.set(true)
        active = null
        return true
    }

    companion object {
        private const val JOB_A = 5_201
        private const val JOB_B = 5_202

        @Synchronized
        fun ensureScheduled(context: Context): Boolean {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return false
            if (scheduler.getPendingJob(JOB_A) != null || scheduler.getPendingJob(JOB_B) != null) return true
            return schedule(context, JOB_A, initial = true)
        }

        private fun schedule(context: Context, id: Int, retry: Boolean = false, initial: Boolean = false): Boolean {
            val scheduler = context.getSystemService(JobScheduler::class.java) ?: return false
            val now = ZonedDateTime.now(ConcertReminder.ZONE)
            val target = ConcertReminder.nextCheck(now, retry, initial)
            val latency = Duration.between(now, target).toMillis().coerceAtLeast(0)
            return try {
                scheduler.schedule(JobInfo.Builder(id, ComponentName(context, ConcertDayJobService::class.java))
                    .setPersisted(true)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setMinimumLatency(latency)
                    .setBackoffCriteria(30 * 60_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                    .build()) == JobScheduler.RESULT_SUCCESS
            } catch (_: Exception) { false }
        }
    }
}
