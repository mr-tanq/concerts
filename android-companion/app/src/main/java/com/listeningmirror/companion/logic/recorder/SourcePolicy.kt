package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper

/**
 * Per-source recording policy (LDE.4a). The review behind each entry is in
 * docs/lde/COMPANION_RECORDER.md, section "Provider policy review".
 *
 * A source can be recorded only when its review status allows it AND the
 * owner has turned recording on (it is off by default) AND the source's own
 * switch is on. Sources whose policy has not been reviewed cannot be turned
 * on from the app at all.
 */
enum class PolicyStatus {
    /** Reviewed: on-device, personal, non-commercial recording of the owner's own playback. */
    REVIEWED_LOCAL_PERSONAL,
    /** Not reviewed: recording is impossible until a review is added here. */
    NOT_REVIEWED,
}

enum class CountRule {
    /** q1 qualification and a complete identity (artist + track). */
    QUALIFIED_WITH_IDENTITY,
    /** As above, and the artist must be resolved (not unknown or uploader-only). Owner decision D4. */
    QUALIFIED_WITH_RESOLVED_ARTIST,
}

data class SourcePolicy(
    val source: String,
    val label: String,
    val status: PolicyStatus,
    val enabledByDefault: Boolean,
    val countRule: CountRule,
)

object SourcePolicies {
    val ALL: List<SourcePolicy> = listOf(
        SourcePolicy(SourceMapper.SOURCE_SPOTIFY, "Spotify", PolicyStatus.REVIEWED_LOCAL_PERSONAL, true,
            CountRule.QUALIFIED_WITH_IDENTITY),
        SourcePolicy(SourceMapper.SOURCE_YOUTUBE_MUSIC, "YouTube Music", PolicyStatus.REVIEWED_LOCAL_PERSONAL, true,
            CountRule.QUALIFIED_WITH_IDENTITY),
        SourcePolicy(SourceMapper.SOURCE_YOUTUBE, "YouTube", PolicyStatus.REVIEWED_LOCAL_PERSONAL, true,
            CountRule.QUALIFIED_WITH_RESOLVED_ARTIST),
        // Any other media app: unknown terms, unknown content (podcasts,
        // audiobooks, video calls with media sessions…). Not recordable.
        SourcePolicy(SourceMapper.SOURCE_UNKNOWN, "Other media apps", PolicyStatus.NOT_REVIEWED, false,
            CountRule.QUALIFIED_WITH_IDENTITY),
    )
    // Ambient (Shazam/SongRec) recognitions are deliberately absent: the
    // endpoint is unofficial and its terms are not reviewed for storing
    // results, so LDE.4a does not record them (see the doc).

    fun forSource(source: String): SourcePolicy? = ALL.firstOrNull { it.source == source }

    fun recordable(source: String): Boolean =
        forSource(source)?.status == PolicyStatus.REVIEWED_LOCAL_PERSONAL
}

/** The owner's recorder settings. Recording is OFF until the owner turns it on. */
data class RecorderSettings(
    val enabled: Boolean = false,
    /** Version of the on-screen disclosure the owner accepted when turning recording on. 0 = never. */
    val disclosureAccepted: Int = 0,
    /** Per-source switches; a missing entry means the policy default. */
    val sourceEnabled: Map<String, Boolean> = emptyMap(),
) {
    fun records(source: String): Boolean {
        if (!enabled || disclosureAccepted < CURRENT_DISCLOSURE) return false
        val policy = SourcePolicies.forSource(source) ?: return false
        if (policy.status != PolicyStatus.REVIEWED_LOCAL_PERSONAL) return false
        return sourceEnabled[source] ?: policy.enabledByDefault
    }

    companion object {
        const val CURRENT_DISCLOSURE = RecorderDisclosure.VERSION
    }
}
