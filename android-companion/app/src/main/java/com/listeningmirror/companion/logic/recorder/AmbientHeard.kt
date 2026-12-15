package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState

/**
 * What Ambient mode last recognized around the phone, for the recorder.
 *
 * Ambient is not an Android media session, so it is turned into one more
 * Observation under a package name of its own (SourceMapper.PACKAGE_AMBIENT).
 * The tracker then records it with exactly the rules it uses for Spotify or
 * YouTube: a play starts at the first recognition, played time grows while
 * the same song keeps being recognized, and it ends when another song is
 * recognized (TRACK_CHANGE) or nothing is for a while (STOPPED; see
 * AmbientObservations.GRACE_MS).
 *
 * A recognition goes stale: if no new one arrives within [validUntilElapsedMs]
 * (the recognition loop died, or stopped without saying so), the song's
 * clock stops, so time never keeps growing for music nobody heard.
 *
 * Pure Kotlin, no android.* imports.
 */
data class AmbientHeard(
    val artist: String?,
    val track: String?,
    val album: String?,
    /** Length the recognizer stated, or null (Shazam never states one). */
    val durationMs: Long?,
    /** Position in the song at [anchorElapsedMs], or null. */
    val positionMs: Long?,
    val anchorElapsedMs: Long,
    val validUntilElapsedMs: Long,
) {
    companion object {
        /**
         * Longest gap between two recognitions of a song that is still
         * playing: the loop's longest wait after a match (3 min), two samples
         * and their requests, with room for a slow network.
         */
        const val VALID_MS = 240_000L

        fun of(artist: String?, track: String?, album: String?, durationMs: Long?, positionMs: Long?, nowElapsedMs: Long) =
            AmbientHeard(
                artist = artist?.trim()?.takeIf { it.isNotEmpty() },
                track = track?.trim()?.takeIf { it.isNotEmpty() },
                album = album?.trim()?.takeIf { it.isNotEmpty() },
                durationMs = durationMs?.takeIf { it > 0 },
                positionMs = positionMs?.takeIf { it >= 0 },
                anchorElapsedMs = nowElapsedMs,
                validUntilElapsedMs = nowElapsedMs + VALID_MS,
            )
    }
}

/**
 * Ambient's state as the recorder keeps it: the last song recognized, and
 * since when nothing has been recognized (null while the song is heard).
 */
data class AmbientState(val last: AmbientHeard?, val silentSinceElapsedMs: Long?) {
    /** A recognition, or null for "no song heard" (no match, too quiet, phone playing, ambient off). */
    fun next(heard: AmbientHeard?, nowElapsedMs: Long): AmbientState = when {
        heard != null -> AmbientState(heard, null)
        last == null -> this
        silentSinceElapsedMs != null -> this
        else -> AmbientState(last, nowElapsedMs)
    }
}

object AmbientObservations {
    /**
     * A moment without a recognition (a quiet passage, talk over the song,
     * one failed request) does not end the song: for this long the play
     * stays open with its clock stopped, and the same song recognized again
     * continues it. Only then is it STOPPED.
     */
    const val GRACE_MS = 180_000L

    /** When nothing has been heard since: the first unanswered moment, or the recognition going stale. */
    private fun silentSince(s: AmbientState): Long? {
        val last = s.last ?: return null
        return s.silentSinceElapsedMs ?: last.validUntilElapsedMs
    }

    /**
     * The ambient Observation at [elapsedNowMs]:
     *  - PLAYING the recognized song while recognitions keep arriving;
     *  - TRANSITIONAL (no song: the clock stops, the play stays open) for
     *    [GRACE_MS] after recognitions stop;
     *  - STOPPED after that.
     * Null only when ambient has never reported anything.
     */
    fun at(s: AmbientState?, elapsedNowMs: Long): Observation? {
        val heard = s?.last ?: return null
        val silent = silentSince(s)!!
        if (s.silentSinceElapsedMs == null && elapsedNowMs <= heard.validUntilElapsedMs && heard.track != null) {
            val dt = (elapsedNowMs - heard.anchorElapsedMs).coerceAtLeast(0)
            var pos = heard.positionMs?.plus(dt)
            if (pos != null && heard.durationMs != null && pos > heard.durationMs) pos = heard.durationMs
            return Observation(
                packageName = SourceMapper.PACKAGE_AMBIENT,
                identity = TrackIdentity(
                    source = SourceMapper.SOURCE_AMBIENT,
                    packageName = SourceMapper.PACKAGE_AMBIENT,
                    artist = heard.artist,
                    track = heard.track,
                    album = heard.album,
                    // The recognizer's key can differ between two recognitions of
                    // the same song; title and artist decide (sameRecording).
                    mediaId = null,
                    durationMs = heard.durationMs,
                    // The recognizer names the artist of the recording it matched.
                    artistResolved = heard.artist != null,
                ),
                state = RawPlaybackState.PLAYING,
                positionMs = pos,
            )
        }
        val state = if (elapsedNowMs - silent <= GRACE_MS) RawPlaybackState.TRANSITIONAL else RawPlaybackState.STOPPED
        return Observation(packageName = SourceMapper.PACKAGE_AMBIENT, identity = null, state = state, positionMs = null)
    }

    /** When [at] next changes on its own (stale recognition, end of grace), or null. */
    fun nextChangeElapsedMs(s: AmbientState?, elapsedNowMs: Long): Long? {
        val heard = s?.last ?: return null
        val silent = silentSince(s)!!
        return listOf(heard.validUntilElapsedMs + 1, silent + GRACE_MS + 1).filter { it > elapsedNowMs }.minOrNull()
    }

    /** The media apps' observations plus ambient's, in the tracker's package order. */
    fun merge(media: List<Observation>, ambient: Observation?): List<Observation> =
        if (ambient == null) media else (media.filter { it.packageName != ambient.packageName } + ambient).sortedBy { it.packageName }
}
