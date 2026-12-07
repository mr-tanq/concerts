package com.listeningmirror.companion.transport

import com.listeningmirror.companion.model.CurrentListeningState
import java.io.File
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/* Battery rules of the relay transport. Synthetic states only. */

private fun state(
    track: String = "Song A",
    playing: Boolean = true,
    pos: Long? = 60_000,
    dur: Long? = 200_000,
    capturedAt: String = "2026-12-07T10:00:00.000Z",
) = CurrentListeningState(
    source = "spotify_android", artist = "Test Artist", primaryArtist = "Test Artist", track = track,
    album = null, artwork = null, isPlaying = playing, durationMs = dur, positionMs = pos,
    externalId = null, externalUrl = null, confidence = null, capturedAt = capturedAt, controlsSupported = false,
)

class RelayPublishPolicyTests {
    private fun same(a: CurrentListeningState?, aAt: Long, b: CurrentListeningState?, bAt: Long) =
        RelayPublishPolicy.sameForMirror(a, aAt, b, bAt)

    @Test fun nothingAfterNothingIsNotNews() {
        assertTrue(same(null, 0, null, 5_000))
        assertFalse(same(null, 0, state(), 0))
        assertFalse(same(state(), 0, null, 0))
    }

    @Test fun aPlayingPositionWhereInterpolationPutsItIsNotNews() {
        val a = state(pos = 60_000)
        assertTrue(same(a, 1_000, state(pos = 70_000, capturedAt = "later"), 11_000))
        assertTrue(same(a, 1_000, state(pos = 70_900), 11_000), "within 1 s")
        assertFalse(same(a, 1_000, state(pos = 72_000), 11_000), "a 2 s jump is a seek")
        assertFalse(same(a, 1_000, state(pos = 5_000), 11_000), "seek back")
    }

    @Test fun pausedPositionsDoNotMove() {
        val a = state(playing = false, pos = 60_000)
        assertTrue(same(a, 0, state(playing = false, pos = 60_000), 600_000))
        assertFalse(same(a, 0, state(playing = false, pos = 90_000), 600_000))
    }

    @Test fun interpolationStopsAtTheDuration() {
        assertTrue(same(state(pos = 195_000), 0, state(pos = 200_000), 30_000))
    }

    @Test fun anyOtherChangeIsNews() {
        val a = state()
        assertFalse(same(a, 0, state(playing = false), 0), "pause")
        assertFalse(same(a, 0, state(track = "Song B"), 0), "track")
        assertFalse(same(a, 0, a.copy(artwork = "https://example.invalid/a.jpg"), 0), "artwork")
        assertFalse(same(a, 0, state(dur = null), 0), "duration")
        assertFalse(same(a, 0, state(pos = null), 0), "position lost")
    }

    @Test fun nothingIsRepublishedOnlyWhenNothingWasAlreadyAccepted() {
        assertTrue(RelayPublishPolicy.needsPublish(null, null), "unknown after start: publish")
        assertTrue(RelayPublishPolicy.needsPublish(null, false))
        assertFalse(RelayPublishPolicy.needsPublish(null, true))
        assertTrue(RelayPublishPolicy.needsPublish(state(), true))
    }

    @Test fun theHeartbeatSleepsOnlyAfterNothingWasAccepted() {
        assertTrue(RelayPublishPolicy.keepHeartbeat(state(), accepted = true, hasSecret = true))
        assertTrue(RelayPublishPolicy.keepHeartbeat(state(playing = false), accepted = true, hasSecret = true),
            "a paused track stays on Mirror, so its row is kept fresh")
        assertTrue(RelayPublishPolicy.keepHeartbeat(null, accepted = false, hasSecret = true), "failed: keep trying")
        assertFalse(RelayPublishPolicy.keepHeartbeat(null, accepted = true, hasSecret = true))
        assertFalse(RelayPublishPolicy.keepHeartbeat(state(), accepted = true, hasSecret = false))
    }
}

class SequenceReservationTests {
    private class Disk(var value: Long = 0, var fail: Boolean = false) {
        var writes = 0
        fun read() = value
        fun write(v: Long) { if (fail) throw IOException("disk"); value = v; writes++ }
    }

    private fun reservation(d: Disk, block: Long = 100) = SequenceReservation(block, d::read, d::write)

    @Test fun strictlyIncreasingWithOneWritePerBlock() {
        val d = Disk(41)
        val r = reservation(d)
        val got = (1..250).map { r.next() }
        assertEquals((42L..291L).toList(), got)
        assertEquals(3, d.writes, "250 sequences, 3 ceiling writes instead of 250")
        assertTrue(d.value >= 291)
    }

    @Test fun aRestartNeverReusesAValue() {
        val d = Disk(0)
        val first = reservation(d)
        val used = (1..7).map { first.next() }
        val afterRestart = reservation(d).next() // process died; in-memory state lost
        assertTrue(afterRestart > used.max(), "$afterRestart must exceed ${used.max()}")
    }

    @Test fun aFailedWriteHandsOutNothingAndRecovers() {
        val d = Disk(10, fail = true)
        val r = reservation(d)
        assertFailsWith<IOException> { r.next() }
        assertFailsWith<IOException> { r.next() }
        d.fail = false
        assertEquals(11, r.next())
    }

    @Test fun anOldPerPublishCounterFileIsContinuedSafely() {
        // Before this change the file held the last USED value; it is now
        // read as a ceiling, which is equally safe: the next value is above it.
        val d = Disk(12_345)
        assertEquals(12_346, reservation(d).next())
    }
}

/** Source-level guarantees for the transport. */
class TransportBatteryStaticChecks {
    private val root = File("src/main/java/com/listeningmirror/companion")

    @Test fun relayRequestsReuseConnections() {
        val http = File(root, "transport/RelayHttp.kt").readText()
        val tryBody = http.substringAfter("try {").substringBefore("} catch")
        assertFalse("disconnect()" in tryBody, "no disconnect on the success path")
        for (f in listOf("transport/RelayPublisher.kt", "transport/AmbientControlClient.kt")) {
            val text = File(root, f).readText()
            assertTrue("RelayHttp.postJson" in text, f)
            assertFalse("disconnect()" in text, f)
        }
    }

    @Test fun theSecretIsDecryptedOncePerProcess() {
        val store = File(root, "transport/DeviceSecretStore.kt").readText()
        assertTrue("cache[blobFile.absolutePath]?.let { return it }" in store)
    }

    @Test fun theAppHoldsNoWakeLocksAndSetsNoAlarms() {
        val offenders = root.walkTopDown().filter { it.isFile && it.extension == "kt" }.filter { f ->
            val t = f.readText()
            "WakeLock" in t || "newWakeLock" in t || "AlarmManager" in t || "setExactAndAllowWhileIdle" in t
        }.map { it.name }.toList()
        assertEquals(emptyList(), offenders, "Doze compatibility: nothing may keep the CPU awake or wake it")
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertFalse("WAKE_LOCK" in manifest)
        assertFalse("REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" in manifest)
    }
}
