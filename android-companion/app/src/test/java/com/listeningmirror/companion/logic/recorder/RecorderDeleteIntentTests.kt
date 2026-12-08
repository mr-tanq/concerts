package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState.PLAYING
import com.listeningmirror.companion.model.RawPlaybackState.STOPPED
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/*
 * LDE.4b durability fix: "delete during a storage failure" used to be held
 * only in memory, so a process death before storage recovered lost the
 * request. The request is now a durable marker (a file on the phone). Synthetic data.
 */

private val ON_D = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

private class IntentMarker : DeleteIntent {
    var set = false
    var failSet = false
    var failClear = 0
    override fun isSet() = set
    override fun set() { if (failSet) throw IllegalStateException("disk full"); set = true }
    override fun clear() { if (failClear > 0) { failClear--; throw IllegalStateException("io") }; set = false }
}

private class IntentDisk(val inner: InMemoryRecorderStore = InMemoryRecorderStore().also { it.saveSettings(ON_D) }) : RecorderStore by inner {
    var failDeletes = false
    override fun deleteAll() { if (failDeletes) throw IllegalStateException("delete"); inner.deleteAll() }
}

private fun songD(n: String) = TrackIdentity(SourceMapper.SOURCE_SPOTIFY, SourceMapper.PACKAGE_SPOTIFY, "Synthetic Artist", n, null, "spotify:track:$n", 200_000, true)

class RecorderDeleteIntentTests {
    private var t = 10_000_000L
    private fun c() = Clock(t, 1_800_000_000_000L + t)
    private fun engine(d: IntentDisk, m: IntentMarker) = RecorderEngine(d, { "id-$t" }, { 0 }, deleteIntent = m).also { it.start(1, c()) }

    /** One finished play in the outbox. */
    private fun record(e: RecorderEngine, name: String) {
        e.observe(listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, songD(name), PLAYING, 0)), c())
        t += 100_000
        e.observe(listOf(Observation(SourceMapper.PACKAGE_SPOTIFY, songD(name), STOPPED, 100_000)), c())
        t += 10_000
    }

    @Test fun aDeleteThatStorageRefusedSurvivesProcessDeath() {
        val disk = IntentDisk(); val marker = IntentMarker()
        val e1 = engine(disk, marker)
        record(e1, "A")
        assertEquals(1L, disk.inner.stats().plays)
        disk.failDeletes = true
        assertFalse(e1.deleteAll(), "storage refused the delete")
        assertTrue(marker.set, "the request is durable")
        assertTrue(e1.deleteRequested)
        // The process dies here; storage recovers later.
        disk.failDeletes = false
        val e2 = engine(disk, marker)
        assertEquals(0L, disk.inner.stats().plays, "the new process carried out the delete before anything else")
        assertFalse(marker.set)
        assertFalse(e2.deleteRequested)
        record(e2, "B")
        assertEquals(1L, disk.inner.stats().plays, "recording continues normally")
    }

    @Test fun aSuccessfulDeleteLeavesNoMarker() {
        val disk = IntentDisk(); val marker = IntentMarker()
        val e = engine(disk, marker)
        record(e, "A")
        assertTrue(e.deleteAll())
        assertFalse(marker.set)
        assertEquals(0L, disk.inner.stats().plays)
    }

    @Test fun nothingNewIsStoredWhileAStaleMarkerCouldStillDeleteIt() {
        // The delete reached storage but removing the marker failed: until the
        // marker is gone, a restart would delete again, so no new play may be
        // stored before then (a repeat can only delete what the owner asked to).
        val disk = IntentDisk(); val marker = IntentMarker()
        val e = engine(disk, marker)
        marker.failClear = 3
        assertFalse(e.deleteAll())
        record(e, "A")
        assertEquals(0L, disk.inner.stats().plays, "held in memory while the marker is stale")
        assertTrue(e.health().deletePending)
        assertTrue(e.nextWakeDelayMs(c()) != null, "a retry is scheduled")
        e.tick(c())   // the marker is removed, then the buffered play is written
        assertFalse(marker.set)
        assertEquals(1L, disk.inner.stats().plays, "the play recorded after the delete is kept")
    }

    @Test fun ifTheMarkerCannotBeWrittenTheDeleteStillHappensInMemoryAsBefore() {
        val disk = IntentDisk(); val marker = IntentMarker().apply { failSet = true }
        val e = engine(disk, marker)
        record(e, "A")
        disk.failDeletes = true
        assertFalse(e.deleteAll())
        assertTrue(e.health().deletePending)
        disk.failDeletes = false
        e.tick(c())
        assertEquals(0L, disk.inner.stats().plays)
    }

    @Test fun aMarkerFoundAtStartWithStorageDownIsRetriedByTheTimer() {
        val disk = IntentDisk(); val marker = IntentMarker()
        engine(disk, marker).let { record(it, "A") }
        marker.set = true
        disk.failDeletes = true
        val e = engine(disk, marker)
        assertFalse(e.isStarted)
        assertTrue(e.nextWakeDelayMs(c()) != null)
        disk.failDeletes = false
        e.tick(c())
        assertTrue(e.isStarted)
        assertEquals(0L, disk.inner.stats().plays)
        assertFalse(marker.set)
    }

    @Test fun storedPlaysAreCountedForUploadScheduling() {
        val disk = IntentDisk(); val marker = IntentMarker()
        val e = engine(disk, marker)
        assertEquals(0L, e.counters().playsStored)
        record(e, "A"); record(e, "B")
        assertEquals(2L, e.counters().playsStored)
    }
}
