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

/**
 * Heartbeat recovery. [Relay] mirrors RelayPublisher.publishNow step for step
 * (skip check, sequence, post, outcome) with the real RelayAttemptState and
 * SequenceReservation; only the clock, disk and network are fakes.
 */
class RelayRecoveryTests {
    private class Relay {
        var diskFails = false
        var networkUp = true
        var ceiling = 0L
        val attempts = RelayAttemptState(RelayConfig.RETRY_BACKOFF_MS)
        val seq = SequenceReservation(1, { ceiling }, { if (diskFails) throw IOException("disk"); ceiling = it })
        var heartbeat = true          // armed at start()
        var retryIn: Long? = null
        val stored = mutableListOf<Pair<Long, CurrentListeningState?>>()
        var skipped = 0

        fun publish(toSend: CurrentListeningState?) {
            if (!attempts.needsPublish(toSend)) { skipped++; heartbeat = false; return }
            val n = try { seq.next() } catch (e: Exception) { apply(attempts.failed()); return }
            if (networkUp) { stored += n to toSend; apply(attempts.accepted(toSend)) } else apply(attempts.failed())
        }
        private fun apply(next: RelayAttemptState.Next) { heartbeat = next.keepHeartbeat; retryIn = next.retryInMs }
    }

    @Test fun aSequenceFailureKeepsTheHeartbeatAndRetries() {
        val r = Relay()
        r.publish(state())
        r.diskFails = true
        r.publish(state(pos = 90_000))
        assertTrue(r.heartbeat, "heartbeat kept")
        assertEquals(2_000, r.retryIn, "fast retry scheduled")
        assertEquals(1, r.attempts.consecutiveFailures)
        assertEquals(1, r.stored.size, "nothing sent without a persisted sequence")
    }

    @Test fun aSuspendedHeartbeatWakesAfterASequenceFailure() {
        val r = Relay()
        r.publish(null)                       // "nothing" accepted
        assertFalse(r.heartbeat, "suspended")
        r.publish(null)
        assertEquals(1, r.skipped, "nothing again: skipped, still suspended")

        r.diskFails = true
        r.publish(state())                    // a track starts while storage is failing
        assertTrue(r.heartbeat, "the failure re-arms the suspended heartbeat")
        assertEquals(null, r.attempts.lastAcceptedWasNull, "relay state forgotten")
        val delays = mutableListOf(r.retryIn)
        repeat(3) { r.publish(state()); delays += r.retryIn }
        assertEquals(listOf<Long?>(2_000, 5_000, 15_000, null), delays, "fast backoff, then the heartbeat alone")
        assertTrue(r.heartbeat)

        // Even if the track has stopped by the time storage recovers, "nothing"
        // is not skipped: the relay's state is unknown after the failure.
        r.publish(null)
        assertTrue(r.heartbeat, "still failing: heartbeat kept")
        r.diskFails = false
        r.publish(null)
        assertEquals(null, r.stored.last().second, "recovered and published")
        assertFalse(r.heartbeat, "suspended again only after an ACCEPTED nothing")
        assertEquals(0, r.attempts.consecutiveFailures)
        assertEquals(null, r.retryIn)
    }

    @Test fun recoveryPublishesTheStateWithAFreshSequence() {
        val r = Relay()
        r.publish(null)
        r.diskFails = true
        r.publish(state())
        r.diskFails = false
        r.publish(state())                    // the retry or heartbeat
        assertEquals(2, r.stored.size)
        assertTrue(r.stored[1].first > r.stored[0].first, "sequence strictly increases")
        assertTrue(r.heartbeat, "a shown state keeps the row fresh")
    }

    @Test fun networkFailuresBehaveAsBefore() {
        val r = Relay()
        r.publish(null)
        r.networkUp = false
        r.publish(state())
        assertTrue(r.heartbeat)
        assertEquals(2_000, r.retryIn)
        r.networkUp = true
        r.publish(state())
        assertTrue(r.heartbeat)
        assertEquals(null, r.retryIn)
    }

    @Test fun theBackoffRestartsAfterRecovery() {
        val a = RelayAttemptState(longArrayOf(2_000, 5_000))
        assertEquals(2_000, a.failed().retryInMs)
        a.accepted(state())
        assertEquals(2_000, a.failed().retryInMs)
        assertEquals(5_000, a.failed().retryInMs)
        assertEquals(null, a.failed().retryInMs)
        assertEquals(2_000, a.failed().retryInMs, "after a heartbeat-paced round, fast retries again")
    }

    @Test fun thePublisherRoutesASequenceFailureThroughTheFailurePath() {
        val src = File("src/main/java/com/listeningmirror/companion/transport/RelayPublisher.kt").readText()
        val catchBody = src.substringAfter("identity.nextSequence()").substringAfter("catch (e: Exception) {").substringBefore("return")
        assertTrue("apply(attempts.failed())" in catchBody, "sequence failure must re-arm the heartbeat and retry")
        assertTrue("apply(attempts.accepted(stateToSend))" in src)
        assertFalse("lastAcceptedWasNull =" in src, "relay state is kept in RelayAttemptState only")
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
