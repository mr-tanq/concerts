package com.listeningmirror.companion.logic.sync

/**
 * Whether the upload job could be handed to JobScheduler. A refused
 * schedule() used to throw out of "Upload now" (a SecurityException when the
 * manifest lacked ACCESS_NETWORK_STATE) and left plays waiting with no sign
 * of why. Now the failure is recorded, shown on the History screen, and
 * cleared by the next successful schedule.
 */
data class ScheduleFailure(val code: String, val atWallMs: Long)

/** The result of one reschedule(). */
enum class ScheduleResult { SCHEDULED, CANCELLED, DEFERRED_RUNNING, UNAVAILABLE, FAILED }

object ScheduleHealth {
    /** A short, fixed code for a failed schedule() (an exception, or the scheduler's RESULT_FAILURE). Never a message. */
    fun code(error: Throwable?): String = when (error) {
        null -> "rejected_by_system"
        is SecurityException -> "missing_permission"
        is IllegalArgumentException -> "invalid_job"
        is IllegalStateException -> "scheduler_limit"
        else -> "error"
    }

    /** What the screen says about it. */
    fun describe(f: ScheduleFailure?): String = when (f?.code) {
        null -> "ok"
        "missing_permission" -> "FAILED: a permission the scheduler needs is missing (update the app)"
        "rejected_by_system" -> "FAILED: Android refused the upload job"
        "scheduler_limit" -> "FAILED: too many scheduled jobs"
        else -> "FAILED (${f.code})"
    }

    fun encode(f: ScheduleFailure) = "v1\t${f.code}\t${f.atWallMs}"

    fun decode(text: String?): ScheduleFailure? {
        val p = text?.trim('\n')?.split('\t') ?: return null
        if (p.size != 3 || p[0] != "v1" || !Regex("[a-z_]{1,40}").matches(p[1])) return null
        return ScheduleFailure(p[1], p[2].toLongOrNull() ?: return null)
    }
}
