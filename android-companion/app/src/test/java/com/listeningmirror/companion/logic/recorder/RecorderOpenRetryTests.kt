package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState.PLAYING
import java.io.File
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * The recorder database cannot be opened when the Companion starts. The
 * engine must exist anyway, retry the open on its own bounded timer (no
 * media events needed) and recover fully once storage works. Synthetic data.
 */

private const val SEC = 1_000L
private const val MINUTE = 60_000L
private val ON = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

private fun track(name: String) = TrackIdentity(
    SourceMapper.SOURCE_SPOTIFY, SourceMapper.PACKAGE_SPOTIFY, "Test Artist", name, null, "spotify:track:$name", 200 * SEC, true)

/** The database file: fails to open [failures] times, then opens. */
private class Disk(var failures: Int, val asIOException: Boolean = false) {
    val inner = InMemoryRecorderStore().also { it.saveSettings(ON) }
    var opens = 0
    fun open(): RecorderStore {
        opens++
        if (failures > 0) {
            failures--
            if (asIOException) throw IOException("cannot open")
            throw IllegalStateException("cannot open")
        }
        return inner
    }
}

/** Runs ListeningRecorder's loop with ticks only: no observation is ever delivered. */
private class TickOnly(val disk: Disk, boot: Int = 1, var elapsed: Long = 90_000_000L) {
    val store = LazyRecorderStore { disk.open() }
    val engine = RecorderEngine(store, { "r${elapsed}" }, { 0 })
    val delays = mutableListOf<Long>()
    private var nextAt: Long? = null

    init { engine.start(boot, now()); reschedule() }

    fun now() = Clock(elapsed, 1_800_000_000_000L + elapsed)
    private fun reschedule() { nextAt = engine.nextWakeDelayMs(now())?.also { delays += it }?.let { elapsed + it } }

    fun idle(ms: Long) {
        val end = elapsed + ms
        while (true) {
            val due = nextAt ?: break
            if (due > end) break
            elapsed = due
            engine.tick(now())
            reschedule()
        }
        elapsed = end
    }
}

class RecorderOpenRetryTests {

    @Test fun theEngineIsBuiltWithoutOpeningStorage() {
        val disk = Disk(failures = 0)
        val lazy = LazyRecorderStore { disk.open() }
        RecorderEngine(lazy, { "x" }, { 0 })
        assertEquals(0, disk.opens)
        assertFalse(lazy.isOpen)
    }

    @Test fun aFailedOpenSchedulesBoundedRetriesAndRecoversWithoutMediaEvents() {
        val r = TickOnly(Disk(failures = 8))
        assertFalse(r.engine.isStarted)
        assertEquals(1, r.engine.health().consecutiveFailures)
        assertEquals(30 * SEC, r.engine.nextWakeDelayMs(r.now()), "a retry is scheduled at once")

        r.idle(3 * 60 * MINUTE)
        assertEquals(
            listOf(30 * SEC, 60 * SEC, 2 * MINUTE, 4 * MINUTE, 8 * MINUTE, 15 * MINUTE, 15 * MINUTE, 15 * MINUTE),
            r.delays.take(8),
            "30 s doubling, capped at 15 min",
        )
        assertTrue(r.delays.all { it <= RecorderEngine.RETRY_MAX_MS })
        assertTrue(r.engine.isStarted, "recovered by ticks alone")
        assertEquals(9, r.disk.opens, "8 failures, then one successful open, then no more opens")
        assertEquals(0, r.engine.health().consecutiveFailures)
        assertNull(r.engine.nextWakeDelayMs(r.now()), "recovered and idle: no timer at all")

        val wakeups = r.delays.size
        r.idle(24 * 60 * MINUTE)
        assertEquals(wakeups, r.delays.size, "no further wake-ups once started and idle")
    }

    @Test fun aNonRuntimeOpenFailureIsRetriedToo() {
        val r = TickOnly(Disk(failures = 2, asIOException = true))
        assertFalse(r.engine.isStarted)
        assertTrue(r.engine.health().lastFailure.orEmpty().contains("StorageUnavailableException"), "${r.engine.health().lastFailure}")
        r.idle(5 * MINUTE)
        assertTrue(r.engine.isStarted)
    }

    @Test fun aPlayOpenBeforeTheRestartIsRecoveredOnceStorageOpens() {
        // A previous run checkpointed a play in progress, then the process died.
        val disk = Disk(failures = 0)
        val before = RecorderEngine(disk.inner, { "p1" }, { 0 })
        var t = 10_000_000L
        fun c() = Clock(t, 1_800_000_000_000L + t)
        before.start(1, c())
        before.observe(listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, track("A"), PLAYING, 0)), c())
        t += 90 * SEC
        before.tick(c())
        assertEquals(1, disk.inner.loadOpenPlays().size, "checkpoint on disk")

        // After a reboot the database cannot be opened at first.
        disk.failures = 3
        val r = TickOnly(disk, boot = 2, elapsed = 5 * MINUTE)
        assertFalse(r.engine.isStarted)
        r.idle(60 * MINUTE)
        assertTrue(r.engine.isStarted)
        val stored = disk.inner.page(0, 10).map { it.play }
        assertEquals(1, stored.size, "the interrupted play is closed and stored")
        assertTrue(stored.single().playedMs >= 60 * SEC)
        assertTrue(disk.inner.loadOpenPlays().isEmpty())
        assertNull(r.engine.nextWakeDelayMs(r.now()))
    }

    @Test fun recordingOffStillRetriesUntilSettingsAreKnown() {
        // Until the settings can be read the engine cannot know recording is off,
        // so it keeps retrying (bounded); afterwards it sleeps with no timer.
        val disk = Disk(failures = 2).also { it.inner.saveSettings(RecorderSettings()) }
        val r = TickOnly(disk)
        r.idle(10 * MINUTE)
        assertTrue(r.engine.isStarted)
        assertNull(r.engine.nextWakeDelayMs(r.now()))
    }

    @Test fun theFirstSuccessfulOpenIsKept() {
        val disk = Disk(failures = 1)
        val lazy = LazyRecorderStore { disk.open() }
        assertFailsWith<IllegalStateException> { lazy.loadSettings() }
        assertEquals(ON, lazy.loadSettings())
        lazy.stats(); lazy.loadOpenPlays()
        assertEquals(2, disk.opens)
        assertEquals(2, lazy.openAttempts)
    }

    @Test fun theRecorderOpensItsDatabaseLazily() {
        val src = File("src/main/java/com/listeningmirror/companion/android/ListeningRecorder.kt").readText()
        val start = src.substringAfter("fun start()").substringBefore("fun onSessions")
        assertTrue("LazyRecorderStore { SqliteRecorderStore.get(appContext) }" in start,
            "an open failure at start must not leave the recorder without an engine (and without a retry timer)")
        val sqlite = File("src/main/java/com/listeningmirror/companion/android/SqliteRecorderStore.kt").readText()
        assertTrue("db.close()" in sqlite.substringAfter("private fun open("), "a failed open closes its handle")
    }
}
