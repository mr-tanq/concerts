package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState
import com.listeningmirror.companion.model.RawPlaybackState.PAUSED
import com.listeningmirror.companion.model.RawPlaybackState.PLAYING
import com.listeningmirror.companion.model.RawPlaybackState.STOPPED
import com.listeningmirror.companion.model.RawPlaybackState.TRANSITIONAL
import com.listeningmirror.companion.model.RawSessionSnapshot
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * Synthetic regression tests for the LDE.4a recorder. Every track, artist
 * and id below is invented; no real listening data is used anywhere.
 */

private const val SPOTIFY = SourceMapper.PACKAGE_SPOTIFY
private const val YTM = SourceMapper.PACKAGE_YOUTUBE_MUSIC
private const val YT = SourceMapper.PACKAGE_YOUTUBE
private const val OTHER = "org.example.podcasts"
private const val S = 1_000L
private const val MIN = 60_000L

private val ON = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

private fun id(
    track: String?,
    pkg: String = SPOTIFY,
    artist: String? = "Test Artist",
    dur: Long? = 200 * S,
    mediaId: String? = if (pkg == SPOTIFY && track != null) "spotify:track:${track.replace(' ', '_')}" else null,
    resolved: Boolean = artist != null,
) = TrackIdentity(SourceMapper.sourceFor(pkg), pkg, artist, track, "Test Album", mediaId, dur, resolved)

private fun obs(identity: TrackIdentity?, state: RawPlaybackState, pos: Long?, pkg: String = identity?.packageName ?: SPOTIFY) =
    Observation(pkg, identity, state, pos)

/** A synthetic phone: one clock, one store, and an engine that can be "killed" and restarted. */
private class Phone(settings: RecorderSettings = ON, capacity: Int = RecorderStore.DEFAULT_CAPACITY) {
    var elapsed = 5_000_000L
    var wallOffset = 1_800_000_000_000L
    var boot = 7
    val store = InMemoryRecorderStore(capacity).also { it.saveSettings(settings) }
    private var n = 0
    var engine = newEngine()
    val done = mutableListOf<CompletedPlay>()
    var droppedEmpty = 0

    init { record(engine.start(boot, now())) }

    fun newEngine() = RecorderEngine(store, { "play-${++n}" }, { 60 })
    fun now() = Clock(elapsed, wallOffset + elapsed)
    fun pass(ms: Long) { elapsed += ms }
    fun see(vararg o: Observation) = record(engine.observe(o.toList(), now()))
    fun tick() = record(engine.tick(now()))
    fun settings(s: RecorderSettings) = engine.updateSettings(s)

    /** The Companion process dies (nothing runs) and starts again later. */
    fun processRestart(gapMs: Long) {
        pass(gapMs)
        engine = newEngine()
        record(engine.start(boot, now()))
    }

    /** The phone reboots: the monotonic clock starts again near zero. */
    fun reboot(uptimeMs: Long) {
        boot++
        elapsed = uptimeMs
        wallOffset += 10 * MIN
        engine = newEngine()
        record(engine.start(boot, now()))
    }

    fun record(r: StepResult): StepResult { done += r.completed; droppedEmpty += r.droppedEmpty; return r }
    fun stored() = store.page(0, Int.MAX_VALUE).map { it.play }

    /** Plays a track from [from] for [ms] with heartbeat-like repeated callbacks every 10 s. */
    fun play(identity: TrackIdentity, from: Long, ms: Long) {
        var pos = from
        see(obs(identity, PLAYING, pos))
        var left = ms
        while (left > 0) {
            val step = minOf(10 * S, left)
            pass(step); pos += step; left -= step
            see(obs(identity, PLAYING, pos))
        }
    }
}

class RecorderTrackerTests {

    @Test fun recordingIsOffByDefaultAndNeedsTheDisclosure() {
        assertFalse(RecorderSettings().records(SourceMapper.SOURCE_SPOTIFY))
        assertFalse(RecorderSettings(enabled = true, disclosureAccepted = 0).records(SourceMapper.SOURCE_SPOTIFY))
        val p = Phone(RecorderSettings())
        p.play(id("Song A"), 0, 200 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        assertTrue(p.done.isEmpty())
        assertTrue(p.store.loadOpenPlays().isEmpty())
    }

    @Test fun aTrackPlayedThroughThenChangedIsOneHighConfidencePlay() {
        val p = Phone()
        p.play(id("Song A"), 0, 200 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertEquals("Song A", a.track)
        assertEquals(200 * S, a.playedMs)
        assertEquals(200 * S, a.trackDurationMs)
        assertEquals(EndReason.TRACK_CHANGE, a.endReason)
        assertEquals(Qualification.QUALIFIED, a.qualification)
        assertEquals(Confidence.HIGH, a.confidence)
        assertTrue(a.countable)
        assertEquals(a.startWallMs + 200 * S, a.endWallMs)
        assertEquals(60, a.utcOffsetMin)
        assertEquals(a, p.stored().single())
        assertEquals(1, p.store.loadOpenPlays().size, "Song B is checkpointed as open")
    }

    @Test fun heartbeatsAndDuplicateCallbacksNeverAddTimeOrPlays() {
        val p = Phone()
        p.see(obs(id("Song A"), PLAYING, 0))
        repeat(30) {
            p.pass(2 * S)
            // the same snapshot delivered twice at one instant, plus a tick
            p.see(obs(id("Song A"), PLAYING, (it + 1) * 2 * S))
            p.see(obs(id("Song A"), PLAYING, (it + 1) * 2 * S))
            p.tick()
        }
        p.see(obs(null, STOPPED, null, SPOTIFY))
        p.see(obs(null, STOPPED, null, SPOTIFY))
        val a = p.done.single()
        assertEquals(60 * S, a.playedMs)
        assertEquals(0, a.seekCount)
        assertEquals(1, p.stored().size)
    }

    @Test fun observedTimeExcludesPausesAndIsDistinctFromTrackDuration() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.see(obs(id("Song A"), PAUSED, 60 * S))
        p.pass(10 * MIN); p.tick()
        p.see(obs(id("Song A"), PAUSED, 60 * S)) // repeated paused callback
        p.play(id("Song A"), 60 * S, 40 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertEquals(100 * S, a.playedMs, "observed playing time")
        assertEquals(200 * S, a.trackDurationMs, "stated duration, untouched")
        assertEquals(1, a.pauseCount)
        assertEquals(10 * MIN + 100 * S, a.endWallMs - a.startWallMs, "wall span includes the pause")
        assertEquals(Qualification.QUALIFIED, a.qualification, "100 s >= min(200/2, 240)")
    }

    @Test fun aLongPauseEndsThePlayWhenAudioWasLastHeard() {
        val p = Phone()
        p.play(id("Song A"), 0, 30 * S)
        p.see(obs(id("Song A"), PAUSED, 30 * S))
        val pausedAt = p.now().wallMs
        p.pass(31 * MIN); p.tick()
        val a = p.done.single()
        assertEquals(EndReason.PAUSE_TIMEOUT, a.endReason)
        assertEquals(pausedAt, a.endWallMs)
        assertEquals(30 * S, a.playedMs)
        assertEquals(Qualification.NOT_QUALIFIED, a.qualification)
        // Resuming the next morning is a new play that joined mid-track.
        p.play(id("Song A"), 30 * S, 170 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        val b = p.done[1]
        assertTrue(PlayFlags.has(b.flags, PlayFlags.JOINED_IN_PROGRESS))
        assertEquals(Confidence.MEDIUM, b.confidence)
        assertEquals(170 * S, b.playedMs)
    }

    @Test fun seekingForwardCountsTheSeekButOnlyObservedTime() {
        val p = Phone()
        p.play(id("Song A"), 0, 20 * S)
        p.see(obs(id("Song A"), PLAYING, 150 * S)) // scrubbed ahead
        p.play(id("Song A"), 150 * S, 50 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertEquals(1, a.seekCount)
        assertEquals(70 * S, a.playedMs)
        assertEquals(200 * S, a.maxPositionMs)
        assertEquals(Qualification.NOT_QUALIFIED, a.qualification, "70 s < 100 s, even though the end was reached")
    }

    @Test fun seekingBackToTheStartMidTrackIsNotARepeat() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.see(obs(id("Song A"), PLAYING, 0))
        p.play(id("Song A"), 0, 200 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertEquals(1, a.seekCount)
        assertEquals(260 * S, a.playedMs)
        assertFalse(PlayFlags.has(a.flags, PlayFlags.AMBIGUOUS_RESTART), "duration known: a plain seek")
    }

    @Test fun repeatOneMakesTwoPlaysOfTheSameTrack() {
        val p = Phone()
        p.play(id("Song A"), 0, 199 * S)
        p.pass(1 * S)
        p.see(obs(id("Song A"), PLAYING, 0)) // repeat-one: same metadata, position back to 0
        p.play(id("Song A"), 0, 120 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        assertEquals(2, p.done.size)
        assertEquals(EndReason.REPEAT, p.done[0].endReason)
        assertEquals(200 * S, p.done[0].playedMs)
        assertEquals(120 * S, p.done[1].playedMs)
        assertFalse(PlayFlags.has(p.done[1].flags, PlayFlags.JOINED_IN_PROGRESS))
        assertTrue(p.done.all { it.countable })
        assertEquals(2, p.done.map { it.clientPlayId }.toSet().size)
    }

    @Test fun theSameTitleWithAnotherMediaIdIsADifferentRecording() {
        val p = Phone()
        p.play(id("Song A", mediaId = "spotify:track:studio"), 0, 120 * S)
        p.see(obs(id("Song A", mediaId = "spotify:track:live"), PLAYING, 0))
        assertEquals(EndReason.TRACK_CHANGE, p.done.single().endReason)
    }

    @Test fun jumpingToZeroWithNoDurationStaysOnePlayFlaggedAmbiguous() {
        val p = Phone()
        val v = id("Some Video", pkg = YT, dur = null, artist = "Channel", resolved = false)
        p.play(v, 0, 90 * S)
        p.see(obs(v, PLAYING, 0))
        p.play(v, 0, 160 * S)
        p.see(obs(null, STOPPED, null, YT))
        val a = p.done.single()
        assertTrue(PlayFlags.has(a.flags, PlayFlags.AMBIGUOUS_RESTART))
        assertNull(a.trackDurationMs)
        assertEquals(250 * S, a.playedMs)
        assertEquals(Qualification.QUALIFIED, a.qualification, ">= 240 s with no duration")
    }

    @Test fun bufferingStopsTheClockButKeepsThePlay() {
        val p = Phone()
        p.play(id("Song A"), 0, 20 * S)
        p.see(obs(id("Song A"), TRANSITIONAL, 20 * S))
        p.pass(30 * S); p.tick()
        p.play(id("Song A"), 20 * S, 20 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        val a = p.done.single()
        assertEquals(40 * S, a.playedMs)
        assertEquals(0, a.seekCount)
        assertEquals(EndReason.STOPPED, a.endReason)
    }

    @Test fun aVanishedSessionEndsThePlay() {
        val p = Phone()
        p.play(id("Song A"), 0, 50 * S)
        p.see() // Spotify's session is gone
        assertEquals(EndReason.SESSION_GONE, p.done.single().endReason)
        assertEquals(50 * S, p.done.single().playedMs)
    }

    @Test fun aPlayWithNoObservedTimeIsCountedNotStored() {
        val p = Phone()
        p.see(obs(id("Song A"), PLAYING, 0))
        p.see(obs(id("Song A"), STOPPED, 0)) // stopped in the same instant
        assertTrue(p.done.isEmpty())
        assertEquals(1, p.droppedEmpty)
        assertEquals(1, p.store.stats().droppedEmpty)
    }

    @Test fun deviceRestartClosesTheOpenPlayAtItsLastCheckpoint() {
        val p = Phone()
        p.play(id("Song A"), 0, 100 * S)
        p.pass(20 * S); p.tick() // checkpoint at 120 s of playing
        p.reboot(uptimeMs = 40 * S)
        val a = p.done.single()
        assertEquals(EndReason.DEVICE_RESTART, a.endReason)
        assertEquals(120 * S, a.playedMs)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.END_INFERRED))
        assertEquals(Confidence.LOW, a.confidence)
        assertEquals(7, a.bootCount)
        assertTrue(p.store.loadOpenPlays().isEmpty())
        // After the reboot recording simply continues with new plays.
        p.play(id("Song B"), 0, 100 * S)
        p.see()
        assertEquals(8, p.done[1].bootCount)
    }

    @Test fun processDeathResumesWhenTheSamePlaybackContinued() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.processRestart(gapMs = 20 * S) // killed after the 60 s checkpoint
        assertTrue(p.done.isEmpty(), "waits for evidence")
        p.see(obs(id("Song A"), PLAYING, 80 * S)) // position continued: still the same listen
        p.play(id("Song A"), 80 * S, 40 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertEquals(120 * S, a.playedMs)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.RESUMED_AFTER_PROCESS_DEATH))
        assertEquals(Confidence.MEDIUM, a.confidence)
        assertEquals("play-1", a.clientPlayId, "same play id across the restart")
    }

    @Test fun processDeathCreditsOnlyThePositionMovedWhenItPausedInTheGap() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.processRestart(gapMs = 60 * S)
        p.see(obs(id("Song A"), PAUSED, 90 * S))
        p.pass(5 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        val a = p.done.single()
        assertEquals(90 * S, a.playedMs)
        assertEquals(1, a.pauseCount)
    }

    @Test fun processDeathClosesThePlayWhenSomethingElseIsPlaying() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.processRestart(gapMs = 3 * MIN)
        p.see(obs(id("Song C"), PLAYING, 10 * S))
        val a = p.done.single()
        assertEquals(EndReason.PROCESS_DEATH, a.endReason)
        assertEquals(60 * S, a.playedMs)
        assertEquals(Confidence.LOW, a.confidence)
        assertEquals(1, p.store.loadOpenPlays().size, "Song C is open")
    }

    @Test fun processDeathWithTheSameTrackButAJumpedPositionDoesNotResume() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.processRestart(gapMs = 20 * S)
        p.see(obs(id("Song A"), PLAYING, 5 * S)) // restarted, not continued
        assertEquals(EndReason.PROCESS_DEATH, p.done.single().endReason)
    }

    @Test fun aRestoredPlayThatIsNeverSeenAgainIsClosed() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.processRestart(gapMs = 5 * S)
        p.pass(2 * MIN + 1); p.tick()
        assertEquals(EndReason.PROCESS_DEATH, p.done.single().endReason)
    }

    @Test fun lateMetadataUpdatesThePlayInsteadOfSplittingIt() {
        val p = Phone()
        p.play(id("Song A", pkg = YTM, artist = null, dur = null), 0, 10 * S)
        p.play(id("Song A", pkg = YTM, artist = "Test Artist", dur = 180 * S), 10 * S, 170 * S)
        p.see(obs(null, STOPPED, null, YTM))
        val a = p.done.single()
        assertEquals("Test Artist", a.artist)
        assertEquals(180 * S, a.trackDurationMs)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.METADATA_UPDATED))
        assertFalse(PlayFlags.has(a.flags, PlayFlags.IDENTITY_INCOMPLETE))
        assertTrue(a.countable)
    }

    @Test fun trackChangeWithStalePositionFromTheOldTrackIsNotASeekOrAJoin() {
        val p = Phone()
        p.play(id("Song A"), 0, 199 * S)
        // Metadata callback first, still carrying the old track's position...
        p.pass(100)
        p.see(obs(id("Song B"), PLAYING, 199 * S + 100))
        // ...then the playback-state callback with the new position.
        p.pass(100)
        p.see(obs(id("Song B"), PLAYING, 0))
        p.play(id("Song B"), 0, 150 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        assertEquals(listOf(EndReason.TRACK_CHANGE, EndReason.STOPPED), p.done.map { it.endReason })
        val b = p.done[1]
        assertEquals(0, b.seekCount)
        assertFalse(PlayFlags.has(b.flags, PlayFlags.JOINED_IN_PROGRESS))
        assertEquals(0L, b.startPositionMs)
        assertEquals(Confidence.HIGH, b.confidence)
    }

    @Test fun trackChangeWithPositionResetBeforeNewMetadataMakesNoGhostPlay() {
        val p = Phone()
        p.play(id("Song A"), 0, 199 * S)
        p.pass(1 * S)
        p.see(obs(id("Song A"), PLAYING, 0)) // state callback first: looks like a repeat
        p.pass(100)
        p.see(obs(id("Song B"), PLAYING, 100)) // then the new metadata
        p.play(id("Song B"), 100, 100 * S)
        p.see(obs(null, STOPPED, null, SPOTIFY))
        assertEquals(listOf("Song A", "Song B"), p.done.map { it.track }, "no stray 'Song A' play")
    }

    @Test fun twoAppsPlayingAreRecordedSeparately() {
        val p = Phone()
        val a = id("Song A")
        val b = id("Song Y", pkg = YTM, dur = 150 * S)
        var pos = 0L
        p.see(obs(a, PLAYING, 0), obs(b, PLAYING, 0))
        repeat(15) { p.pass(10 * S); pos += 10 * S; p.see(obs(a, PLAYING, pos), obs(b, PLAYING, pos)) }
        p.see(obs(a, PLAYING, pos))
        assertEquals(listOf("Song Y"), p.done.map { it.track })
        assertEquals(150 * S, p.done.single().playedMs)
        assertEquals(1, p.store.loadOpenPlays().size)
    }

    @Test fun aPlayerThatNeverReportsTheEndIsCappedAtTheDuration() {
        val p = Phone()
        p.see(obs(id("Song A"), PLAYING, 0))
        repeat(20) { p.pass(30 * S); p.tick() } // ten minutes of silence from the app
        val a = p.done.single()
        assertEquals(EndReason.STALE_NO_END, a.endReason)
        assertEquals(200 * S, a.playedMs)
        assertEquals(Confidence.LOW, a.confidence)
    }

    @Test fun aWallClockJumpIsFlaggedAndCannotDistortTheSpan() {
        val p = Phone()
        p.play(id("Song A"), 0, 60 * S)
        p.wallOffset += 60 * MIN // time zone or manual clock change
        p.play(id("Song A"), 60 * S, 60 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        val a = p.done.single()
        assertTrue(PlayFlags.has(a.flags, PlayFlags.CLOCK_ADJUSTED))
        assertEquals(120 * S, a.endWallMs - a.startWallMs)
        assertEquals(Confidence.MEDIUM, a.confidence)
    }

    @Test fun youtubeWithoutAResolvedArtistIsStoredButNotCounted() {
        val p = Phone()
        val v = id("Song Title (Official Video)", pkg = YT, artist = "Some Uploader", resolved = false, dur = 210 * S)
        p.play(v, 0, 210 * S)
        p.see()
        val a = p.done.single()
        assertEquals(Qualification.QUALIFIED, a.qualification)
        assertFalse(a.countable)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.ARTIST_UNRESOLVED))
        assertEquals(Confidence.MEDIUM, a.confidence)
    }

    @Test fun otherMediaAppsAreNeverRecorded() {
        val p = Phone(ON.copy(sourceEnabled = mapOf(SourceMapper.SOURCE_UNKNOWN to true)))
        p.play(id("Episode 12", pkg = OTHER), 0, 300 * S)
        p.see()
        assertTrue(p.done.isEmpty())
        assertFalse(SourcePolicies.recordable(SourceMapper.SOURCE_UNKNOWN))
        assertNull(SourcePolicies.forSource("ambient"), "only the recorder's own ambient id is a source")
        assertTrue(SourcePolicies.recordable(SourceMapper.SOURCE_AMBIENT), "ambient recognitions are recorded (owner decision)")
    }

    @Test fun turningASourceOffDiscardsItsPlayInProgress() {
        val p = Phone()
        val a = id("Song A")
        val y = id("Song Y", pkg = YTM)
        p.see(obs(a, PLAYING, 0), obs(y, PLAYING, 0))
        p.pass(60 * S)
        p.see(obs(a, PLAYING, 60 * S), obs(y, PLAYING, 60 * S))
        p.settings(ON.copy(sourceEnabled = mapOf(SourceMapper.SOURCE_SPOTIFY to false)))
        assertEquals(listOf(YTM), p.store.loadOpenPlays().map { it.packageName })
        p.pass(60 * S)
        p.see(obs(id("Song B"), PLAYING, 0), obs(y, PLAYING, 120 * S))
        p.see(obs(id("Song B"), PLAYING, 0))
        assertTrue(p.done.none { it.source == SourceMapper.SOURCE_SPOTIFY }, "nothing stored for Spotify after it was turned off")
        assertEquals(listOf("Song Y"), p.done.map { it.track })
        assertEquals(120 * S, p.done.single().playedMs)
    }

    @Test fun turningRecordingOffDiscardsEverythingInProgress() {
        val p = Phone()
        p.play(id("Song A"), 0, 120 * S)
        p.settings(ON.copy(enabled = false))
        assertTrue(p.store.loadOpenPlays().isEmpty())
        p.processRestart(5 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        assertTrue(p.done.isEmpty())
    }

    @Test fun deleteAllRemovesPlaysAndPlaysInProgress() {
        val p = Phone()
        p.play(id("Song A"), 0, 120 * S)
        p.see(obs(id("Song B"), PLAYING, 0))
        p.engine.deleteAll()
        assertEquals(0, p.store.stats().plays)
        assertTrue(p.store.loadOpenPlays().isEmpty())
        p.pass(100 * S)
        p.see(obs(id("Song B"), PLAYING, 100 * S))
        p.pass(20 * S)
        p.see(obs(id("Song C"), PLAYING, 0))
        // Song B in progress was forgotten; a later observation starts afresh.
        assertTrue(PlayFlags.has(p.stored().single { it.track == "Song B" }.flags, PlayFlags.JOINED_IN_PROGRESS))
    }
}

class RecorderRulesTests {

    @Test fun qualificationFollowsTheVaultQ1Rule() {
        assertEquals(Qualification.QUALIFIED, PlayRules.qualify(100 * S, 200 * S))
        assertEquals(Qualification.NOT_QUALIFIED, PlayRules.qualify(99 * S, 200 * S))
        assertEquals(Qualification.QUALIFIED, PlayRules.qualify(240 * S, 20 * MIN), "capped at 4 minutes")
        assertEquals(Qualification.NOT_QUALIFIED, PlayRules.qualify(25 * S, 25 * S), "tracks under 30 s never qualify")
        assertEquals(Qualification.QUALIFIED, PlayRules.qualify(240 * S, null))
        assertEquals(Qualification.INDETERMINATE, PlayRules.qualify(100 * S, null))
        assertEquals(Qualification.NOT_QUALIFIED, PlayRules.qualify(29 * S, null))
    }

    @Test fun confidenceDescribesHowThePlayWasObserved() {
        assertEquals(Confidence.HIGH, PlayRules.confidence(PlayFlags.METADATA_UPDATED or PlayFlags.AMBIGUOUS_RESTART))
        assertEquals(Confidence.MEDIUM, PlayRules.confidence(PlayFlags.JOINED_IN_PROGRESS))
        assertEquals(Confidence.LOW, PlayRules.confidence(PlayFlags.END_INFERRED or PlayFlags.JOINED_IN_PROGRESS))
    }

    @Test fun countableNeedsQualificationIdentityAndTheSourceRule() {
        val q = Qualification.QUALIFIED
        assertTrue(PlayRules.countable(SourceMapper.SOURCE_SPOTIFY, q, 0))
        assertFalse(PlayRules.countable(SourceMapper.SOURCE_SPOTIFY, Qualification.INDETERMINATE, 0))
        assertFalse(PlayRules.countable(SourceMapper.SOURCE_SPOTIFY, q, PlayFlags.IDENTITY_INCOMPLETE))
        assertTrue(PlayRules.countable(SourceMapper.SOURCE_YOUTUBE_MUSIC, q, PlayFlags.ARTIST_UNRESOLVED),
            "YouTube Music's own artist field is the artist")
        assertFalse(PlayRules.countable(SourceMapper.SOURCE_YOUTUBE, q, PlayFlags.ARTIST_UNRESOLVED))
        assertTrue(PlayRules.countable(SourceMapper.SOURCE_YOUTUBE, q, 0))
        assertFalse(PlayRules.countable(SourceMapper.SOURCE_UNKNOWN, q, 0))
    }
}

class RecorderMapperTests {
    private fun raw(pkg: String, state: RawPlaybackState, artist: String? = "Test Artist", track: String? = "Song A",
                    mediaId: String? = null, osIndex: Int = 0, pos: Long? = 1_000) = RawSessionSnapshot(
        sessionId = "s-$pkg-$osIndex", packageName = pkg, playbackState = state, rawPlaybackStateInt = null,
        artist = artist, track = track, album = "Test Album", mediaId = mediaId, mediaUri = null, artUri = null,
        albumArtUri = null, hasArtBitmap = false, hasAlbumArtBitmap = false, durationMsRaw = 200_000,
        positionRaw = pos, lastPositionUpdateTimeMs = 10_000, playbackSpeed = 1f, osPriorityIndex = osIndex,
    )

    @Test fun oneObservationPerAppPreferringThePlayingSession() {
        val o = ObservationMapper.fromSessions(listOf(
            raw(SPOTIFY, PAUSED, track = "Paused One", osIndex = 0),
            raw(SPOTIFY, PLAYING, track = "Playing One", osIndex = 1),
            raw(YTM, PAUSED),
        ), elapsedNowMs = 12_000)
        assertEquals(listOf(YTM, SPOTIFY).sorted(), o.map { it.packageName })
        val s = o.single { it.packageName == SPOTIFY }
        assertEquals("Playing One", s.identity!!.track)
        assertEquals(3_000L, s.positionMs, "advanced to the capture instant like the relay")
    }

    @Test fun spotifyAdvertsAndNamelessItemsHaveNoIdentity() {
        assertNull(ObservationMapper.identityOf(raw(SPOTIFY, PLAYING, mediaId = "spotify:ad:000")))
        assertNull(ObservationMapper.identityOf(raw(SPOTIFY, PLAYING, track = "  ")))
    }

    @Test fun artistResolutionFollowsTheRelayRules() {
        assertTrue(ObservationMapper.identityOf(raw(SPOTIFY, PLAYING))!!.artistResolved)
        val topic = ObservationMapper.identityOf(raw(YT, PLAYING, artist = "Test Artist - Topic", track = "Song A"))!!
        assertTrue(topic.artistResolved)
        val uploader = ObservationMapper.identityOf(raw(YT, PLAYING, artist = "Random Uploads", track = "my holiday video"))!!
        assertFalse(uploader.artistResolved)
    }

    @Test fun sameRecordingUsesMediaIdsThenTitlesWithLateArtists() {
        assertTrue(ObservationMapper.sameRecording(id("Song A"), id("song  a ", mediaId = null)))
        assertTrue(ObservationMapper.sameRecording(id("Song A", mediaId = null, artist = null), id("Song A", mediaId = null)))
        assertFalse(ObservationMapper.sameRecording(id("Song A", mediaId = null), id("Song A", mediaId = null, artist = "Other")))
        assertFalse(ObservationMapper.sameRecording(id("Song A"), id("Song A", pkg = YTM)))
    }
}

class RecorderStoreTests {
    private fun play(n: Int) = CompletedPlay(
        clientPlayId = "id-$n", source = SourceMapper.SOURCE_SPOTIFY, packageName = SPOTIFY,
        artist = "Test Artist", track = "Song $n", album = null, mediaId = null, trackDurationMs = 200 * S,
        playedMs = 150 * S, startWallMs = 1_000L * n, endWallMs = 1_000L * n + 150 * S, utcOffsetMin = 0,
        bootCount = 1, startElapsedMs = 0, endElapsedMs = 150 * S, startPositionMs = 0, maxPositionMs = 150 * S,
        pauseCount = 0, seekCount = 0, endReason = EndReason.TRACK_CHANGE, flags = 0,
        qualification = Qualification.QUALIFIED, confidence = Confidence.HIGH, countable = n % 2 == 0,
    )

    @Test fun duplicatesAreIgnoredAndSequenceNumbersAreNeverReused() {
        val s = InMemoryRecorderStore()
        s.commit(listOf(play(1), play(2)), emptyList(), 0)
        s.commit(listOf(play(2), play(3)), emptyList(), 0) // replayed commit
        assertEquals(listOf(1L, 2L, 3L), s.page(0, 10).map { it.deviceSeq })
        assertEquals(1, s.stats().countable)
        s.deleteAll()
        s.commit(listOf(play(4)), emptyList(), 0)
        assertEquals(4L, s.page(0, 10).single().deviceSeq)
    }

    @Test fun aFullOutboxKeepsTheOldestAndCountsTheRest() {
        val s = InMemoryRecorderStore(capacity = 2)
        s.commit(listOf(play(1), play(2), play(3)), emptyList(), 0)
        assertEquals(listOf("id-1", "id-2"), s.page(0, 10).map { it.play.clientPlayId })
        assertEquals(1, s.stats().droppedFull)
    }

    @Test fun aFailedCommitChangesNothing() {
        val s = InMemoryRecorderStore()
        s.commit(listOf(play(1)), emptyList(), 0)
        s.failNextCommit = true
        assertFailsWith<IllegalStateException> { s.commit(listOf(play(2), play(3)), emptyList(), 5) }
        assertEquals(1, s.stats().plays)
        assertEquals(0, s.stats().droppedEmpty)
        assertEquals(1L, s.stats().lastSeq)
    }

    @Test fun codecRoundTripsAwkwardText() {
        val p = play(1).copy(artist = "Tab\there\\ back\nslash \\N", album = null, track = "Ünïcødé ♫ \"q\"")
        assertEquals(p, RecordCodec.decodePlay(RecordCodec.encodePlay(p)))
        val o = OpenPlay("x", YT, id("a\tb", pkg = YT, artist = null, dur = null), -1, 1, 2, -300, null, 3, 4, 5,
            RawPlaybackState.PAUSED, null, 9, 4, 4, 1, 2, PlayFlags.ARTIST_UNRESOLVED)
        assertEquals(o, RecordCodec.decodeOpen(RecordCodec.encodeOpen(o)))
        val st = RecorderSettings(true, 1, mapOf(SourceMapper.SOURCE_YOUTUBE to false))
        assertEquals(st, RecordCodec.decodeSettings(RecordCodec.encodeSettings(st)))
    }

    @Test fun damagedSettingsFallBackToRecordingOff() {
        assertEquals(RecorderSettings(), RecordCodec.decodeSettings("garbage"))
        assertEquals(RecorderSettings(), RecordCodec.decodeSettings(null))
        assertFalse(RecordCodec.decodeSettings("s9\ttrue\t1\t").enabled)
    }
}

class RecorderExportTests {
    @Test fun exportIsJsonLinesWithOnlyWhitelistedFields() {
        val s = InMemoryRecorderStore()
        val p = Phone()
        p.play(id("Quote \" and \\ and \u0001 and \u2028"), 0, 120 * S)
        p.see()
        s.commit(p.done, emptyList(), 0)
        val out = StringBuilder()
        assertEquals(1, RecorderExport.writeAll(s, 1_900_000_000_000, out, pageSize = 1))
        val lines = out.lines().filter { it.isNotEmpty() }
        assertEquals(2, lines.size)
        assertTrue(lines[0].startsWith("{\"format\":\"lde-companion-export\",\"version\":1,"))
        val line = lines[1]
        assertTrue("\"track\":\"Quote \\\" and \\\\ and \\u0001 and \\u2028\"" in line, line)
        assertTrue("\"played_ms\":120000" in line && "\"track_duration_ms\":200000" in line)
        assertTrue("\"flags\":[]" in line && "\"countable\":true" in line)
        val keys = Regex("\"([a-z_]+)\":").findAll(line).map { it.groupValues[1] }.toList()
        assertEquals(listOf("device_seq", "client_play_id", "source", "package", "artist", "track", "album", "media_id",
            "track_duration_ms", "played_ms", "start_ms", "end_ms", "utc_offset_min", "start_position_ms",
            "max_position_ms", "pause_count", "seek_count", "end_reason", "flags", "qualification", "confidence",
            "countable"), keys)
        assertFalse("boot" in line || "elapsed" in line, "device-internal clocks are not exported")
    }

    @Test fun flagNamesAreStable() {
        assertEquals(listOf("joined_in_progress", "end_inferred", "artist_unresolved"),
            RecorderExport.flagNames(PlayFlags.JOINED_IN_PROGRESS or PlayFlags.END_INFERRED or PlayFlags.ARTIST_UNRESOLVED))
    }
}

/** Source-level guarantees that do not need a device. */
class RecorderStaticChecks {
    private val root = File("src/main/java/com/listeningmirror/companion")
    private fun src(path: String) = File(root, path).readText()

    @Test fun theRecorderHasNoNetworkCode() {
        val files = File(root, "logic/recorder").listFiles()!!.map { it.name to it.readText() } +
            listOf("android/ListeningRecorder.kt", "android/SqliteRecorderStore.kt", "android/RecorderActivity.kt").map { it to src(it) }
        assertTrue(files.size >= 10)
        val banned = listOf("java.net", "HttpURLConnection", "okhttp", "RelayPublisher", "supabase", "Socket", "URL(")
        for ((name, text) in files) for (b in banned) assertFalse(b in text, "$name mentions $b")
    }

    @Test fun theDatabaseLivesInNoBackupStorage() {
        val store = src("android/SqliteRecorderStore.kt")
        assertTrue("noBackupFilesDir" in store)
        assertFalse("getDatabasePath" in store || "SQLiteOpenHelper" in store)
    }

    @Test fun theRecorderScreenIsNotExportedAndTheRelayRunsFirst() {
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertNotNull(Regex("""android:name="\.android\.RecorderActivity"\s+android:exported="false"""").find(manifest))
        val service = src("android/MediaNotificationListenerService.kt")
        val relay = service.indexOf("pub.onSnapshot(snapshot)")
        val rec = service.indexOf("rec.onSessions(snapshot.allSessions)")
        assertTrue(relay in 0 until rec, "the relay is fed before the recorder")
    }

    @Test fun logsNeverIncludeTrackData() {
        val text = src("android/ListeningRecorder.kt")
        Regex("""Log\.[a-z]\(TAG, "([^"]*)"""").findAll(text).forEach { m ->
            val msg = m.groupValues[1]
            assertFalse("track" in msg.lowercase() && "$" in msg, msg)
            assertFalse("artist" in msg.lowercase(), msg)
        }
    }
}
