package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.logic.sync.CloudPolicy
import com.listeningmirror.companion.model.RawPlaybackState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * Songs recognized by Ambient mode are recorded like any other source
 * (owner decision, 15 Dec 2026). Synthetic data only.
 */

private const val S = 1_000L
private const val MIN = 60_000L
private val ON = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

/** The recorder's view of the phone: media sessions plus Ambient, as ListeningRecorder merges them. */
private class Room(settings: RecorderSettings = ON) {
    var elapsed = 9_000_000L
    val store = InMemoryRecorderStore().also { it.saveSettings(settings) }
    private var n = 0
    val engine = RecorderEngine(store, { "play-${++n}" }, { 60 })
    var ambient: AmbientState? = null
    var media: List<Observation> = emptyList()
    val done = mutableListOf<CompletedPlay>()

    init { done += engine.start(1, now()).completed }

    fun now() = Clock(elapsed, 1_800_000_000_000L + elapsed)
    fun observe() { done += engine.observe(AmbientObservations.merge(media, AmbientObservations.at(ambient, elapsed)), now()).completed }
    fun tick() { done += engine.tick(now()).completed }

    /** Ambient recognized [track] at [posMs] into it (null: heard nothing). */
    fun heard(track: String?, posMs: Long? = null, artist: String = "Radio Artist") {
        val h = track?.let { AmbientHeard.of(artist, it, null, null, posMs, elapsed) }
        ambient = (ambient ?: AmbientState(null, null)).next(h, elapsed)
        observe()
    }

    /** Time passes with the recorder's own wake-ups (30 s checkpoints, and ambient's changes on time). */
    fun pass(ms: Long) {
        val end = elapsed + ms
        while (elapsed < end) {
            val change = AmbientObservations.nextChangeElapsedMs(ambient, elapsed)
            val next = minOf(end, elapsed + 30 * S, change ?: Long.MAX_VALUE)
            elapsed = next
            if (change != null && change == next) observe() else tick()
        }
    }

    /** One song on the radio, recognized every 30 s (Shazam gives no length) for [ms]. */
    fun song(track: String, fromPos: Long, ms: Long) {
        heard(track, fromPos)
        var t = 0L
        while (t + 30 * S <= ms) { pass(30 * S); t += 30 * S; heard(track, fromPos + t) }
        if (ms > t) pass(ms - t)
    }
}

class AmbientRecorderTests {

    @Test fun aRadioSongIsOnePlayFromItsFirstRecognitionToTheNextSong() {
        val r = Room()
        r.song("Song One", fromPos = 20 * S, ms = 180 * S)
        r.heard("Song Two", 5 * S)
        val p = r.done.single()
        assertEquals(SourceMapper.SOURCE_AMBIENT, p.source)
        assertEquals("Song One", p.track)
        assertEquals("Radio Artist", p.artist)
        assertEquals(180 * S, p.playedMs)
        assertEquals(EndReason.TRACK_CHANGE, p.endReason)
        assertNull(p.trackDurationMs, "recognition states no length; none is invented")
        assertNull(p.mediaId)
        assertEquals(Qualification.QUALIFIED, p.qualification)
        assertTrue(p.countable, "ambient listening counts like any other")
        assertTrue(PlayFlags.has(p.flags, PlayFlags.JOINED_IN_PROGRESS))
    }

    @Test fun aQuietMomentDoesNotSplitTheSongOrCountTheSilence() {
        val r = Room()
        r.song("Song One", fromPos = 10 * S, ms = 60 * S)
        r.heard(null)                       // too quiet, or talk over the song
        r.pass(40 * S)
        r.song("Song One", fromPos = 110 * S, ms = 60 * S)
        r.heard("Song Two", 0)
        val p = r.done.single()
        assertEquals("Song One", p.track)
        assertEquals(120 * S, p.playedMs, "the 40 s with nothing recognized are not counted")
    }

    @Test fun nothingRecognizedForAWhileEndsTheSongWhereItWasLastHeard() {
        val r = Room()
        r.song("Song One", fromPos = 0, ms = 90 * S)
        r.heard(null)
        r.pass(AmbientObservations.GRACE_MS + 30 * S)
        val p = r.done.single()
        assertEquals(EndReason.STOPPED, p.endReason)
        assertEquals(90 * S, p.playedMs)
        assertEquals(p.startWallMs + 90 * S, p.endWallMs)
    }

    @Test fun aSilentRecognizerStopsTheClockInsteadOfCountingForever() {
        val r = Room()
        r.heard("Song One", 0)
        r.pass(30 * MIN)                    // the loop died without a word
        val p = r.done.single()
        assertEquals(AmbientHeard.VALID_MS + 1, p.playedMs, "credited at most until the recognition went stale")
        assertEquals(EndReason.STOPPED, p.endReason)
    }

    @Test fun shortlyHeardSongsAreKeptButNotCounted() {
        val r = Room()
        r.heard("Jingle", 0)
        r.pass(20 * S)
        r.heard("Song Two", 0)
        val p = r.done.single()
        assertEquals(Qualification.NOT_QUALIFIED, p.qualification)
        assertFalse(p.countable)
        assertEquals(Qualification.QUALIFIED, PlayRules.qualify(SourceMapper.SOURCE_AMBIENT, 30 * S, null))
        assertEquals(Qualification.INDETERMINATE, PlayRules.qualify(SourceMapper.SOURCE_SPOTIFY, 100 * S, null), "other sources unchanged")
    }

    @Test fun ambientNeverEndsOrMergesWithAPhoneAppsPlay() {
        val r = Room()
        val sp = TrackIdentity(SourceMapper.SOURCE_SPOTIFY, SourceMapper.PACKAGE_SPOTIFY, "A", "Phone Song", null, "spotify:track:x", 200 * S, true)
        r.media = listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, sp, RawPlaybackState.PLAYING, 0))
        r.heard(null)                       // the phone plays: ambient hears nothing
        r.pass(120 * S)
        r.media = listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, sp, RawPlaybackState.PLAYING, 120 * S))
        r.observe()
        r.media = listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, null, RawPlaybackState.STOPPED, null))
        r.observe()
        val p = r.done.single()
        assertEquals(SourceMapper.SOURCE_SPOTIFY, p.source)
        assertEquals(120 * S, p.playedMs)
    }

    @Test fun theAmbientSourceCanBeSwitchedOffAndNeedsTheNewNotice() {
        val off = Room(ON.copy(sourceEnabled = mapOf(SourceMapper.SOURCE_AMBIENT to false)))
        off.song("Song One", 0, 120 * S)
        off.heard("Song Two", 0)
        assertTrue(off.done.isEmpty())
        assertTrue(ON.records(SourceMapper.SOURCE_AMBIENT), "on by default once the notice is accepted")
        val olderNotice = ON.copy(disclosureAccepted = 2)
        assertFalse(olderNotice.records(SourceMapper.SOURCE_AMBIENT), "accepted before ambient was in the notice")
        assertFalse(olderNotice.records(SourceMapper.SOURCE_SPOTIFY), "recording waits for the updated notice")
        assertTrue(RecorderDisclosure.TEXT.contains("Ambient mode recognizes"))
    }

    @Test fun ambientPlaysAreUploadableAndKeepTheirOwnSourceId() {
        assertTrue(SourceMapper.SOURCE_AMBIENT in CloudPolicy.UPLOADABLE)
        assertEquals("ambient_android", SourceMapper.SOURCE_AMBIENT)
        assertFalse(SourceMapper.sourceFor(SourceMapper.PACKAGE_AMBIENT) == SourceMapper.SOURCE_AMBIENT,
            "no Android app can pose as ambient")
    }

    @Test fun repeatedNothingHeardCostsNothing() {
        val s = AmbientState(null, null)
        assertEquals(s, s.next(null, 1))
        val heard = s.next(AmbientHeard.of("A", "T", null, null, 0, 0), 0).next(null, 10)
        assertEquals(heard, heard.next(null, 20), "a second 'nothing' changes nothing")
        assertNull(AmbientObservations.at(null, 0), "ambient never used: no observation at all")
    }
}
