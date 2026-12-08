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
import com.listeningmirror.companion.logic.sync.RunOutcome
import com.listeningmirror.companion.logic.sync.SyncBlock
import com.listeningmirror.companion.logic.sync.SyncCodec
import com.listeningmirror.companion.logic.sync.SyncGate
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

    private fun dir(ctx: Context) = File(ctx.applicationContext.noBackupFilesDir, "history").apply { mkdirs() }

    // ------------------------------------------------------------- state

    fun settings(ctx: Context): SyncSettings =
        SyncCodec.decodeSettings(runCatching { File(dir(ctx), "settings.txt").readText() }.getOrNull())

    fun saveSettings(ctx: Context, s: SyncSettings) {
        AtomicFile.write(File(dir(ctx), "settings.txt"), SyncCodec.encodeSettings(s).toByteArray())
        reschedule(ctx)
    }

    fun status(ctx: Context): SyncStatus =
        SyncCodec.decodeStatus(runCatching { File(dir(ctx), "status.txt").readText() }.getOrNull())

    private fun saveStatus(ctx: Context, s: SyncStatus) {
        try { AtomicFile.write(File(dir(ctx), "status.txt"), SyncCodec.encodeStatus(s).toByteArray()) }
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
     * Called by the recorder when new plays reach the outbox. With
     * activation off it returns at once; otherwise it makes sure a job
     * exists (one JobScheduler query, a few times a day at most).
     */
    fun nudge(ctx: Context) {
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return
        try {
            val js = ctx.getSystemService(JobScheduler::class.java) ?: return
            if (js.getPendingJob(JOB_ID) == null) reschedule(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "nudge failed: ${e.javaClass.simpleName}")
        }
    }

    /** Recomputes the single job from the plan: schedules it, or cancels it (no job while nothing can or needs to be sent). */
    fun reschedule(ctx: Context, continuing: Boolean = false, now: Boolean = false) {
        val js = ctx.getSystemService(JobScheduler::class.java) ?: return
        val b = block(ctx)
        val pending = if (b != null) 0L else runCatching { SqliteRecorderStore.get(ctx).pendingCount() }.getOrDefault(1L)
        val plan = SyncPlanner.plan(b, pending, settings(ctx), status(ctx).lastSuccessWallMs, System.currentTimeMillis(), continuing)
        if (plan == null) {
            js.cancel(JOB_ID)
            return
        }
        js.schedule(jobInfo(ctx, if (now) plan.copy(minLatencyMs = 0) else plan))
    }

    fun syncNow(ctx: Context) = reschedule(ctx, now = true)

    private fun jobInfo(ctx: Context, p: JobPlan): JobInfo =
        JobInfo.Builder(JOB_ID, ComponentName(ctx, HistorySyncJobService::class.java))
            .setRequiredNetworkType(if (p.unmeteredOnly) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
            .setRequiresBatteryNotLow(p.requiresBatteryNotLow)
            .setPersisted(p.persisted)
            .setMinimumLatency(p.minLatencyMs)
            .setBackoffCriteria(p.backoffInitialMs, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build()

    // --------------------------------------------------------------- run

    /** One job run. Never throws. */
    fun runOnce(ctx: Context, shouldStop: () -> Boolean): RunOutcome = synchronized(LOCK) {
        if (block(ctx) != null) return RunOutcome.BLOCKED
        val credential = HistoryCredentialStore(ctx).load() ?: return RunOutcome.BLOCKED
        val store = try { SqliteRecorderStore.get(ctx) } catch (e: Exception) { return RunOutcome.RETRY }
        val report = SyncRunner(store, HistoryIngestClient()).run(credential) {
            // Stop between batches if the system withdrew the job, or a delete
            // was requested meanwhile.
            shouldStop() || runCatching { deleteIntent(ctx).isSet() }.getOrDefault(true)
        }
        saveStatus(ctx, status(ctx).after(report, System.currentTimeMillis()))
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
        saveStatus(ctx, status(ctx).copy(credentialRejected = false, lastResult = "paired"))
        reschedule(ctx)
        return null
    }

    /** Forgets this phone's upload key and stops uploads. Recorded plays stay on the phone. */
    fun unpair(ctx: Context) {
        HistoryCredentialStore(ctx).clear()
        saveStatus(ctx, status(ctx).copy(credentialRejected = false, lastResult = "unpaired"))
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
