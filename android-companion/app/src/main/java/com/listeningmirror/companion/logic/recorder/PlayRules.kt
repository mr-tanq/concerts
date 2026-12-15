package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper

/**
 * Qualification, confidence and "countable" for one finished play.
 *
 * Qualification is the vault's q1 rule (docs/lde/LISTENING_VAULT.md), using
 * OBSERVED playing time M and a duration D only when the player stated it:
 *   - D and M known: qualified if D >= 30 s and M >= min(D/2, 240 s), else not_qualified;
 *   - D unknown: M >= 240 s qualified; M < 30 s not_qualified; otherwise indeterminate.
 * (The Companion has no "natural end" reason code, so the vault's trackdone
 * rule does not apply here.)
 *
 * Confidence describes how well the play was OBSERVED, not how likely the
 * metadata is right:
 *   - LOW: the end was not observed (reboot, process death without resume,
 *     or a player that kept "playing" past the end with no event);
 *   - MEDIUM: observation began mid-track, resumed after a process death,
 *     identity incomplete, artist unresolved, or the wall clock moved;
 *   - HIGH: everything above was observed directly.
 */
object PlayRules {
    const val MIN_TRACK_MS = 30_000L
    const val MAX_THRESHOLD_MS = 240_000L

    /**
     * Ambient plays with no stated duration (recognition never gives one):
     * heard for 30 s is qualified. The Vault applies the same rule, through
     * the natural-end path of q1 (the upload marks ambient plays so).
     */
    fun qualify(source: String, playedMs: Long, statedDurationMs: Long?): Qualification {
        if (source == SourceMapper.SOURCE_AMBIENT && (statedDurationMs == null || statedDurationMs <= 0)) {
            return if (playedMs >= MIN_TRACK_MS) Qualification.QUALIFIED else Qualification.NOT_QUALIFIED
        }
        return qualify(playedMs, statedDurationMs)
    }

    fun qualify(playedMs: Long, statedDurationMs: Long?): Qualification {
        if (statedDurationMs != null && statedDurationMs > 0) {
            return if (statedDurationMs >= MIN_TRACK_MS && playedMs >= minOf(statedDurationMs / 2, MAX_THRESHOLD_MS))
                Qualification.QUALIFIED else Qualification.NOT_QUALIFIED
        }
        return when {
            playedMs >= MAX_THRESHOLD_MS -> Qualification.QUALIFIED
            playedMs < MIN_TRACK_MS -> Qualification.NOT_QUALIFIED
            else -> Qualification.INDETERMINATE
        }
    }

    fun confidence(flags: Int): Confidence = when {
        PlayFlags.has(flags, PlayFlags.END_INFERRED) -> Confidence.LOW
        flags and (PlayFlags.JOINED_IN_PROGRESS or PlayFlags.RESUMED_AFTER_PROCESS_DEATH or
            PlayFlags.IDENTITY_INCOMPLETE or PlayFlags.ARTIST_UNRESOLVED or PlayFlags.CLOCK_ADJUSTED) != 0 -> Confidence.MEDIUM
        else -> Confidence.HIGH
    }

    fun countable(source: String, q: Qualification, flags: Int): Boolean {
        val policy = SourcePolicies.forSource(source) ?: return false
        if (policy.status != PolicyStatus.REVIEWED_LOCAL_PERSONAL) return false
        if (q != Qualification.QUALIFIED) return false
        if (PlayFlags.has(flags, PlayFlags.IDENTITY_INCOMPLETE)) return false
        return when (policy.countRule) {
            CountRule.QUALIFIED_WITH_IDENTITY, CountRule.HEARD_WITH_IDENTITY -> true
            CountRule.QUALIFIED_WITH_RESOLVED_ARTIST -> !PlayFlags.has(flags, PlayFlags.ARTIST_UNRESOLVED)
        }
    }
}
