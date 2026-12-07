package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState
import com.listeningmirror.companion.model.RawPlaybackState.PAUSED
import com.listeningmirror.companion.model.RawPlaybackState.PLAYING
import com.listeningmirror.companion.model.RawPlaybackState.STOPPED
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * Battery regression tests for the recorder: no timer when nothing can
 * change, no database write when nothing changed, and the same durability
 * and accuracy as before. Synthetic data only.
 */

private const val SEC = 1_000L
private const val MINUTE = 60_000L
private val RECORDING = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

/** Counts real writes reaching storage. */
private class CountingStore(val inner: InMemoryRecorderStore = InMemoryRecorderStore()) : RecorderStore by inner {
    var commits = 0
    var down = false
    override fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int) {
        if (down) throw RuntimeException("disk")
        commits++
        inner.commit(completed, open, droppedEmpty)
    }
}

private fun song(name: String, dur: Long? = 200 * SEC) = TrackIdentity(
    SourceMapper.SOURCE_SPOTIFY, SourceMapper.PACKAGE_SPOTIFY, "Test Artist", name, null, "spotify:track:$name", dur, true)

private fun at(t: TrackIdentity?, state: RawPlaybackState, pos: Long?) =
    Observation(SourceMapper.PACKAGE_SPOTIFY, t, state, pos)

/**
 * Drives the engine the way ListeningRecorder does: observations at media
 * events, and a tick only when the engine asks for one (its next deadline).
 */
private class Device(settings: RecorderSettings = RECORDING) {
    val store = CountingStore().also { it.inner.saveSettings(settings) }
    var elapsed = 50_000_000L
    private var n = 0
    var engine = RecorderEngine(store, { "p${++n}" }, { 0 })
    /** Wake-ups the recorder scheduled for itself. */
    var wakeups = 0
    private var nextWakeAt: Long? = null

    init { engine.start(1, now()); reschedule() }

    fun now() = Clock(elapsed, 1_800_000_000_000L + elapsed)
    private fun reschedule() { nextWakeAt = engine.nextWakeDelayMs(now())?.let { elapsed + it } }

    fun see(o: Observation?) {
        engine.observe(listOfNotNull(o), now())
        reschedule()
    }

    /** Lets [ms] pass, running every tick the recorder scheduled in between. */
    fun idle(ms: Long) {
        val end = elapsed + ms
        while (true) {
            val due = nextWakeAt
            if (due == null || due > end) break
            elapsed = due
            wakeups++
            engine.tick(now())
            reschedule()
        }
        elapsed = end
    }

    fun restart(gap: Long) {
        idle(gap)
        engine = RecorderEngine(store, { "p${++n}" }, { 0 })
        engine.start(1, now())
        reschedule()
    }

    /** One track played through with an observation only at start (Spotify sends no periodic events). */
    fun playThrough(t: TrackIdentity, ms: Long) {
        see(at(t, PLAYING, 0))
        idle(ms)
    }

    fun stored() = store.inner.page(0, Int.MAX_VALUE).map { it.play }
}

class RecorderBatteryTests {

    @Test fun noTimerAtAllWhileNothingIsPlaying() {
        val d = Device()
        assertNull(d.engine.nextWakeDelayMs(d.now()))
        d.see(at(song("A"), PAUSED, 30 * SEC)) // a paused app with no play open
        assertNull(d.engine.nextWakeDelayMs(d.now()))
        d.idle(24 * 60 * MINUTE)
        assertEquals(0, d.wakeups, "a silent day costs no recorder wake-ups")
    }

    @Test fun noTimerWhileRecordingIsOff() {
        val d = Device(RecorderSettings())
        d.playThrough(song("A"), 200 * SEC)
        assertNull(d.engine.nextWakeDelayMs(d.now()))
        assertEquals(0, d.wakeups)
        assertEquals(0, d.store.commits)
    }

    @Test fun checkpointsEvery30sWhilePlayingAndOnlyThen() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        assertEquals(30 * SEC, d.engine.nextWakeDelayMs(d.now()))
        d.idle(150 * SEC)
        assertEquals(5, d.wakeups)
        d.see(at(song("A"), STOPPED, 150 * SEC))
        assertNull(d.engine.nextWakeDelayMs(d.now()))
        d.idle(60 * MINUTE)
        assertEquals(5, d.wakeups)
        assertEquals(150 * SEC, d.stored().single().playedMs, "accuracy unchanged")
    }

    @Test fun aPauseSleepsUntilTheIdleTimeoutWithNoWrites() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        d.idle(60 * SEC)
        d.see(at(song("A"), PAUSED, 60 * SEC))
        val commitsAtPause = d.store.commits
        val delay = d.engine.nextWakeDelayMs(d.now())!!
        assertTrue(delay in 30 * MINUTE..31 * MINUTE, "one wake-up at the timeout, not every 30 s: $delay")
        val wakeupsAtPause = d.wakeups
        d.idle(29 * MINUTE)
        assertEquals(wakeupsAtPause, d.wakeups)
        assertEquals(commitsAtPause, d.store.commits, "a long pause writes nothing")
        d.idle(2 * MINUTE)
        assertEquals(wakeupsAtPause + 1, d.wakeups)
        assertEquals(EndReason.PAUSE_TIMEOUT, d.stored().single().endReason)
        assertNull(d.engine.nextWakeDelayMs(d.now()))
    }

    @Test fun repeatedIdenticalCallbacksWriteNothing() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        val c = d.store.commits
        repeat(50) { d.see(at(song("A"), PLAYING, 0)) } // same instant: heartbeat or duplicate callbacks
        assertEquals(c, d.store.commits)
        d.see(at(song("A"), PAUSED, 0))
        val c2 = d.store.commits
        repeat(20) { d.elapsed += 10 * SEC; d.see(at(song("A"), PAUSED, 0)) }
        assertEquals(c2, d.store.commits, "repeated paused callbacks write nothing")
        assertEquals(c2 + 0, d.store.commits)
        assertTrue(d.engine.counters().commitsSkipped >= 70)
    }

    @Test fun otherAppsAndUnrecordedEventsWriteNothing() {
        val d = Device()
        val other = Observation("org.example.podcasts", TrackIdentity(SourceMapper.SOURCE_UNKNOWN,
            "org.example.podcasts", "Host", "Episode", null, null, 3_600 * SEC, false), PLAYING, 0)
        val before = d.store.commits
        repeat(30) { d.elapsed += 10 * SEC; d.engine.observe(listOf(other), d.now()) }
        assertEquals(before, d.store.commits)
        assertNull(d.engine.nextWakeDelayMs(d.now()))
    }

    @Test fun aPausedPlaySurvivesAProcessDeathWithoutIdleCheckpoints() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        d.idle(90 * SEC)
        d.see(at(song("A"), PAUSED, 90 * SEC))
        d.restart(gap = 20 * MINUTE) // checkpoint clocks are 20 min old: never refreshed while paused
        d.see(at(song("A"), PAUSED, 90 * SEC))
        d.see(at(song("A"), PLAYING, 90 * SEC))
        d.idle(110 * SEC)
        d.see(at(song("B"), PLAYING, 0))
        val a = d.stored().single()
        assertEquals("p1", a.clientPlayId, "resumed, same play")
        assertEquals(200 * SEC, a.playedMs)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.RESUMED_AFTER_PROCESS_DEATH))
        assertEquals(EndReason.TRACK_CHANGE, a.endReason)
    }

    @Test fun aPausedPlayRestoredAfterItsTimeoutEndsWhereAudioStopped() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        d.idle(90 * SEC)
        d.see(at(song("A"), PAUSED, 90 * SEC))
        val pausedAtWall = d.now().wallMs
        // The process dies right after the pause, before the timeout wake-up.
        d.elapsed += 45 * MINUTE
        d.engine = RecorderEngine(d.store, { "q" }, { 0 })
        d.engine.start(1, d.now())
        val a = d.stored().single()
        assertEquals(EndReason.PAUSE_TIMEOUT, a.endReason)
        assertEquals(pausedAtWall, a.endWallMs)
        assertEquals(90 * SEC, a.playedMs)
        assertFalse(PlayFlags.has(a.flags, PlayFlags.END_INFERRED), "the end was observed")
    }

    @Test fun aPausedPlayThatMovedDuringTheDeathIsNotResumed() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        d.idle(60 * SEC)
        d.see(at(song("A"), PAUSED, 60 * SEC))
        d.restart(gap = 5 * MINUTE)
        d.see(at(song("A"), PLAYING, 150 * SEC)) // it played on while we were dead: unknown time
        assertEquals(EndReason.PROCESS_DEATH, d.stored().single().endReason)
        assertEquals(60 * SEC, d.stored().single().playedMs, "nothing unobserved is credited")
    }

    @Test fun failedWritesBackOffInsteadOfRetryingEvery30s() {
        val d = Device()
        d.see(at(song("A"), PLAYING, 0))
        d.store.down = true
        d.see(at(song("A"), STOPPED, 0)) // nothing open, but the empty-play counter must be written
        val delays = mutableListOf<Long>()
        repeat(8) {
            val delay = d.engine.nextWakeDelayMs(d.now())!!
            delays += delay
            d.elapsed += delay
            d.engine.tick(d.now())
        }
        assertEquals(listOf(30_000L, 60_000L, 120_000L, 240_000L, 480_000L, 900_000L, 900_000L, 900_000L), delays)
        d.store.down = false
        d.elapsed += 900_000L
        d.engine.tick(d.now())
        assertNull(d.engine.nextWakeDelayMs(d.now()), "recovered: back to no timer")
        assertEquals(1, d.store.inner.stats().droppedEmpty)
    }

    /**
     * A synthetic day: 3 h of listening (4-minute tracks, events only at
     * track changes, like Spotify), two 20-minute pauses, the rest silent.
     * These bounds are the regression benchmark (COMPANION_BATTERY.md §4).
     */
    @Test fun aTypicalDayStaysWithinTheWakeupAndWriteBudget() {
        val d = Device()
        var track = 0
        fun listen(minutes: Int) {
            repeat(minutes / 4) {
                track++
                d.see(at(song("T$track", dur = 240 * SEC), PLAYING, 0))
                d.idle(240 * SEC)
            }
        }
        d.idle(7 * 60 * MINUTE)          // night
        listen(60)                        // commute
        d.see(at(song("T$track", dur = 240 * SEC), PAUSED, 240 * SEC))
        d.idle(20 * MINUTE)
        d.see(at(null, STOPPED, null))
        d.idle(4 * 60 * MINUTE)           // work, silent
        listen(60)
        d.see(at(song("T$track", dur = 240 * SEC), PAUSED, 240 * SEC))
        d.idle(20 * MINUTE)
        d.see(at(null, STOPPED, null))
        d.idle(3 * 60 * MINUTE)
        listen(60)                        // evening
        d.see(at(null, STOPPED, null))
        d.idle(24 * 60 * MINUTE - (d.elapsed - 50_000_000L))

        val c = d.engine.counters()
        println("BENCH synthetic day: plays=${d.stored().size} wakeups=${d.wakeups} commits=${d.store.commits} " +
            "observations=${c.observations} ticks=${c.ticks} skipped=${c.commitsSkipped}")
        assertEquals(45, d.stored().size)
        assertTrue(d.stored().all { it.qualification == Qualification.QUALIFIED })
        // 3 h playing at one checkpoint per 30 s = 360, plus nothing else.
        assertTrue(d.wakeups in 350..370, "wake-ups ${d.wakeups}")
        // One write per checkpoint/track change/pause; none while silent or paused.
        assertTrue(d.store.commits <= 420, "commits ${d.store.commits}")
        // The previous design ticked every 30 s all day and wrote on every tick.
        val previousDesignTicks = 24 * 60 * 2
        assertTrue(d.wakeups * 4 < previousDesignTicks, "at least 4x fewer wake-ups than before")
    }
}

class RecorderBatteryStaticChecks {
    private val root = File("src/main/java/com/listeningmirror/companion")

    @Test fun theRecorderHasNoFixedPeriodTimer() {
        val rec = File(root, "android/ListeningRecorder.kt").readText()
        assertFalse("TICK_MS" in rec)
        assertTrue("nextWakeDelayMs" in rec)
        assertEquals(1, Regex("postDelayed\\(").findAll(rec).count(), "one timer, armed from the engine's deadline")
    }

    @Test fun recordingOffMeansSnapshotsAreNotEvenForwarded() {
        val rec = File(root, "android/ListeningRecorder.kt").readText()
        assertTrue("if (!accepting) return" in rec)
    }

    @Test fun theDatabaseUsesWalWithFullSyncAndTruncatesItAfterDelete() {
        val store = File(root, "android/SqliteRecorderStore.kt").readText()
        assertTrue("ENABLE_WRITE_AHEAD_LOGGING" in store)
        assertTrue("pragma synchronous = full" in store, "durability across power loss is kept")
        assertTrue("wal_checkpoint(truncate)" in store, "deleted plays do not linger in the WAL")
        assertFalse("db.delete(\"open_plays\", null, null)\n            for (o in open)" in store, "no rewrite of every checkpoint row")
    }
}
