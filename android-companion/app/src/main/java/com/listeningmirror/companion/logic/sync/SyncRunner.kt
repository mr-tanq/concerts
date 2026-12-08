package com.listeningmirror.companion.logic.sync

import com.listeningmirror.companion.logic.recorder.StoredPlay

/**
 * The upload side of the local outbox. Implemented by the recorder's store
 * (SQLite on the phone, in memory in tests).
 */
interface SyncOutbox {
    /** Plays waiting for upload (not acknowledged, not set aside), by device_seq, after [afterSeq]. */
    fun pendingPage(afterSeq: Long, limit: Int): List<StoredPlay>

    /** Removes plays the Vault acknowledged (accepted or duplicate). Atomic. Unknown ids are ignored. */
    fun acknowledge(clientPlayIds: Collection<String>)

    /** Sets aside plays the Vault rejected for good, with the reason code: kept, never resent. Atomic. */
    fun setAside(rejected: Map<String, String>)

    fun pendingCount(): Long
    fun setAsideCount(): Long

    /**
     * Grows every time the outbox is deleted (the owner's delete-all). A run
     * that sees it change stops: plays recorded before the delete must not be
     * sent after it, and the run's view of the outbox is out of date.
     */
    fun deleteGeneration(): Long
}

/**
 * Re-checked before every request of a run, against fresh state: activation,
 * the owner's consent (uploads switched off meanwhile), the pairing (unpaired,
 * or paired again with another key), a pending delete. Null = carry on.
 */
fun interface RunGate {
    fun check(): SyncBlock?

    companion object {
        val OPEN = RunGate { null }
    }
}

/** The network side: one call per batch. Implementations never throw. */
fun interface IngestApi {
    fun upload(credential: DeviceCredential, requestJson: String): UploadResult
}

/** Totals of one run, folded into [SyncStatus] by the caller. */
data class RunReport(
    val outcome: RunOutcome,
    val requests: Int = 0,
    val accepted: Int = 0,
    val duplicate: Int = 0,
    val rejected: Int = 0,
    /** Short code of the last failure; null when none. */
    val failure: String? = null,
)

/**
 * Drains the outbox in bounded batches. Rules (tested in HistorySyncTests):
 *  - Nothing at all is sent when the outbox is empty.
 *  - A play is removed only after the Vault acknowledged THAT play, by its
 *    position and id; an answer that does not cover the batch exactly
 *    removes nothing (the whole batch is simply sent again later, and the
 *    Vault answers "duplicate" for what it already has).
 *  - "rejected" plays are set aside, never deleted silently and never resent.
 *  - A failed request stops the run; JobScheduler's exponential backoff
 *    decides when to try again (never a tight loop here).
 *  - At most [maxBatches] requests per run, so one run never takes minutes.
 *  - [shouldStop] is checked before every request (battery low, constraints
 *    gone): the run ends between batches, never mid-acknowledgement.
 *  - The [RunGate] is checked before every batch and again right before
 *    its request: switching uploads off, unpairing, pairing again or a
 *    delete-all during a run sends nothing more.
 */
class SyncRunner(
    private val outbox: SyncOutbox,
    private val api: IngestApi,
    private val maxBatches: Int = MAX_BATCHES_PER_RUN,
    private val maxPlays: Int = MAX_PLAYS_PER_BATCH,
    private val maxBytes: Int = MAX_BATCH_BYTES,
) {
    /**
     * Never throws: a local storage failure ends the run as RETRY, with nothing
     * removed that was not acknowledged. [gate] is consulted before every
     * request (see [RunGate]); a closed gate ends the run as BLOCKED, between
     * batches. An answer already received is still applied: the Vault has
     * those plays, so forgetting the answer would only cause a resend.
     */
    fun run(credential: DeviceCredential, gate: RunGate = RunGate.OPEN, shouldStop: () -> Boolean = { false }): RunReport {
        val progress = arrayOf(RunReport(RunOutcome.DONE))
        return try {
            val generation = outbox.deleteGeneration()
            val fullGate = RunGate {
                gate.check() ?: if (outbox.deleteGeneration() != generation) SyncBlock.DELETE_PENDING else null
            }
            runBatches(credential, fullGate, shouldStop, progress)
        } catch (e: RuntimeException) {
            progress[0].copy(outcome = RunOutcome.RETRY, failure = "storage_" + e.javaClass.simpleName.take(40))
        }
    }

    private fun runBatches(credential: DeviceCredential, gate: RunGate, shouldStop: () -> Boolean, progress: Array<RunReport>): RunReport {
        var report = RunReport(RunOutcome.DONE)
        // Plays set aside or failing to encode are skipped by device_seq, so a
        // page never returns them again in this run.
        var after = 0L
        repeat(maxBatches) {
            if (shouldStop()) return report.copy(outcome = RunOutcome.STOPPED)
            gate.check()?.let { return report.copy(outcome = RunOutcome.BLOCKED, failure = blockCode(it)) }
            val all = outbox.pendingPage(after, maxPlays)
            if (all.isEmpty()) return report.copy(outcome = RunOutcome.DONE)
            // Sources not reviewed for cloud storage never leave the phone.
            val (page, local) = all.partition { it.play.source in CloudPolicy.UPLOADABLE }
            if (local.isNotEmpty()) {
                outbox.setAside(local.associate { it.play.clientPlayId to CloudPolicy.NOT_REVIEWED })
                report = report.copy(rejected = report.rejected + local.size)
                progress[0] = report
            }
            if (page.isEmpty()) { after = all.last().deviceSeq; return@repeat }
            val batch = fitToBudget(page)
            val json = SyncCodec.uploadRequest(credential, SyncCodec.encodeBatch(batch))
            // Last look right before the request, after the page was read: a
            // pause, unpair or delete that happened meanwhile sends nothing.
            gate.check()?.let { return report.copy(outcome = RunOutcome.BLOCKED, failure = blockCode(it)) }
            report = report.copy(requests = report.requests + 1)
            progress[0] = report
            when (val r = api.upload(credential, json)) {
                is UploadResult.Failed -> return report.copy(
                    outcome = when (r.kind) {
                        FailureKind.UNAUTHORIZED -> RunOutcome.UNAUTHORIZED
                        FailureKind.INGEST_DISABLED -> RunOutcome.PAUSED_BY_OWNER
                        FailureKind.TRANSIENT, FailureKind.CLIENT_ERROR -> RunOutcome.RETRY
                    },
                    failure = r.code,
                )
                is UploadResult.Acked -> {
                    val applied = apply(batch, r.acks)
                        ?: return report.copy(outcome = RunOutcome.RETRY, failure = "ack_mismatch")
                    report = report.copy(
                        accepted = report.accepted + applied.accepted,
                        duplicate = report.duplicate + applied.duplicate,
                        rejected = report.rejected + applied.rejected,
                    )
                    progress[0] = report
                    after = batch.last().deviceSeq
                }
            }
        }
        return report.copy(outcome = if (outbox.pendingPage(after, 1).isEmpty()) RunOutcome.DONE else RunOutcome.MORE)
    }

    /** The longest prefix of [page] within the byte budget (always at least one play). */
    private fun fitToBudget(page: List<StoredPlay>): List<StoredPlay> {
        var bytes = 2
        var n = 0
        for (p in page) {
            val size = SyncCodec.encodePlay(p).toByteArray(Charsets.UTF_8).size + 1
            if (n > 0 && bytes + size > maxBytes) break
            bytes += size
            n++
        }
        return page.subList(0, n)
    }

    private data class Applied(val accepted: Int, val duplicate: Int, val rejected: Int)

    /** Applies acknowledgements only when they match the batch exactly; null otherwise. */
    private fun apply(batch: List<StoredPlay>, acks: List<Ack>): Applied? {
        if (acks.size != batch.size) return null
        val byIndex = acks.associateBy { it.index }
        if (byIndex.size != batch.size) return null
        val done = ArrayList<String>()
        val aside = LinkedHashMap<String, String>()
        var accepted = 0
        var duplicate = 0
        for ((i, s) in batch.withIndex()) {
            val ack = byIndex[i] ?: return null
            // A non-null id must be this play's id. (A rejected item whose id
            // the server could not parse comes back with id = null.)
            if (ack.id != null && ack.id != s.play.clientPlayId) return null
            when (ack.status) {
                AckStatus.ACCEPTED -> { if (ack.id == null) return null; done += s.play.clientPlayId; accepted++ }
                AckStatus.DUPLICATE -> { if (ack.id == null) return null; done += s.play.clientPlayId; duplicate++ }
                AckStatus.REJECTED -> aside[s.play.clientPlayId] = (ack.code ?: "rejected").take(40)
            }
        }
        // Set aside first: if the process dies between the two, a play is
        // at worst resent and answered "duplicate", never lost.
        if (aside.isNotEmpty()) outbox.setAside(aside)
        if (done.isNotEmpty()) outbox.acknowledge(done)
        return Applied(accepted, duplicate, aside.size)
    }

    companion object {
        /** Status code for a run ended by a closed gate, e.g. "blocked_not_consented". */
        fun blockCode(b: SyncBlock) = "blocked_" + b.name.lowercase()

        /** The Vault's per-request limit (lde_device_upload). */
        const val MAX_PLAYS_PER_BATCH = 100
        /** Below the Vault's 256 KiB request limit, with room for the envelope. */
        const val MAX_BATCH_BYTES = 200_000
        /** 1,000 plays per run; a long offline backlog drains over a few runs. */
        const val MAX_BATCHES_PER_RUN = 10
    }
}

/** Folds a run into the persistent status. */
fun SyncStatus.after(report: RunReport, nowWallMs: Long): SyncStatus {
    val ok = report.outcome == RunOutcome.DONE || report.outcome == RunOutcome.MORE
    val sent = report.requests > 0
    // Some batches were confirmed even if the run then stopped (paused, battery low, ...).
    val acked = report.accepted + report.duplicate > 0
    return copy(
        lastAttemptWallMs = if (sent) nowWallMs else lastAttemptWallMs,
        lastSuccessWallMs = if ((ok && sent) || acked) nowWallMs else lastSuccessWallMs,
        lastResult = when {
            ok && sent -> "ok"
            ok -> lastResult
            else -> report.failure ?: report.outcome.name.lowercase()
        },
        consecutiveFailures = if (report.outcome == RunOutcome.RETRY) consecutiveFailures + 1 else if (ok) 0 else consecutiveFailures,
        uploadedTotal = uploadedTotal + report.accepted,
        duplicateTotal = duplicateTotal + report.duplicate,
        rejectedTotal = rejectedTotal + report.rejected,
        credentialRejected = credentialRejected || report.outcome == RunOutcome.UNAUTHORIZED,
    )
}
