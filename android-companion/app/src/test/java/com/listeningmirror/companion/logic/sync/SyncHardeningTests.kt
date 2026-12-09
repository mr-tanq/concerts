package com.listeningmirror.companion.logic.sync

import com.listeningmirror.companion.logic.recorder.InMemoryRecorderStore
import java.io.File
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/*
 * LDE.4b hardening: gates re-checked before every batch (pause, unpair,
 * re-pair and delete during a run), expediting at 200 waiting plays without
 * scheduler churn, and the JobService lifecycle (overlapping executions,
 * cancellation, stale callbacks). Synthetic plays only.
 */

private val KEY = DeviceCredential("00000000-0000-4000-8000-0000000000aa", "cd".repeat(32))
private val OTHER_KEY = DeviceCredential("00000000-0000-4000-8000-0000000000bb", "ef".repeat(32))

private fun box(n: Int) = InMemoryRecorderStore().also { s -> s.commit((0 until n).map { syntheticPlay(it) }, emptyList(), 0) }

/** A minimal idempotent Vault; [onRequest] runs while the request is "in flight". */
private class Vault(val onRequest: (Int) -> Unit = {}) : IngestApi {
    val stored = LinkedHashSet<String>()
    var requests = 0
    override fun upload(credential: DeviceCredential, requestJson: String): UploadResult {
        requests++
        onRequest(requests)
        val plays = (MiniJson.parse(requestJson) as Map<*, *>)["p_plays"] as List<*>
        return UploadResult.Acked(plays.mapIndexed { i, p ->
            val id = (p as Map<*, *>)["id"] as String
            Ack(i, id, if (stored.add(id)) AckStatus.ACCEPTED else AckStatus.DUPLICATE, null)
        })
    }
}

/** The owner's state as the Android gate reads it, changed from "another thread" mid-run. */
private class OwnerState {
    var settings = SyncSettings(true, SyncDisclosure.VERSION)
    var stored: DeviceCredential? = KEY
    var marker = false
    fun gate(run: DeviceCredential) = RunGate {
        SyncGate.block(true, settings, stored != null, false, marker)
            ?: if (stored != run) SyncBlock.NOT_PAIRED else null
    }
}

class SyncRevalidationTests {
    @Test fun pausingUploadsDuringARunSendsNoFurtherBatch() {
        val outbox = box(350); val owner = OwnerState()
        val vault = Vault { n -> if (n == 1) owner.settings = owner.settings.copy(enabled = false) }
        val r = SyncRunner(outbox, vault).run(KEY, owner.gate(KEY))
        assertEquals(RunOutcome.BLOCKED, r.outcome)
        assertEquals("blocked_not_consented", r.failure)
        assertEquals(1, vault.requests, "only the request already in flight")
        assertEquals(100, r.accepted, "the answer to it is still applied: the Vault has those plays")
        assertEquals(250L, outbox.pendingCount())
    }

    @Test fun unpairingDuringARunSendsNoFurtherBatch() {
        val outbox = box(250); val owner = OwnerState()
        val vault = Vault { n -> if (n == 1) owner.stored = null }
        val r = SyncRunner(outbox, vault).run(KEY, owner.gate(KEY))
        assertEquals(RunOutcome.BLOCKED, r.outcome)
        assertEquals("blocked_not_paired", r.failure)
        assertEquals(1, vault.requests)
    }

    @Test fun pairingAgainWithAnotherKeyDuringARunStopsTheOldRun() {
        val outbox = box(250); val owner = OwnerState()
        val vault = Vault { n -> if (n == 1) owner.stored = OTHER_KEY }
        val r = SyncRunner(outbox, vault).run(KEY, owner.gate(KEY))
        assertEquals(RunOutcome.BLOCKED, r.outcome)
        assertEquals(1, vault.requests, "the old key sends nothing more")
    }

    @Test fun aDeleteDuringARunSendsNothingRecordedBeforeIt() {
        val outbox = box(250)
        val vault = Vault { n -> if (n == 1) outbox.deleteAll() }
        val r = SyncRunner(outbox, vault).run(KEY)
        assertEquals(RunOutcome.BLOCKED, r.outcome)
        assertEquals("blocked_delete_pending", r.failure)
        assertEquals(1, vault.requests)
        assertEquals(0L, outbox.pendingCount())
        // The next run starts from the new generation and uploads only later plays.
        outbox.commit(listOf(syntheticPlay(900)), emptyList(), 0)
        assertEquals(RunOutcome.DONE, SyncRunner(outbox, vault).run(KEY).outcome)
        assertEquals(101, vault.stored.size)
    }

    @Test fun aDeleteMarkerSetDuringARunStopsIt() {
        val outbox = box(250); val owner = OwnerState()
        val vault = Vault { n -> if (n == 1) owner.marker = true }
        assertEquals(RunOutcome.BLOCKED, SyncRunner(outbox, vault).run(KEY, owner.gate(KEY)).outcome)
        assertEquals(1, vault.requests)
    }

    @Test fun theGateIsCheckedRightBeforeEveryRequestNotOnlyAtTheStart() {
        val outbox = box(500); val owner = OwnerState()
        var checks = 0
        val counting = RunGate { checks++; owner.gate(KEY).check() }
        val vault = Vault()
        SyncRunner(outbox, vault).run(KEY, counting)
        assertTrue(checks >= 2 * vault.requests, "checked before reading each page and again before sending ($checks for ${vault.requests})")
    }

    @Test fun aClosedGateAtTheStartSendsNothing() {
        for (change in listOf<(OwnerState) -> Unit>({ it.settings = SyncSettings() }, { it.stored = null }, { it.marker = true },
            { it.settings = it.settings.copy(disclosureAccepted = 0) })) {
            val owner = OwnerState().also(change)
            val vault = Vault()
            assertEquals(RunOutcome.BLOCKED, SyncRunner(box(10), vault).run(KEY, owner.gate(KEY)).outcome)
            assertEquals(0, vault.requests)
        }
    }

    @Test fun aRunStoppedAfterSomeBatchesStillRecordsItsSuccess() {
        val st = SyncStatus(lastSuccessWallMs = 1L).after(RunReport(RunOutcome.BLOCKED, requests = 1, accepted = 100, failure = "blocked_not_consented"), 99L)
        assertEquals(99L, st.lastSuccessWallMs)
        assertEquals("blocked_not_consented", st.lastResult)
        assertEquals(0, st.consecutiveFailures, "a pause is not a failure")
        val none = SyncStatus(lastSuccessWallMs = 1L).after(RunReport(RunOutcome.BLOCKED, failure = "blocked_not_paired"), 99L)
        assertEquals(1L, none.lastSuccessWallMs)
    }
}

class SyncExpediteTests {
    /** A JobScheduler double: the one pending job's latency, and how often it was replaced. */
    private class Scheduler { var latency: Long? = null; var schedules = 0 }

    /** Mirrors HistorySync.nudge(): decide, and on SCHEDULE/EXPEDITE re-plan from the real count. */
    private fun nudge(s: Scheduler, pending: Long, running: Boolean = false, backoff: Boolean = false, counted: AtomicInteger = AtomicInteger()) {
        val a = SyncPlanner.onNewPlays(running, s.latency, backoff) { counted.incrementAndGet(); pending }
        if (a != SyncPlanner.NudgeAction.NONE) {
            val plan = SyncPlanner.plan(null, pending, SyncSettings(true, SyncDisclosure.VERSION), lastSuccessWallMs = 0L, nowWallMs = 1L)!!
            s.latency = plan.minLatencyMs; s.schedules++
        }
    }

    @Test fun crossing200ExpeditesTheWaitingJobOnce() {
        val s = Scheduler().apply { latency = SyncPlanner.INTERVAL_MS }
        for (p in 150L..400L) nudge(s, p)
        assertEquals(1, s.schedules, "one re-plan at the crossing, none after")
        assertEquals(0L, s.latency)
    }

    @Test fun belowTheThresholdTheSixHourJobIsLeftAlone() {
        val s = Scheduler().apply { latency = SyncPlanner.INTERVAL_MS - 1 }
        for (p in 1L..199L) nudge(s, p)
        assertEquals(0, s.schedules)
    }

    @Test fun noChurnWhileRunningInBackoffOrAlreadyDueSoon() {
        for ((latency, running, backoff) in listOf(
            Triple(SyncPlanner.INTERVAL_MS, true, false),
            Triple(SyncPlanner.INTERVAL_MS, false, true),
            Triple(SyncPlanner.CONTINUE_MS, false, false),
            Triple(0L, false, false),
        )) {
            val s = Scheduler().apply { this.latency = latency }
            val counted = AtomicInteger()
            for (p in 200L..300L) nudge(s, p, running, backoff, counted)
            assertEquals(0, s.schedules, "latency=$latency running=$running backoff=$backoff")
            assertEquals(0, counted.get(), "the outbox is not even counted")
        }
    }

    @Test fun noJobMeansScheduleWithoutCounting() {
        val counted = AtomicInteger()
        assertEquals(SyncPlanner.NudgeAction.SCHEDULE, SyncPlanner.onNewPlays(false, null, false) { counted.incrementAndGet(); 1 })
        assertEquals(0, counted.get())
    }

    @Test fun nudgeKeepsTheCountCheapAndNeverResetsBackoff() {
        val s = File("src/main/java/com/listeningmirror/companion/android/HistorySync.kt").readText()
        val nudge = s.substringAfter("fun nudge(").substringBefore("\n    }")
        assertTrue("SyncPlanner.onNewPlays(" in nudge)
        assertTrue("pendingEstimate" in nudge, "counts the table only near the threshold")
        assertTrue("consecutiveFailures > 0" in nudge)
        assertFalse("js.schedule(" in nudge, "always through reschedule(), which applies every gate")
        val reschedule = s.substringAfter("fun reschedule(").substringBefore("\n    }")
        assertTrue(reschedule.indexOf("js.cancel(JOB_ID)") < reschedule.indexOf("if (jobs.isRunning) return"),
            "a pause or unpair cancels even a running job; a mere re-plan never replaces it")
    }
}

class SyncJobLifecycleTests {
    /** Runs launched workers only when asked, so callback orders can be forced. */
    private class Manual { val queue = ArrayList<Runnable>(); fun runAll() { val q = queue.toList(); queue.clear(); q.forEach { it.run() } } }

    private class Calls { val finished = ArrayList<Boolean>(); val replans = ArrayList<RunOutcome>() }

    private fun start(l: SyncJobLifecycle, p: Any, c: Calls, work: (() -> Boolean) -> RunOutcome) =
        l.onStart(p, work, { c.finished += it }, { c.replans += it })

    @Test fun aNormalRunFinishesOnceAndReplans() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        assertTrue(start(l, Any(), c) { RunOutcome.DONE })
        assertTrue(l.isRunning)
        m.runAll()
        assertEquals(listOf(false), c.finished)
        assertEquals(listOf(RunOutcome.DONE), c.replans)
        assertFalse(l.isRunning)
    }

    @Test fun aTransientFailureLeavesTheRetryToTheSystem() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        start(l, Any(), c) { RunOutcome.RETRY }; m.runAll()
        assertEquals(listOf(true), c.finished)
        assertTrue(c.replans.isEmpty(), "no re-plan: that would reset the system's backoff")
    }

    @Test fun anExceptionInTheWorkIsATransientFailure() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        start(l, Any(), c) { throw IllegalStateException("boom") }; m.runAll()
        assertEquals(listOf(true), c.finished)
        assertFalse(l.isRunning)
    }

    @Test fun aStopMidRunEndsTheWorkAndNeverCallsJobFinishedOrReplans() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        val p = Any()
        var sawStop = false
        start(l, p, c) { shouldStop ->
            assertTrue(l.onStop(p), "running: ask the system to retry later")
            assertFalse(l.isRunning, "a stopped execution no longer counts as running")
            sawStop = shouldStop()
            RunOutcome.STOPPED
        }
        m.runAll()
        assertTrue(sawStop)
        assertTrue(c.finished.isEmpty(), "no stale jobFinished")
        assertTrue(c.replans.isEmpty(), "no stale re-plan")
    }

    @Test fun aStopBeforeTheWorkerStartsMeansNoWorkAtAll() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        val p = Any(); var worked = false
        start(l, p, c) { worked = true; RunOutcome.DONE }
        assertTrue(l.onStop(p))
        m.runAll()
        assertFalse(worked)
        assertTrue(c.finished.isEmpty())
    }

    @Test fun staleOrDuplicateStopsAnswerFalse() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }; val c = Calls()
        val p = Any()
        assertFalse(l.onStop(Any()), "unknown execution")
        start(l, p, c) { RunOutcome.DONE }; m.runAll()
        assertFalse(l.onStop(p), "already finished: nothing to retry")
        val q = Any()
        start(l, q, c) { RunOutcome.DONE }
        assertTrue(l.onStop(q))
        assertFalse(l.onStop(q), "a second stop changes nothing")
        m.runAll()
        assertEquals(1, c.finished.size)
    }

    @Test fun aStopForTheOldExecutionNeverTouchesTheNewOne() {
        val m = Manual(); val l = SyncJobLifecycle { m.queue += it }
        val old = Any(); val new = Any(); val cOld = Calls(); val cNew = Calls()
        start(l, old, cOld) { RunOutcome.DONE }
        assertTrue(l.onStop(old))
        var newStopped = true
        start(l, new, cNew) { s -> newStopped = s(); RunOutcome.MORE }
        assertFalse(l.onStop(old), "repeated stale stop")
        m.runAll()
        assertFalse(newStopped)
        assertTrue(cOld.finished.isEmpty())
        assertEquals(listOf(false), cNew.finished)
        assertEquals(listOf(RunOutcome.MORE), cNew.replans)
    }

    @Test fun overlappingExecutionsNeverRunTwoUploadsAtOnce() {
        val l = SyncJobLifecycle { Thread(it).start() }
        val inside = AtomicInteger(); val maxInside = AtomicInteger()
        val oldEntered = CountDownLatch(1); val release = CountDownLatch(1); val done = CountDownLatch(2)
        val finished = Collections.synchronizedList(ArrayList<String>())
        fun work(name: String, wait: Boolean): (() -> Boolean) -> RunOutcome = { _ ->
            maxInside.accumulateAndGet(inside.incrementAndGet(), ::maxOf)
            if (wait) { oldEntered.countDown(); release.await(5, TimeUnit.SECONDS) }
            inside.decrementAndGet()
            RunOutcome.DONE
        }
        val old = Any(); val new = Any()
        l.onStart(old, work("old", true), { finished += "old"; done.countDown() }, {})
        assertTrue(oldEntered.await(5, TimeUnit.SECONDS))
        assertTrue(l.onStop(old))   // e.g. battery low; the worker is mid-request
        l.onStart(new, work("new", false), { finished += "new"; done.countDown() }, {})
        Thread.sleep(100)
        assertEquals(1, inside.get(), "the new execution waits for the old run to end")
        release.countDown()
        val deadline = System.currentTimeMillis() + 5_000
        while (l.isRunning && System.currentTimeMillis() < deadline) Thread.sleep(10)
        assertEquals(1, maxInside.get())
        assertEquals(listOf("new"), finished.toList(), "only the live execution calls jobFinished")
    }

    @Test fun aThreadThatCannotStartHandsTheJobBack() {
        val c = Calls()
        val l = SyncJobLifecycle { throw IllegalStateException("no threads") }
        assertTrue(l.onStart(Any(), { RunOutcome.DONE }, { c.finished += it }, { c.replans += it }))
        assertEquals(listOf(true), c.finished)
        assertFalse(l.isRunning)
    }

    @Test fun theServiceDelegatesItsWholeLifecycle() {
        val s = File("src/main/java/com/listeningmirror/companion/android/HistorySyncJobService.kt").readText()
        assertTrue("HistorySync.jobs.onStart(" in s)
        assertTrue("HistorySync.jobs.onStop(params)" in s)
        assertFalse("Thread(" in s, "no worker threads outside the lifecycle")
        assertFalse("@Volatile" in s, "no per-instance stop flag shared between executions")
        val h = File("src/main/java/com/listeningmirror/companion/android/HistorySync.kt").readText()
        assertTrue("SyncRunner(store, HistoryIngestClient()).run(credential, runGate(ctx, credential), shouldStop)" in h)
        assertTrue("HistoryCredentialStore(ctx).load() != credential" in h, "the gate pins the key the run started with")
    }

    @Test fun activationStaysDisabledOutsideTheCandidate() {
        assertEquals(com.listeningmirror.companion.BuildConfig.BUILD_TYPE == "historySync", HistorySyncActivation.ACTIVATION_ALLOWED)
        // Whatever the build, a disabled gate never schedules anything.
        assertNull(SyncPlanner.plan(SyncBlock.ACTIVATION_DISABLED, 10_000, SyncSettings(true, SyncDisclosure.VERSION), null, 0))
    }
}
