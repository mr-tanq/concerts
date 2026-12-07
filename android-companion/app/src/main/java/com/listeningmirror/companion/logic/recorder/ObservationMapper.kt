package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.DurationNormalizer
import com.listeningmirror.companion.logic.PositionNormalizer
import com.listeningmirror.companion.logic.Provenance
import com.listeningmirror.companion.logic.ResolvedMetadata
import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.logic.TitleNormalizer
import com.listeningmirror.companion.logic.YouTubeMetadataResolver
import com.listeningmirror.companion.model.RawPlaybackState
import com.listeningmirror.companion.model.RawSessionSnapshot

/**
 * Turns the provider's raw session list into one Observation per app.
 *
 * Read-only: it uses the same normalizers the relay uses (StateNormalizer's
 * rules), but it never changes the relay's selected state. Every visible
 * session is considered, not only the one the Mirror shows, so a second app
 * playing in the background is recorded separately.
 */
object ObservationMapper {

    fun fromSessions(sessions: List<RawSessionSnapshot>, elapsedNowMs: Long): List<Observation> =
        sessions.groupBy { it.packageName }.map { (pkg, list) ->
            // One app can publish several sessions; prefer the one that is
            // playing, then Android's own priority order.
            val s = list.sortedWith(compareBy<RawSessionSnapshot>(
                { if (it.playbackState == RawPlaybackState.PLAYING) 0 else 1 },
                { it.osPriorityIndex },
            )).first()
            Observation(
                packageName = pkg,
                identity = identityOf(s),
                state = s.playbackState,
                positionMs = PositionNormalizer.normalizedNow(
                    s.positionRaw, s.lastPositionUpdateTimeMs, s.playbackState, elapsedNowMs),
            )
        }.sortedBy { it.packageName }

    fun identityOf(s: RawSessionSnapshot): TrackIdentity? {
        val source = SourceMapper.sourceFor(s.packageName)
        // Spotify (free tier) advertisements are not listening.
        if (s.mediaId?.startsWith("spotify:ad:") == true) return null
        val resolved = if (source == SourceMapper.SOURCE_YOUTUBE || source == SourceMapper.SOURCE_YOUTUBE_MUSIC) {
            YouTubeMetadataResolver.resolve(s.artist, s.track, s.album)
        } else {
            ResolvedMetadata(
                artist = s.artist,
                track = TitleNormalizer.normalizeTrack(source, s.track, s.artist),
                album = s.album,
                artistProvenance = if (source == SourceMapper.SOURCE_SPOTIFY) Provenance.SPOTIFY_METADATA else Provenance.UNRESOLVED,
                artistIsCanonical = source == SourceMapper.SOURCE_SPOTIFY,
            )
        }
        val track = resolved.track?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val artist = resolved.artist?.trim()?.takeIf { it.isNotEmpty() }
        return TrackIdentity(
            source = source,
            packageName = s.packageName,
            artist = artist,
            track = track,
            album = resolved.album?.trim()?.takeIf { it.isNotEmpty() },
            mediaId = s.mediaId?.takeIf { it.isNotBlank() },
            durationMs = DurationNormalizer.normalize(s.durationMsRaw)?.takeIf { it > 0 },
            artistResolved = artist != null && resolved.artistProvenance != Provenance.UNRESOLVED &&
                resolved.artistProvenance != Provenance.YOUTUBE_UPLOADER,
        )
    }

    private val WHITESPACE = Regex("\\s+")

    private fun norm(s: String?) = s?.trim()?.lowercase()?.replace(WHITESPACE, " ")

    /**
     * Whether two identities describe the same recording. Media ids decide
     * when both sides have one; otherwise the title must match and the
     * artists must match or one side must not know it yet (metadata often
     * arrives in two steps).
     */
    fun sameRecording(a: TrackIdentity, b: TrackIdentity): Boolean {
        if (a.packageName != b.packageName) return false
        if (a.mediaId != null && b.mediaId != null) return a.mediaId == b.mediaId
        if (norm(a.track) != norm(b.track)) return false
        val aa = norm(a.artist)
        val ba = norm(b.artist)
        return aa == null || ba == null || aa == ba
    }
}
