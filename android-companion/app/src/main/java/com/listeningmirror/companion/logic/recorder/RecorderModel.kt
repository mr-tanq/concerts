package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.model.RawPlaybackState

/**
 * LDE.4a local listening recorder: the data model.
 *
 * Everything in logic/recorder is pure Kotlin with no android.* imports, so
 * the whole state machine is unit-tested on the JVM. Nothing here touches
 * the network: recorded plays stay on the device (LDE.4b adds upload later).
 */

/** Two clock readings taken at the same instant. */
data class Clock(
    /** SystemClock.elapsedRealtime(): monotonic, includes deep sleep, resets at boot. */
    val elapsedMs: Long,
    /** System.currentTimeMillis(): wall clock, can jump (NTP, manual change, zone travel). */
    val wallMs: Long,
)

/** What one media app is playing, as Android's MediaSession reported it. */
data class TrackIdentity(
    val source: String,
    val packageName: String,
    val artist: String?,
    val track: String?,
    val album: String?,
    /** The player's own media id (Spotify: spotify:track:…). Never invented. */
    val mediaId: String?,
    /** Duration the player STATED, or null. Never inferred from positions. */
    val durationMs: Long?,
    /**
     * True when the artist came from the player's own metadata or a
     * deterministic YouTube rule (topic channel or title parse), false when it
     * is unknown or only an uploader name.
     */
    val artistResolved: Boolean,
)

/** One media app's state at one instant (one entry per package). */
data class Observation(
    val packageName: String,
    val identity: TrackIdentity?,
    val state: RawPlaybackState,
    /** Normalized playback position at [Clock.elapsedMs], or null when untrustworthy. */
    val positionMs: Long?,
)

enum class EndReason {
    TRACK_CHANGE,      // a different recording started in the same app
    REPEAT,            // same recording restarted from ~0 after nearing its end
    STOPPED,           // STOPPED / NONE / ERROR reported by the player
    SESSION_GONE,      // the app's MediaSession disappeared
    PAUSE_TIMEOUT,     // not playing for longer than the idle timeout; ends when audio was last heard
    STALE_NO_END,      // still "playing" long past the stated duration with no new event
    PROCESS_DEATH,     // the Companion process died; ended at the last checkpoint (inferred)
    DEVICE_RESTART,    // the phone rebooted; ended at the last checkpoint (inferred)
}

enum class Qualification { QUALIFIED, NOT_QUALIFIED, INDETERMINATE }

enum class Confidence { HIGH, MEDIUM, LOW }

/** Bit flags on a play. Stable values: they are exported. */
object PlayFlags {
    const val JOINED_IN_PROGRESS = 1        // observation began mid-track; earlier audio not seen
    const val RESUMED_AFTER_PROCESS_DEATH = 2
    const val END_INFERRED = 4              // the end was not observed (restart, death, stale)
    const val IDENTITY_INCOMPLETE = 8       // artist or track missing
    const val AMBIGUOUS_RESTART = 16        // jumped back to ~0 without a known near-end: kept as one play
    const val METADATA_UPDATED = 32         // metadata completed during the play (same recording)
    const val CLOCK_ADJUSTED = 64           // wall clock moved relative to the monotonic clock
    const val ARTIST_UNRESOLVED = 128       // YouTube artist unknown or uploader-only

    fun has(flags: Int, bit: Int) = flags and bit == bit
}

/**
 * A play in progress. Persisted at every checkpoint so a process death or a
 * reboot loses at most one checkpoint interval of observation.
 */
data class OpenPlay(
    val clientPlayId: String,
    val packageName: String,
    val identity: TrackIdentity,
    val bootCount: Int,
    val startElapsedMs: Long,
    val startWallMs: Long,
    val utcOffsetMin: Int,
    val startPositionMs: Long?,
    /** Observed playing time up to [lastElapsedMs] (monotonic clock while PLAYING). */
    val playedMs: Long,
    val lastElapsedMs: Long,
    val lastWallMs: Long,
    val lastState: RawPlaybackState,
    val lastPositionMs: Long?,
    val maxPositionMs: Long?,
    /** When audio was last known to be playing (the play's end if it ends now). */
    val lastAudibleElapsedMs: Long,
    /** When the player left PLAYING (paused, buffering, no metadata); null while playing. */
    val idleSinceElapsedMs: Long?,
    val pauseCount: Int,
    val seekCount: Int,
    val flags: Int,
)

/**
 * A finished play, as stored in the local outbox.
 *
 * playedMs is the OBSERVED playing time: the monotonic clock while the
 * player reported PLAYING. Pauses, buffering and seeks are excluded by
 * construction. trackDurationMs is what the player STATED the track's
 * length to be, or null. The two are never substituted for each other.
 */
data class CompletedPlay(
    val clientPlayId: String,
    val source: String,
    val packageName: String,
    val artist: String?,
    val track: String?,
    val album: String?,
    val mediaId: String?,
    val trackDurationMs: Long?,
    val playedMs: Long,
    val startWallMs: Long,
    val endWallMs: Long,
    val utcOffsetMin: Int,
    val bootCount: Int,
    val startElapsedMs: Long,
    val endElapsedMs: Long,
    val startPositionMs: Long?,
    val maxPositionMs: Long?,
    val pauseCount: Int,
    val seekCount: Int,
    val endReason: EndReason,
    val flags: Int,
    val qualification: Qualification,
    val confidence: Confidence,
    /** Whether LDE would count this as a play under the source's rule (advisory; the vault decides). */
    val countable: Boolean,
)

/** A stored play with its device sequence number. */
data class StoredPlay(val deviceSeq: Long, val play: CompletedPlay)
