package com.listeningmirror.companion.logic.sync

import com.listeningmirror.companion.BuildConfig

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.logic.recorder.CompletedPlay
import com.listeningmirror.companion.logic.recorder.Confidence
import com.listeningmirror.companion.logic.recorder.EndReason
import com.listeningmirror.companion.logic.recorder.InMemoryRecorderStore
import com.listeningmirror.companion.logic.recorder.Qualification
import com.listeningmirror.companion.logic.recorder.StoredPlay
import java.io.File
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * LDE.4b synchronisation: offline recovery, duplicate prevention,
 * acknowledgement safety, privacy of the wire format, scheduling and
 * battery rules. Synthetic plays only.
 */

private const val T0 = 1_800_000_000_000L

internal fun syntheticPlay(i: Int, id: String = UUID.randomUUID().toString(), artist: String? = "Synthetic Artist ${i % 3}",
                           track: String? = "Synthetic Track $i", source: String = SourceMapper.SOURCE_SPOTIFY) = CompletedPlay(
    clientPlayId = id, source = source, packageName = SourceMapper.PACKAGE_SPOTIFY,
    artist = artist, track = track, album = null, mediaId = "spotify:track:syn$i",
    trackDurationMs = 200_000, playedMs = 190_000, startWallMs = T0 + i * 240_000L, endWallMs = T0 + i * 240_000L + 195_000,
    utcOffsetMin = 60, bootCount = 7, startElapsedMs = 123_456L + i, endElapsedMs = 999_999L + i,
    startPositionMs = 0, maxPositionMs = 190_000, pauseCount = 1, seekCount = 0, endReason = EndReason.TRACK_CHANGE,
    flags = 0, qualification = Qualification.QUALIFIED, confidence = Confidence.HIGH, countable = true,
)

/** The outbox, filled through the recorder store's normal commit path. */
private fun outbox(n: Int, from: Int = 0): InMemoryRecorderStore =
    InMemoryRecorderStore().also { s -> s.commit((from until from + n).map { syntheticPlay(it) }, emptyList(), 0) }

/**
 * A Vault double with the server's semantics (lde_device_upload): idempotent
 * on the play id, per-item acks by position, request-level failures store
 * nothing. Faults are switchable.
 */
private class FakeVault : IngestApi {
    val stored = LinkedHashSet<String>()
    var requests = 0
    var maxPlaysSeen = 0
    var maxBytesSeen = 0
    var down = false                       // network unreachable: nothing reaches the server
    var loseResponse = false               // stored, but the answer never arrives (offline mid-request)
    var failWith: FailureKind? = null
    var rejectIf: (Map<*, *>) -> String? = { null }
    var tamper: (List<Ack>) -> List<Ack> = { it }
    val credentialsSeen = mutableSetOf<String>()

    override fun upload(credential: DeviceCredential, requestJson: String): UploadResult {
        requests++
        if (down) return UploadResult.Failed(FailureKind.TRANSIENT, "network_IOException")
        failWith?.let { return UploadResult.Failed(it, "lde_" + it.name.lowercase()) }
        maxBytesSeen = maxOf(maxBytesSeen, requestJson.toByteArray().size)
        val req = MiniJson.parse(requestJson) as Map<*, *>
        credentialsSeen += req["p_token"] as String
        val plays = req["p_plays"] as List<*>
        maxPlaysSeen = maxOf(maxPlaysSeen, plays.size)
        val acks = plays.mapIndexed { i, p ->
            val m = p as Map<*, *>
            val id = m["id"] as String
            val reject = rejectIf(m)
            when {
                reject != null -> Ack(i, id, AckStatus.REJECTED, reject)
                stored.add(id) -> Ack(i, id, AckStatus.ACCEPTED, null)
                else -> Ack(i, id, AckStatus.DUPLICATE, null)
            }
        }
        if (loseResponse) return UploadResult.Failed(FailureKind.TRANSIENT, "network_SocketTimeoutException")
        return UploadResult.Acked(tamper(acks))
    }
}

private val CRED = DeviceCredential("00000000-0000-4000-8000-000000000001", "ab".repeat(32))

class SyncRunnerTests {
    @Test fun anEmptyOutboxSendsNothing() {
        val vault = FakeVault()
        val r = SyncRunner(InMemoryRecorderStore(), vault).run(CRED)
        assertEquals(RunOutcome.DONE, r.outcome)
        assertEquals(0, vault.requests, "no network request when nothing is waiting")
    }

    @Test fun drainsInBatchesOfAtMost100AndRemovesOnlyAcknowledgedPlays() {
        val box = outbox(250)
        val vault = FakeVault()
        val r = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.DONE, r.outcome)
        assertEquals(3, vault.requests)
        assertEquals(100, vault.maxPlaysSeen)
        assertEquals(250, r.accepted)
        assertEquals(0, box.pendingCount())
        assertEquals(250, vault.stored.size)
    }

    @Test fun aLostResponseRemovesNothingAndTheRetryIsAcknowledgedAsDuplicate() {
        val box = outbox(40)
        val vault = FakeVault().apply { loseResponse = true }
        val r1 = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.RETRY, r1.outcome)
        assertEquals(40, box.pendingCount(), "no acknowledgement, nothing removed")
        assertEquals(40, vault.stored.size, "the server did store them")

        vault.loseResponse = false
        val r2 = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.DONE, r2.outcome)
        assertEquals(40, r2.duplicate)
        assertEquals(0, box.pendingCount())
        assertEquals(40, vault.stored.size, "no duplicates in the Vault")
    }

    @Test fun offlineForAWhileThenRecovers() {
        val box = outbox(150)
        val vault = FakeVault().apply { down = true }
        repeat(5) { assertEquals(RunOutcome.RETRY, SyncRunner(box, vault).run(CRED).outcome) }
        assertEquals(5, vault.requests, "one request per run while offline: the system's backoff spaces runs, not a loop")
        assertEquals(150, box.pendingCount())
        vault.down = false
        assertEquals(RunOutcome.DONE, SyncRunner(box, vault).run(CRED).outcome)
        assertEquals(0, box.pendingCount())
        assertEquals(150, vault.stored.size)
    }

    @Test fun aFailureMidRunKeepsWhatWasNotAcknowledged() {
        val box = outbox(300)
        val vault = FakeVault()
        val flaky = IngestApi { c, j -> if (vault.requests == 2) { vault.requests++; UploadResult.Failed(FailureKind.TRANSIENT, "http_503") } else vault.upload(c, j) }
        val r = SyncRunner(box, flaky).run(CRED)
        assertEquals(RunOutcome.RETRY, r.outcome)
        assertEquals(200, r.accepted)
        assertEquals(100, box.pendingCount())
        assertEquals(RunOutcome.DONE, SyncRunner(box, vault).run(CRED).outcome)
        assertEquals(300, vault.stored.size)
    }

    @Test fun rejectedPlaysAreSetAsideNotDeletedAndNeverResent() {
        val box = outbox(10)
        val vault = FakeVault().apply { rejectIf = { m -> if ((m["track"] as String).endsWith("3")) "out_of_range" else null } }
        val r = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.DONE, r.outcome)
        assertEquals(1, r.rejected)
        assertEquals(0, box.pendingCount())
        assertEquals(1, box.setAsideCount())
        assertEquals(1, box.stats().plays, "the rejected play is still on the phone (export)")
        val before = vault.requests
        SyncRunner(box, vault).run(CRED)
        assertEquals(before, vault.requests, "nothing left to send")
    }

    @Test fun sourcesNotReviewedForCloudStorageNeverLeaveThePhone() {
        val box = InMemoryRecorderStore().also { s ->
            s.commit(listOf(syntheticPlay(1), syntheticPlay(2, source = SourceMapper.SOURCE_UNKNOWN), syntheticPlay(3)), emptyList(), 0)
        }
        val vault = FakeVault()
        val sent = mutableListOf<String>()
        val r = SyncRunner(box, IngestApi { c, j -> sent += j; vault.upload(c, j) }).run(CRED)
        assertEquals(RunOutcome.DONE, r.outcome)
        assertEquals(2, vault.stored.size)
        assertFalse(sent.any { SourceMapper.SOURCE_UNKNOWN in it })
        assertEquals(1, box.setAsideCount())
        assertEquals(1L, box.stats().plays, "kept on the phone")
        // A page holding only such plays costs no request at all.
        val only = InMemoryRecorderStore().also { it.commit(listOf(syntheticPlay(9, source = SourceMapper.SOURCE_UNKNOWN)), emptyList(), 0) }
        val v2 = FakeVault()
        assertEquals(RunOutcome.DONE, SyncRunner(only, v2).run(CRED).outcome)
        assertEquals(0, v2.requests)
    }

    @Test fun acknowledgementsThatDoNotMatchTheBatchRemoveNothing() {
        val cases = listOf<(List<Ack>) -> List<Ack>>(
            { it.dropLast(1) },                                                          // one missing
            { it.map { a -> if (a.index == 3) a.copy(id = UUID.randomUUID().toString()) else a } }, // wrong id
            { it.map { a -> if (a.index == 0) a.copy(index = 1) else a } },              // duplicate index
            { it.map { a -> a.copy(id = null) } },                                       // accepted without id
            { it + it.first().copy(index = 999) },                                       // extra
        )
        for ((n, t) in cases.withIndex()) {
            val box = outbox(20)
            val vault = FakeVault().apply { tamper = t }
            val r = SyncRunner(box, vault).run(CRED)
            assertEquals(RunOutcome.RETRY, r.outcome, "case $n")
            assertEquals("ack_mismatch", r.failure)
            assertEquals(20, box.pendingCount(), "case $n: nothing removed")
            assertEquals(0, box.setAsideCount())
        }
    }

    @Test fun unauthorizedAndPausedStopWithoutTouchingTheOutbox() {
        for ((kind, outcome) in listOf(FailureKind.UNAUTHORIZED to RunOutcome.UNAUTHORIZED, FailureKind.INGEST_DISABLED to RunOutcome.PAUSED_BY_OWNER)) {
            val box = outbox(5)
            val vault = FakeVault().apply { failWith = kind }
            val r = SyncRunner(box, vault).run(CRED)
            assertEquals(outcome, r.outcome)
            assertEquals(1, vault.requests)
            assertEquals(5, box.pendingCount())
        }
        val st = SyncStatus().after(RunReport(RunOutcome.UNAUTHORIZED, requests = 1, failure = "lde_device_unauthorized"), T0)
        assertTrue(st.credentialRejected)
        assertEquals(SyncBlock.CREDENTIAL_REJECTED, SyncGate.block(true, SyncSettings(true, SyncDisclosure.VERSION), true, st.credentialRejected, false))
    }

    @Test fun eachRunIsBoundedAndALargeBacklogDrainsOverRuns() {
        val box = outbox(1_500)
        val vault = FakeVault()
        val r1 = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.MORE, r1.outcome)
        assertEquals(10, vault.requests)
        assertEquals(500, box.pendingCount())
        assertEquals(RunOutcome.DONE, SyncRunner(box, vault).run(CRED).outcome)
        assertEquals(1_500, vault.stored.size)
    }

    @Test fun stopsBetweenBatchesWhenTheSystemWithdrawsTheJob() {
        val box = outbox(300)
        val vault = FakeVault()
        var calls = 0
        val r = SyncRunner(box, vault).run(CRED) { calls++ >= 1 }
        assertEquals(RunOutcome.STOPPED, r.outcome)
        assertEquals(1, vault.requests)
        assertEquals(200, box.pendingCount())
    }

    @Test fun requestsStayWithinTheByteBudget() {
        val big = "x".repeat(900)
        val box = InMemoryRecorderStore().also { s ->
            s.commit((0 until 150).map { syntheticPlay(it, artist = big, track = big + it) }, emptyList(), 0)
        }
        val vault = FakeVault()
        SyncRunner(box, vault).run(CRED)
        assertTrue(vault.maxBytesSeen <= SyncRunner.MAX_BATCH_BYTES + 200, "${vault.maxBytesSeen}")
        assertTrue(vault.maxPlaysSeen < 100)
        assertEquals(150, vault.stored.size)
    }

    @Test fun aLocalStorageFailureWhileAcknowledgingLosesNothingAndDuplicatesNothing() {
        val box = outbox(30)
        val vault = FakeVault()
        box.failNextSyncWrite = true
        val r = SyncRunner(box, vault).run(CRED)
        assertEquals(RunOutcome.RETRY, r.outcome)
        assertTrue(r.failure!!.startsWith("storage_"))
        assertEquals(30, box.pendingCount(), "acknowledged by the server, but kept until the local delete succeeds")
        assertEquals(RunOutcome.DONE, SyncRunner(box, vault).run(CRED).outcome)
        assertEquals(0, box.pendingCount())
        assertEquals(30, vault.stored.size)
    }

    @Test fun playsRecordedDuringAnUploadStayPendingForTheNextRun() {
        val box = outbox(100)
        val vault = FakeVault()
        val api = IngestApi { c, j -> vault.upload(c, j).also { box.commit(listOf(syntheticPlay(500)), emptyList(), 0) } }
        SyncRunner(box, api, maxBatches = 1).run(CRED)
        assertEquals(1, box.pendingCount())
        assertEquals(RunOutcome.DONE, SyncRunner(box, vault).run(CRED).outcome)
        assertEquals(101, vault.stored.size)
    }

    @Test fun aReCommittedPlayAfterUploadIsAnsweredAsDuplicate() {
        // The recorder may write a play again (a commit that reached disk but
        // reported failure, or recovery from a checkpoint). The Vault dedups.
        val p = syntheticPlay(1)
        val box = InMemoryRecorderStore().also { it.commit(listOf(p), emptyList(), 0) }
        val vault = FakeVault()
        SyncRunner(box, vault).run(CRED)
        box.commit(listOf(p), emptyList(), 0)
        val r = SyncRunner(box, vault).run(CRED)
        assertEquals(1, r.duplicate)
        assertEquals(1, vault.stored.size)
        assertEquals(0, box.pendingCount())
    }

    @Test fun statusRecordsLastSuccessAndFailures() {
        var st = SyncStatus()
        st = st.after(RunReport(RunOutcome.DONE), T0)
        assertNull(st.lastAttemptWallMs, "a run that sent nothing is not an attempt")
        st = st.after(RunReport(RunOutcome.RETRY, requests = 1, failure = "network_IOException"), T0 + 1)
        st = st.after(RunReport(RunOutcome.RETRY, requests = 1, failure = "http_503"), T0 + 2)
        assertEquals(2, st.consecutiveFailures)
        assertNull(st.lastSuccessWallMs)
        st = st.after(RunReport(RunOutcome.DONE, requests = 2, accepted = 150, duplicate = 3), T0 + 3)
        assertEquals(T0 + 3, st.lastSuccessWallMs)
        assertEquals(0, st.consecutiveFailures)
        assertEquals(150, st.uploadedTotal)
        assertEquals("ok", st.lastResult)
    }
}

class SyncCodecTests {
    @Test fun theWireFormatIsTheClosedListAndNothingElse() {
        val s = StoredPlay(42, syntheticPlay(1, id = "11111111-2222-4333-8444-555555555555"))
        val m = MiniJson.parse(SyncCodec.encodePlay(s)) as Map<*, *>
        assertEquals(SyncCodec.WIRE_FIELDS, m.keys.toList())
        assertEquals(42L, m["seq"])
        assertEquals("TRACK_CHANGE", m["end_reason"])
        val text = SyncCodec.encodePlay(s)
        for (leak in listOf("boot", "elapsed", "position", "pause", "seek", "qualification", "confidence", "countable", "package"))
            assertFalse(leak in text, "must not send $leak")
    }

    @Test fun theWireFormatMatchesTheServerAllowList() {
        val sql = File("../../supabase/migrations/20261208090000_lde4b_device_history_ingest.sql").readText()
        val allowed = Regex("""allowed constant text\[\] := array\[([^\]]*)\]""").find(sql)!!.groupValues[1]
        assertEquals(SyncCodec.WIRE_FIELDS, Regex("'([a-z_]+)'").findAll(allowed).map { it.groupValues[1] }.toList())
        val reasons = Regex("""reasons constant text\[\] := array\[([^\]]*)\]""").find(sql)!!.groupValues[1]
        assertEquals(EndReason.values().map { it.name }, Regex("'([A-Z_]+)'").findAll(reasons).map { it.groupValues[1] }.toList(),
            "EndReason order is stored as an index in the Vault: append only")
        val apps = Regex("""apps constant text\[\] := array\[([^\]]*)\]""").find(sql)!!.groupValues[1]
        assertEquals(listOf(SourceMapper.SOURCE_SPOTIFY, SourceMapper.SOURCE_YOUTUBE_MUSIC, SourceMapper.SOURCE_YOUTUBE),
            Regex("'([a-z_]+)'").findAll(apps).map { it.groupValues[1] }.toList())
        assertTrue("n < 1 or n > 100" in sql)
        assertEquals(100, SyncRunner.MAX_PLAYS_PER_BATCH)
        assertTrue("> 262144" in sql && SyncRunner.MAX_BATCH_BYTES < 262_144 - 1_000)
    }

    @Test fun textIsEscapedSafely() {
        val tricky = "Quote \" back\\slash\nnew line\u0001 é 漢  "
        val s = StoredPlay(1, syntheticPlay(1, artist = tricky, track = tricky))
        val m = MiniJson.parse(SyncCodec.encodeBatch(listOf(s))) as List<*>
        assertEquals(tricky, (m[0] as Map<*, *>)["artist"])
    }

    @Test fun theTokenAppearsOnlyInTheUploadBodyAndThePairRequestCarriesOnlyItsHash() {
        val token = DeviceToken.generate()
        val hash = DeviceToken.sha256Hex(token)
        val pair = SyncCodec.pairRequest("ABCDE12345FGHJK67890", hash)
        assertFalse(token in pair)
        assertTrue(hash in pair)
        assertFalse(token in DeviceCredential(CRED.deviceId, token).toString(), "toString redacts")
    }

    @Test fun tokenHashMatchesTheServerComputation() {
        // sha256 of 32 zero bytes, as Postgres computes sha256(decode(repeat('00', 32), 'hex')).
        assertEquals("66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925", DeviceToken.sha256Hex("00".repeat(32)))
        val a = DeviceToken.generate(); val b = DeviceToken.generate()
        assertTrue(Regex("^[0-9a-f]{64}$").matches(a))
        assertTrue(a != b)
    }

    @Test fun pairingCodesAreNormalisedLikeTheServer() {
        assertEquals("0123456789ABCDEFGHJK", DeviceToken.normalizeCode("o123-4567 89ab cdef-ghjk"))
        assertTrue(DeviceToken.looksLikeCode("abcde-fghjk-mnpqr-stvwx"))
        assertFalse(DeviceToken.looksLikeCode("ABCDE-FGHJK-MNPQR-STVWU"), "U is not in the alphabet")
        assertFalse(DeviceToken.looksLikeCode("short"))
    }

    @Test fun answersAreClassified() {
        val ok = SyncCodec.uploadResult(200, """{"acks":[{"i":0,"id":"x","s":"accepted"},{"i":1,"id":null,"s":"rejected","c":"invalid"}],"accepted":1}""")
        assertEquals(UploadResult.Acked(listOf(Ack(0, "x", AckStatus.ACCEPTED, null), Ack(1, null, AckStatus.REJECTED, "invalid"))), ok)
        fun err(code: Int, body: String?) = SyncCodec.uploadResult(code, body)
        assertEquals(UploadResult.Failed(FailureKind.UNAUTHORIZED, "lde_device_unauthorized"),
            err(401, """{"code":"42501","message":"lde_device_unauthorized","details":null,"hint":null}"""))
        assertEquals(FailureKind.INGEST_DISABLED, (err(400, """{"code":"55000","message":"lde_device_ingest_disabled"}""") as UploadResult.Failed).kind)
        assertEquals(FailureKind.TRANSIENT, (err(400, """{"code":"53400","message":"lde_capacity_stop"}""") as UploadResult.Failed).kind)
        assertEquals(UploadResult.Failed(FailureKind.TRANSIENT, "PGRST202"), err(404, """{"code":"PGRST202","message":"Could not find the function"}"""))
        assertEquals(UploadResult.Failed(FailureKind.TRANSIENT, "http_502"), err(502, "<html>bad gateway</html>"))
        assertEquals(UploadResult.Failed(FailureKind.TRANSIENT, "malformed_response"), err(200, "{\"acks\":[{\"i\":0,\"s\":\"maybe\"}]}"))
        assertEquals(UploadResult.Failed(FailureKind.TRANSIENT, "malformed_response"), err(200, "not json"))
        // A server message that is not a short code is never surfaced (it could echo data).
        assertEquals("XX000", SyncCodec.errorCode("""{"code":"XX000","message":"value 'Synthetic Track' broke"}"""))
    }

    @Test fun miniJsonIsStrict() {
        for (bad in listOf("", "{", "[1,]", "{\"a\":1,}", "tru", "\"unterminated", "{\"a\" 1}", "[1] 2", "\"\u0001\"", "[".repeat(40) + "]".repeat(40)))
            assertTrue(runCatching { MiniJson.parse(bad) }.isFailure, bad)
        assertEquals(mapOf("a" to listOf(1L, 2.5, true, null, "é")), MiniJson.parse("""{"a":[1,2.5,true,null,"é"]}"""))
    }

    @Test fun localStateRoundTripsAndFailsClosed() {
        val s = SyncSettings(true, 1, true)
        assertEquals(s, SyncCodec.decodeSettings(SyncCodec.encodeSettings(s)))
        assertEquals(SyncSettings(), SyncCodec.decodeSettings("garbage"))
        assertFalse(SyncCodec.decodeSettings(null).enabled)
        val st = SyncStatus(1, 2, "ok", 3, 4, 5, 6, true)
        assertEquals(st, SyncCodec.decodeStatus(SyncCodec.encodeStatus(st)))
        assertEquals(SyncStatus(), SyncCodec.decodeStatus("v9\tx"))
    }
}

class SyncPlannerTests {
    private val on = SyncSettings(true, SyncDisclosure.VERSION)

    @Test fun noJobWhenBlockedOrEmpty() {
        for (b in SyncBlock.values()) assertNull(SyncPlanner.plan(b, 500, on, null, T0))
        assertNull(SyncPlanner.plan(null, 0, on, null, T0), "empty outbox: no job, no wake-up, no request")
    }

    @Test fun sixHourIntervalExpediteAndContinue() {
        val p = SyncPlanner.plan(null, 10, on, T0, T0 + 60 * 60_000L)!!
        assertEquals(5 * 60 * 60_000L, p.minLatencyMs, "6 h after the last success")
        assertEquals(0L, SyncPlanner.plan(null, 10, on, T0, T0 + 7 * 60 * 60_000L)!!.minLatencyMs)
        assertEquals(0L, SyncPlanner.plan(null, 10, on, null, T0)!!.minLatencyMs, "never synced: first chance")
        assertEquals(0L, SyncPlanner.plan(null, 200, on, T0, T0 + 1)!!.minLatencyMs, "200 waiting: sooner")
        assertEquals(SyncPlanner.CONTINUE_MS, SyncPlanner.plan(null, 5_000, on, T0, T0, continuing = true)!!.minLatencyMs)
        assertEquals(SyncPlanner.INTERVAL_MS, SyncPlanner.plan(null, 10, on, T0, T0 - 1_000)!!.minLatencyMs, "clock moved back: at most one interval")
    }

    @Test fun batteryAndNetworkConstraintsAlwaysSet() {
        val p = SyncPlanner.plan(null, 10, on.copy(unmeteredOnly = true), null, T0)!!
        assertTrue(p.requiresBatteryNotLow)
        assertTrue(p.persisted)
        assertTrue(p.unmeteredOnly)
        assertEquals(30 * 60_000L, p.backoffInitialMs)
        assertFalse(SyncPlanner.plan(null, 10, on, null, T0)!!.unmeteredOnly)
    }
}

class ScheduleHealthTests {
    @Test fun failuresMapToFixedCodesAndRoundTrip() {
        assertEquals("missing_permission", ScheduleHealth.code(SecurityException("requires android.permission.ACCESS_NETWORK_STATE")))
        assertEquals("rejected_by_system", ScheduleHealth.code(null))
        assertEquals("invalid_job", ScheduleHealth.code(IllegalArgumentException("x")))
        assertEquals("scheduler_limit", ScheduleHealth.code(IllegalStateException("x")))
        assertEquals("error", ScheduleHealth.code(RuntimeException("artist name here")))
        val f = ScheduleFailure("missing_permission", 1_700_000_000_000)
        assertEquals(f, ScheduleHealth.decode(ScheduleHealth.encode(f)))
        assertNull(ScheduleHealth.decode(null))
        assertNull(ScheduleHealth.decode("v1\tNot A Code!\t1"))
        assertNull(ScheduleHealth.decode("garbage"))
        assertEquals("ok", ScheduleHealth.describe(null))
        assertTrue(ScheduleHealth.describe(f).startsWith("FAILED"))
    }
}

class SyncGateTests {
    @Test fun activationFollowsTheBuildType() {
        // Only the historySync candidate may activate; debug and release (the
        // published APK) never can. The same tests run against both variants.
        val candidate = BuildConfig.BUILD_TYPE == "historySync"
        assertEquals(candidate, HistorySyncActivation.ACTIVATION_ALLOWED, BuildConfig.BUILD_TYPE)
        assertEquals(candidate, BuildConfig.VERSION_NAME.endsWith("-history-sync"), BuildConfig.VERSION_NAME)
        assertEquals("com.listeningmirror.companion", BuildConfig.APPLICATION_ID, "the candidate updates the same app")
        assertEquals(7, HistorySyncActivation.GATES.size)
        assertEquals(HistorySyncActivation.GATES.take(5), HistorySyncActivation.BLOCKERS)
    }

    @Test fun everyConditionMustHold() {
        val on = SyncSettings(true, SyncDisclosure.VERSION)
        assertEquals(SyncBlock.ACTIVATION_DISABLED, SyncGate.block(false, on, true, false, false))
        assertEquals(SyncBlock.NOT_CONSENTED, SyncGate.block(true, SyncSettings(), true, false, false))
        assertEquals(SyncBlock.NOT_CONSENTED, SyncGate.block(true, on.copy(disclosureAccepted = 0), true, false, false), "an old notice is not consent")
        assertEquals(SyncBlock.NOT_PAIRED, SyncGate.block(true, on, false, false, false))
        assertEquals(SyncBlock.CREDENTIAL_REJECTED, SyncGate.block(true, on, true, true, false))
        assertEquals(SyncBlock.DELETE_PENDING, SyncGate.block(true, on, true, false, true))
        assertNull(SyncGate.block(true, on, true, false, false))
    }

    @Test fun theNoticeSaysWhatIsUploadedAndWhatIsNot() {
        val t = SyncDisclosure.TEXT
        for (must in listOf("private sessions", "6 hours", "battery", "confirms", "Unpairing", "does not delete what was already uploaded", "Only you"))
            assertTrue(must in t, must)
    }
}

/** Source-level guarantees for LDE.4b. */
class SyncStaticChecks {
    private val root = File("src/main/java/com/listeningmirror/companion")
    private fun src(p: String) = File(root, p).readText()

    @Test fun networkCodeLivesOnlyInTheIngestClient() {
        val pure = File(root, "logic/sync").listFiles()!!.map { it.name to it.readText() }
        val android = listOf("android/HistorySync.kt", "android/HistorySyncJobService.kt", "android/HistorySyncActivity.kt",
            "android/HistoryCredentialStore.kt").map { it to src(it) }
        for ((name, text) in pure + android) for (b in listOf("java.net", "HttpURLConnection", "URL(", "Socket", "okhttp"))
            assertFalse(b in text, "$name mentions $b")
        val client = src("transport/HistoryIngestClient.kt")
        assertTrue("require(baseUrl.startsWith(\"https://\"))" in client)
        assertFalse("Log." in client, "the client never logs bodies")
    }

    @Test fun historyCredentialsAreIsolatedFromTheRelay() {
        val store = src("android/HistoryCredentialStore.kt")
        assertTrue("\"lm_history_write_token\"" in store)
        assertTrue("noBackupFilesDir" in store)
        for (relay in listOf("transport/RelayPublisher.kt", "transport/RelayHttp.kt", "transport/DeviceSecretStore.kt", "transport/AmbientControlClient.kt"))
            for (h in listOf("History", "lde_device", "history"))
                assertFalse(h in src(relay), "$relay must not know about history sync ($h)")
        assertFalse("RelayHttp" in src("transport/HistoryIngestClient.kt"))
        assertFalse("DeviceSecretStore" in src("android/HistorySync.kt"))
    }

    @Test fun onlyTheCandidateBuildTypeEnablesActivation() {
        val g = File("build.gradle.kts").readText()
        assertEquals(2, Regex("buildConfigField\\(\"boolean\", \"HISTORY_SYNC_ACTIVATION\"").findAll(g).count())
        assertTrue("buildConfigField(\"boolean\", \"HISTORY_SYNC_ACTIVATION\", \"false\")" in g.substringBefore("buildTypes {"), "default is off")
        val candidate = g.substringAfter("create(\"historySync\")").substringBefore("\n        }")
        assertTrue("\"HISTORY_SYNC_ACTIVATION\", \"true\"" in candidate)
        assertFalse("applicationIdSuffix" in g, "the candidate must update the existing app")
        assertTrue("const val ACTIVATION_ALLOWED" !in src("logic/sync/SyncModel.kt"))
        assertTrue("BuildConfig.HISTORY_SYNC_ACTIVATION" in src("logic/sync/SyncModel.kt"))
    }

    @Test fun theManifestDeclaresWhatTheJobConstraintsRequire() {
        // Regression: "Upload now" threw a SecurityException on a real device
        // because setRequiredNetworkType() needs ACCESS_NETWORK_STATE.
        val manifest = File("src/main/AndroidManifest.xml").readText()
        val declared = Regex("<uses-permission\\s+android:name=\"([^\"]+)\"").findAll(manifest).map { it.groupValues[1] }.toSet()
        val job = src("android/HistorySync.kt").substringAfter("private fun jobInfo(").substringBefore(".build()")
        val required = mapOf(
            ".setRequiredNetworkType(" to "android.permission.ACCESS_NETWORK_STATE",
            ".setPersisted(" to "android.permission.RECEIVE_BOOT_COMPLETED",
        )
        for ((call, permission) in required) {
            assertTrue(call in job, "the upload job uses $call")
            assertTrue(permission in declared, "$call requires $permission in the manifest")
        }
        // Every JobInfo builder call in the app is covered by the table above or needs no permission.
        val calls = Regex("\\.set[A-Za-z]+\\(").findAll(job).map { it.value }.toSet()
        val noPermission = setOf(".setRequiresBatteryNotLow(", ".setMinimumLatency(", ".setBackoffCriteria(")
        assertEquals(emptySet(), calls - required.keys - noPermission, "a new JobInfo constraint: check its permission")
        // The job service is protected and bound only by the system scheduler.
        assertTrue(Regex("android:name=\"\\.android\\.HistorySyncJobService\"[^>]*android:permission=\"android\\.permission\\.BIND_JOB_SERVICE\"", RegexOption.DOT_MATCHES_ALL).containsMatchIn(manifest))
        assertTrue("android.permission.INTERNET" in declared)
    }

    @Test fun aRefusedScheduleIsRecordedNotThrown() {
        val h = src("android/HistorySync.kt")
        val body = h.substringAfter("fun reschedule(").substringBefore("\n    fun syncNow")
        assertTrue("catch (e: Exception)" in body && "ScheduleHealth.code(e)" in body, "schedule() failures are caught")
        assertTrue("JobScheduler.RESULT_SUCCESS" in body, "RESULT_FAILURE is not ignored")
        assertTrue("recordSchedule(ctx, ScheduleFailure(" in body)
        assertTrue("ScheduleHealth.describe(v.sched)" in src("android/HistorySyncActivity.kt"), "the screen shows it")
        assertTrue("ScheduleResult.FAILED ->" in src("android/HistorySyncActivity.kt"), "Upload now says it failed")
    }

    @Test fun theWorkflowNeverPublishesTheCandidate() {
        val wf = File("../../.github/workflows/build-android-companion.yml").readText()
        val publish = wf.substringAfter("Publish as the latest Companion download")
        assertTrue("app-debug.apk" in publish)
        assertFalse("historySync" in publish || "history-sync" in publish, "companion-latest is always the debug build")
        assertTrue("testHistorySyncUnitTest" in wf)
        assertTrue("assembleHistorySync" in wf)
    }

    @Test fun everyEntryPointChecksActivationFirst() {
        val s = src("android/HistorySync.kt")
        for (fn in listOf("fun block(", "fun nudge(", "fun pair(")) {
            val body = s.substringAfter(fn).substringBefore("\n    }")
            assertTrue("HistorySyncActivation.ACTIVATION_ALLOWED" in body.lines().take(3).joinToString("\n"), fn)
        }
        assertTrue("if (block(ctx) != null) return RunOutcome.BLOCKED" in s, "runOnce re-checks the gate")
    }

    @Test fun theJobUsesNativeConstraintsAndNoWakeLocks() {
        val s = src("android/HistorySync.kt")
        for (must in listOf("setRequiresBatteryNotLow", "setPersisted", "BACKOFF_POLICY_EXPONENTIAL", "setRequiredNetworkType", "js.cancel(JOB_ID)"))
            assertTrue(must in s, must)
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertNotNull(Regex("""android:name="\.android\.HistorySyncJobService"\s+android:exported="false"\s+android:permission="android\.permission\.BIND_JOB_SERVICE"""").find(manifest))
        assertNotNull(Regex("""android:name="\.android\.HistorySyncActivity"\s+android:exported="false"""").find(manifest))
        assertTrue("RECEIVE_BOOT_COMPLETED" in manifest)
    }

    @Test fun logsCarryNoTokensOrTrackData() {
        for (f in listOf("android/HistorySync.kt", "android/HistorySyncJobService.kt")) {
            Regex("""Log\.[a-z]\(TAG, "([^"]*)"""").findAll(src(f)).forEach { m ->
                val msg = m.groupValues[1].lowercase()
                for (bad in listOf("token", "credential", "artist", "track", "code")) assertFalse(bad in msg, "$f: $msg")
            }
        }
    }

    @Test fun theRecorderStillHasNoNetworkCodeAndOnlyNudges() {
        val rec = src("android/ListeningRecorder.kt")
        assertTrue("HistorySync.nudge(appContext, added)" in rec)
        assertFalse("runOnce" in rec || "HistoryIngestClient" in rec)
    }
}
