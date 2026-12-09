package com.listeningmirror.companion.android

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.util.Log
import com.listeningmirror.companion.logic.recorder.DeleteIntent
import com.listeningmirror.companion.logic.sync.DeviceCredential
import com.listeningmirror.companion.logic.sync.DeviceToken
import com.listeningmirror.companion.logic.sync.HistorySyncActivation
import com.listeningmirror.companion.logic.sync.JobPlan
import com.listeningmirror.companion.logic.sync.RunGate
import com.listeningmirror.companion.logic.sync.RunOutcome
import com.listeningmirror.companion.logic.sync.ScheduleFailure
import com.listeningmirror.companion.logic.sync.ScheduleHealth
import com.listeningmirror.companion.logic.sync.ScheduleResult
import com.listeningmirror.companion.logic.sync.SyncBlock
import com.listeningmirror.companion.logic.sync.SyncCodec
import com.listeningmirror.companion.logic.sync.SyncGate
import com.listeningmirror.companion.logic.sync.SyncJobLifecycle
import com.listeningmirror.companion.logic.sync.SyncPlanner
import com.listeningmirror.companion.logic.sync.SyncRunner
import com.listeningmirror.companion.logic.sync.SyncSettings
import com.listeningmirror.companion.logic.sync.SyncStatus
import com.listeningmirror.companion.logic.sync.after
import com.listeningmirror.companion.transport.HistoryIngestClient
import java.io.File

/**
 * LDE.4b: the Android side of history synchronisation. Settings and status
 * live in small files under noBackupFilesDir/history (never backed up); the
 * upload runs only inside a JobScheduler job (HistorySyncJobService), which
 * the system batches into maintenance windows, never with a wake lock or an
 * alarm. While HistorySyncActivation.ACTIVATION_ALLOWED is false every entry
 * point here returns before touching the network or the JobScheduler.
 * Logs carry outcome codes and counts only.
 */
object HistorySync {
    const val JOB_ID = 4_402
    private const val TAG = "LdeHistorySync"
    private val LOCK = Any()
    /** Serialises every read-modify-write of the status file (run, pair, unpair). */
    private val STATUS_LOCK = Any()

    /** The one JobService lifecycle of this process (see SyncJobLifecycle). */
    val jobs = SyncJobLifecycle { Thread(it, "lde-history-sync").start() }

    /**
     * An estimate of the waiting plays, so nudge() need not count the table
     * for every new play: set whenever the real count is taken, raised by
     * each nudge. -1 = unknown (the next check counts).
     */
    @Volatile private var pendingEstimate = -1L

    private fun dir(ctx: Context) = File(ctx.applicationContext.noBackupFilesDir, "history").apply { mkdirs() }

    // ------------------------------------------------------------- state

    fun settings(ctx: Context): SyncSettings =
        SyncCodec.decodeSettings(runCatching { File(dir(ctx), "settings.txt").readText() }.getOrNull())

    fun saveSettings(ctx: Context, s: SyncSettings) {
        AtomicFile.write(File(dir(ctx), "settings.txt"), SyncCodec.encodeSettings(s).toByteArray())
        reschedule(ctx)
    }

    /** The last scheduling failure, or null when the last schedule() succeeded. */
    fun scheduleFailure(ctx: Context): ScheduleFailure? =
        ScheduleHealth.decode(runCatching { File(dir(ctx), "schedule.txt").readText() }.getOrNull())

    private fun recordSchedule(ctx: Context, failure: ScheduleFailure?) {
        val f = File(dir(ctx), "schedule.txt")
        try {
            if (failure == null) { if (f.exists()) f.delete() }
            else AtomicFile.write(f, ScheduleHealth.encode(failure).toByteArray())
        } catch (e: Exception) { Log.w(TAG, "schedule state not saved: ${e.javaClass.simpleName}") }
    }

    fun status(ctx: Context): SyncStatus =
        SyncCodec.decodeStatus(runCatching { File(dir(ctx), "status.txt").readText() }.getOrNull())

    private fun updateStatus(ctx: Context, change: (SyncStatus) -> SyncStatus) = synchronized(STATUS_LOCK) {
        try { AtomicFile.write(File(dir(ctx), "status.txt"), SyncCodec.encodeStatus(change(status(ctx))).toByteArray()) }
        catch (e: Exception) { Log.w(TAG, "status not saved: ${e.javaClass.simpleName}") }
    }

    /**
     * The recorder's durable delete marker (shared with the recorder engine):
     * while it exists, a delete the owner asked for has not been confirmed,
     * and nothing is uploaded.
     */
    fun deleteIntent(ctx: Context): DeleteIntent = FileDeleteIntent(File(ctx.applicationContext.noBackupFilesDir, "lde-recorder.delete-pending"))

    fun block(ctx: Context): SyncBlock? {
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return SyncBlock.ACTIVATION_DISABLED
        return SyncGate.block(
            activationAllowed = true,
            settings = settings(ctx),
            paired = HistoryCredentialStore(ctx).isPaired(),
            credentialRejected = status(ctx).credentialRejected,
            deletePending = runCatching { deleteIntent(ctx).isSet() }.getOrDefault(true),
        )
    }

    // -------------------------------------------------------- scheduling

    /**
     * Called by the recorder when [newPlays] plays reached the outbox. With
     * activation off it returns at once. Otherwise it makes sure a job
     * exists, and moves a job waiting for its 6-hour slot forward once 200
     * plays are waiting: at most one re-plan per crossing, never while a run
     * is in progress or the job is in failure backoff (SyncPlanner.onNewPlays).
     */
    fun nudge(ctx: Context, newPlays: Long = 1) {
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return
        try {
            val js = ctx.getSystemService(JobScheduler::class.java) ?: return
            if (pendingEstimate >= 0) pendingEstimate += newPlays
            val action = SyncPlanner.onNewPlays(
                running = jobs.isRunning,
                scheduledLatencyMs = js.getPendingJob(JOB_ID)?.minLatencyMillis,
                inBackoff = status(ctx).consecutiveFailures > 0,
            ) {
                pendingEstimate.takeIf { it in 0 until SyncPlanner.EXPEDITE_PENDING }
                    ?: SqliteRecorderStore.get(ctx).pendingCount().also { pendingEstimate = it }
            }
            if (action != SyncPlanner.NudgeAction.NONE) reschedule(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "nudge failed: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Recomputes the single job from the plan: schedules it, or cancels it (no
     * job while nothing can or needs to be sent). Never throws for a refused
     * schedule: the failure is recorded (scheduleFailure) and shown, and the
     * next successful schedule clears it.
     */
    fun reschedule(ctx: Context, continuing: Boolean = false, now: Boolean = false): ScheduleResult {
        val js = ctx.getSystemService(JobScheduler::class.java) ?: return ScheduleResult.UNAVAILABLE
        val b = block(ctx)
        val pending = if (b != null) 0L else runCatching { SqliteRecorderStore.get(ctx).pendingCount() }
            .onSuccess { pendingEstimate = it }.getOrDefault(1L)
        val plan = SyncPlanner.plan(b, pending, settings(ctx), status(ctx).lastSuccessWallMs, System.currentTimeMillis(), continuing)
        if (plan == null) {
            js.cancel(JOB_ID)   // also stops a run in progress (pause, unpair, nothing left)
            recordSchedule(ctx, null)
            return ScheduleResult.CANCELLED
        }
        // Replacing the job while it runs would stop the run half-way; the
        // run re-plans itself when it ends.
        if (jobs.isRunning) return ScheduleResult.DEFERRED_RUNNING
        val error = try {
            if (js.schedule(jobInfo(ctx, if (now) plan.copy(minLatencyMs = 0) else plan)) == JobScheduler.RESULT_SUCCESS) null
            else ScheduleHealth.code(null)
        } catch (e: Exception) {
            ScheduleHealth.code(e)
        }
        if (error != null) {
            Log.w(TAG, "upload job not scheduled: $error")
            recordSchedule(ctx, ScheduleFailure(error, System.currentTimeMillis()))
            return ScheduleResult.FAILED
        }
        recordSchedule(ctx, null)
        return ScheduleResult.SCHEDULED
    }

    fun syncNow(ctx: Context): ScheduleResult = reschedule(ctx, now = true)

    private fun jobInfo(ctx: Context, p: JobPlan): JobInfo =
        JobInfo.Builder(JOB_ID, ComponentName(ctx, HistorySyncJobService::class.java))
            .setRequiredNetworkType(if (p.unmeteredOnly) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
            .setRequiresBatteryNotLow(p.requiresBatteryNotLow)
            .setPersisted(p.persisted)
            .setMinimumLatency(p.minLatencyMs)
            .setBackoffCriteria(p.backoffInitialMs, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build()

    // --------------------------------------------------------------- run

    /**
     * The gate re-checked before every request of a run, from fresh state:
     * activation, consent, a pending delete, and that this phone is still
     * paired with the same key the run started with.
     */
    fun runGate(ctx: Context, credential: DeviceCredential) = RunGate {
        block(ctx) ?: if (HistoryCredentialStore(ctx).load() != credential) SyncBlock.NOT_PAIRED else null
    }

    /** One job run. Never throws. */
    fun runOnce(ctx: Context, shouldStop: () -> Boolean): RunOutcome = synchronized(LOCK) {
        if (block(ctx) != null) return RunOutcome.BLOCKED
        val credential = HistoryCredentialStore(ctx).load() ?: return RunOutcome.BLOCKED
        val store = try { SqliteRecorderStore.get(ctx) } catch (e: Exception) { return RunOutcome.RETRY }
        val report = SyncRunner(store, HistoryIngestClient()).run(credential, runGate(ctx, credential), shouldStop)
        pendingEstimate = -1
        updateStatus(ctx) { old ->
            val next = old.after(report, System.currentTimeMillis())
            // A refusal of a key this phone no longer holds (unpaired or paired
            // again during the run) says nothing about the current key.
            if (report.outcome == RunOutcome.UNAUTHORIZED && HistoryCredentialStore(ctx).load() != credential)
                next.copy(credentialRejected = old.credentialRejected) else next
        }
        Log.i(TAG, "run: ${report.outcome} requests=${report.requests} accepted=${report.accepted} " +
            "duplicate=${report.duplicate} rejected=${report.rejected} failure=${report.failure ?: "-"}")
        report.outcome
    }

    // ----------------------------------------------------------- pairing

    /** Pairs this phone with a code from the Vault. Returns null on success, or a short failure code. */
    fun pair(ctx: Context, typedCode: String): String? {
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return "activation_disabled"
        if (!DeviceToken.looksLikeCode(typedCode)) return "bad_code"
        val token = DeviceToken.generate()
        val (deviceId, failure) = HistoryIngestClient().pair(DeviceToken.normalizeCode(typedCode), DeviceToken.sha256Hex(token))
        if (deviceId == null) return failure ?: "failed"
        try {
            HistoryCredentialStore(ctx).save(DeviceCredential(deviceId, token))
        } catch (e: Exception) {
            return "store_failed"   // the device exists in the Vault but has no key here: revoke it there
        }
        updateStatus(ctx) { it.copy(credentialRejected = false, lastResult = "paired") }
        reschedule(ctx)
        return null
    }

    /** Forgets this phone's upload key and stops uploads. Recorded plays stay on the phone. */
    fun unpair(ctx: Context) {
        HistoryCredentialStore(ctx).clear()
        updateStatus(ctx) { it.copy(credentialRejected = false, lastResult = "unpaired") }
        // Stops a run in progress too; its next gate check also sees the key gone.
        ctx.getSystemService(JobScheduler::class.java)?.cancel(JOB_ID)
    }
}

/** A marker file, written atomically and fsynced. Failures surface as RuntimeExceptions. */
class FileDeleteIntent(private val file: File) : DeleteIntent {
    override fun isSet() = file.exists()

    override fun set() {
        try { AtomicFile.write(file, byteArrayOf(1)) } catch (e: java.io.IOException) { throw java.io.UncheckedIOException(e) }
    }

    override fun clear() {
        if (file.exists() && !file.delete()) throw IllegalStateException("marker not removed")
    }
}
