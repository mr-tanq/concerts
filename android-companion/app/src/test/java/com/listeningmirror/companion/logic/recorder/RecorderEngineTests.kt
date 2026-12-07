package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.SourceMapper
import com.listeningmirror.companion.model.RawPlaybackState.PLAYING
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/*
 * Engine-level durability tests: storage that fails like SQLite does (disk
 * full, locked, I/O error), commits that reach disk but still report failure,
 * process interruption, and the owner's off-switch and delete racing queued
 * observations. Synthetic data only.
 */

/** Stands in for android.database.sqlite.SQLiteFullException and friends (all RuntimeExceptions). */
private class StorageFailure(what: String) : RuntimeException(what)

/** A store that can fail on demand. Wraps the reference in-memory store. */
private class FaultyStore(val inner: InMemoryRecorderStore = InMemoryRecorderStore()) : RecorderStore by inner {
    /** Every operation fails while true. */
    var down = false
    /** The next N commits are applied, then report failure anyway (fsync error after write). */
    var applyThenFail = 0
    var failSaves = false
    var failDeletes = false
    var commitAttempts = 0

    override fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int) {
        commitAttempts++
        if (down) throw StorageFailure("commit")
        inner.commit(completed, open, droppedEmpty)
        if (applyThenFail > 0) { applyThenFail--; throw StorageFailure("commit after write") }
    }
    override fun saveSettings(settings: RecorderSettings) {
        if (down || failSaves) throw StorageFailure("save")
        inner.saveSettings(settings)
    }
    override fun loadSettings(): RecorderSettings { if (down) throw StorageFailure("load"); return inner.loadSettings() }
    override fun loadOpenPlays(): List<OpenPlay> { if (down) throw StorageFailure("load"); return inner.loadOpenPlays() }
    override fun deleteAll() { if (down || failDeletes) throw StorageFailure("delete"); inner.deleteAll() }
}

private const val S = 1_000L
private val ON = RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)

private fun track(name: String, pkg: String = SourceMapper.PACKAGE_SPOTIFY) = TrackIdentity(
    SourceMapper.sourceFor(pkg), pkg, "Test Artist", name, null,
    if (pkg == SourceMapper.PACKAGE_SPOTIFY) "spotify:track:$name" else null, 200 * S, true)

private fun playing(t: TrackIdentity, pos: Long) = Observation(t.packageName, t, PLAYING, pos)

private class Rig(settings: RecorderSettings = ON, maxPending: Int = RecorderEngine.MAX_PENDING) {
    val store = FaultyStore().also { it.inner.saveSettings(settings) }
    var elapsed = 9_000_000L
    private var n = 0
    private val maxPending = maxPending
    var engine = newEngine()
    val returned = mutableListOf<CompletedPlay>()

    init { engine.start(3, now()) }

    fun newEngine() = RecorderEngine(store, { "play-${++n}" }, { 0 }, maxPending = maxPending)
    fun now() = Clock(elapsed, 1_800_000_000_000L + elapsed)
    fun pass(ms: Long) { elapsed += ms }
    fun see(vararg o: Observation) { returned += engine.observe(o.toList(), now()).completed }
    fun tick() { returned += engine.tick(now()).completed }
    fun stored() = store.inner.page(0, Int.MAX_VALUE)
    fun storedTracks() = stored().map { it.play.track }

    /** Plays [t] from 0 for [ms], one observation every 10 s. */
    fun listen(t: TrackIdentity, ms: Long) {
        var pos = 0L
        see(playing(t, 0))
        while (pos < ms) { pass(10 * S); pos += 10 * S; see(playing(t, pos)) }
    }

    fun processRestart(gapMs: Long) {
        pass(gapMs)
        engine = newEngine()
        returned += engine.start(3, now()).completed
    }
}

class RecorderEngineTests {

    // ------------------------------------------------- failed commits, retries

    @Test fun aFailedCommitKeepsTheFinishedPlayAndTheNextStepStoresIt() {
        val r = Rig()
        r.listen(track("A"), 150 * S)
        r.store.down = true
        r.see(playing(track("B"), 0)) // A finishes; its commit fails
        assertEquals(listOf("A"), r.returned.map { it.track }, "the tracker did finish A")
        assertTrue(r.stored().isEmpty())
        val h = r.engine.health()
        assertEquals(1, h.pendingPlays)
        assertEquals(1, h.consecutiveFailures)
        assertEquals("StorageFailure", h.lastFailure)

        r.store.down = false
        r.pass(10 * S); r.tick() // the 30 s tick is enough to retry
        assertEquals(listOf("A"), r.storedTracks())
        assertEquals(1L, r.stored().single().deviceSeq)
        assertEquals(0, r.engine.health().pendingPlays)
        assertEquals(0, r.engine.health().consecutiveFailures)
        assertEquals(listOf(SourceMapper.PACKAGE_SPOTIFY), r.store.inner.loadOpenPlays().map { it.packageName },
            "the checkpoint caught up with the tracker (B is open)")
    }

    @Test fun manyStepsOfFailureLoseNothingAndStoreInOrderOnce() {
        val r = Rig()
        r.store.down = true
        r.listen(track("A"), 120 * S)
        r.listen(track("B"), 120 * S)
        r.listen(track("C"), 120 * S)
        r.see(playing(track("D"), 0))
        assertTrue(r.store.commitAttempts > 30, "every step retried")
        assertEquals(3, r.engine.health().pendingPlays)
        r.store.down = false
        r.pass(10 * S); r.see(playing(track("D"), 10 * S))
        assertEquals(listOf("A", "B", "C"), r.storedTracks())
        assertEquals(listOf(1L, 2L, 3L), r.stored().map { it.deviceSeq })
        assertEquals(120 * S, r.stored()[1].play.playedMs, "time is still observed time, not retry time")
    }

    @Test fun aCommitThatReachedDiskButReportedFailureIsNotDuplicatedOnRetry() {
        val r = Rig()
        r.listen(track("A"), 150 * S)
        r.store.applyThenFail = 1
        r.see(playing(track("B"), 0))
        assertEquals(1, r.engine.health().pendingPlays, "the engine cannot know it was written")
        r.pass(10 * S); r.tick()
        r.pass(10 * S); r.tick()
        assertEquals(listOf("A"), r.storedTracks())
        assertEquals(1L, r.store.inner.stats().lastSeq, "no sequence number spent on the retry")
    }

    @Test fun theRetryBufferIsBoundedAndCountsWhatItCouldNotKeep() {
        val r = Rig(maxPending = 2)
        r.store.down = true
        for (name in listOf("A", "B", "C", "D")) r.listen(track(name), 60 * S)
        r.see(playing(track("E"), 0))
        assertEquals(2, r.engine.health().pendingPlays)
        assertEquals(2L, r.engine.health().lostUnpersisted)
        r.store.down = false
        r.pass(1 * S); r.tick()
        assertEquals(listOf("A", "B"), r.storedTracks(), "the oldest are kept, like the outbox")
    }

    // ------------------------------------------------------ process interruption

    @Test fun processDeathWhilePlaysAreBufferedRecoversThemFromTheCheckpointOnce() {
        val r = Rig()
        r.listen(track("A"), 150 * S) // checkpoints succeed while A plays
        r.store.down = true
        r.see(playing(track("B"), 0)) // A finishes, buffered only
        r.store.down = false
        r.processRestart(gapMs = 3 * 60 * S) // the buffer dies with the process
        val a = r.stored().single().play
        assertEquals("A", a.track)
        assertEquals("play-1", a.clientPlayId, "same id as the play that finished in memory")
        assertEquals(EndReason.PROCESS_DEATH, a.endReason)
        assertEquals(Confidence.LOW, a.confidence, "degraded, not lost")
        assertEquals(150 * S, a.playedMs, "as of the last durable checkpoint")
    }

    @Test fun processDeathAfterAnAmbiguousCommitDoesNotStoreTheSamePlayTwice() {
        val r = Rig()
        r.listen(track("A"), 150 * S)
        r.store.applyThenFail = 1
        r.see(playing(track("B"), 0)) // A written, but reported as failed
        r.processRestart(gapMs = 3 * 60 * S)
        r.pass(1 * S); r.tick()
        assertEquals(1, r.stored().count { it.play.track == "A" })
        assertEquals(Confidence.HIGH, r.stored().single { it.play.track == "A" }.play.confidence)
    }

    @Test fun aRestoredPlayClosedWhileStorageFailsIsStoredWhenItRecovers() {
        val r = Rig()
        r.listen(track("A"), 100 * S)
        r.store.down = true
        r.processRestart(gapMs = 10 * S) // cannot even read the checkpoint
        assertFalse(r.engine.health().started)
        r.see(playing(track("A"), 110 * S)) // ignored: state unknown
        assertTrue(r.stored().isEmpty())
        r.store.down = false
        r.pass(5 * S)
        r.see(playing(track("A"), 115 * S)) // starts now, resumes A by position
        r.pass(85 * S); r.see(playing(track("B"), 0))
        val a = r.stored().single().play
        assertEquals("play-1", a.clientPlayId)
        assertTrue(PlayFlags.has(a.flags, PlayFlags.RESUMED_AFTER_PROCESS_DEATH))
    }

    @Test fun recordingStaysOffUntilSettingsCanBeRead() {
        val r = Rig()
        r.store.down = true
        r.processRestart(gapMs = 1 * S)
        assertFalse(r.engine.settings.enabled, "unknown settings mean off")
        r.listen(track("A"), 60 * S)
        r.store.down = false
        r.see(playing(track("B"), 0))
        r.pass(60 * S); r.see(playing(track("C"), 0))
        assertEquals(listOf("B"), r.storedTracks(), "nothing before storage was readable")
    }

    // ------------------------------------------------- off-switch and delete

    @Test fun turningRecordingOffWorksEvenWhenTheSettingCannotBeSaved() {
        val r = Rig()
        r.listen(track("A"), 120 * S)
        r.see(playing(track("B"), 0)) // A stored
        r.pass(60 * S); r.see(playing(track("B"), 60 * S))
        r.store.down = true
        assertFalse(r.engine.updateSettings(ON.copy(enabled = false)), "not saved...")
        assertFalse(r.engine.settings.enabled, "...but applied")
        assertTrue(r.engine.health().settingsUnsaved)
        assertFalse(r.engine.hasOpenPlays(), "B in progress discarded")
        r.listen(track("C"), 120 * S)
        r.see(playing(track("D"), 0))
        assertFalse(r.engine.hasOpenPlays())
        r.store.down = false
        r.pass(30 * S); r.tick() // retry saves the setting and the empty checkpoint
        assertFalse(r.store.inner.loadSettings().enabled)
        assertTrue(r.store.inner.loadOpenPlays().isEmpty())
        assertEquals(listOf("A"), r.storedTracks())
        assertFalse(r.engine.health().settingsUnsaved)
    }

    @Test fun playsFinishedBeforeTurningOffAreStillStoredAfterAFailure() {
        val r = Rig()
        r.listen(track("A"), 120 * S)
        r.store.down = true
        r.see(playing(track("B"), 0)) // A buffered
        r.engine.updateSettings(ON.copy(enabled = false))
        r.store.down = false
        r.pass(30 * S); r.tick()
        assertEquals(listOf("A"), r.storedTracks(), "A was recorded while recording was on")
    }

    @Test fun turningRecordingOnIsNotAppliedUnlessSaved() {
        val r = Rig(RecorderSettings())
        r.store.failSaves = true
        assertFalse(r.engine.updateSettings(ON))
        assertFalse(r.engine.settings.enabled)
        r.listen(track("A"), 120 * S)
        r.see(playing(track("B"), 0))
        assertTrue(r.stored().isEmpty())
    }

    @Test fun turningASourceOffIsFailSafeToo() {
        val r = Rig()
        r.listen(track("A"), 60 * S)
        r.store.failSaves = true
        assertFalse(r.engine.updateSettings(ON.copy(sourceEnabled = mapOf(SourceMapper.SOURCE_SPOTIFY to false))))
        assertFalse(r.engine.hasOpenPlays())
        r.listen(track("B"), 120 * S)
        r.see(playing(track("C"), 0))
        assertTrue(r.stored().isEmpty())
    }

    @Test fun observationsQueuedBehindTurnOffAreIgnored() {
        // The Android recorder runs these in queue order on one thread.
        val r = Rig()
        val queue = listOf<() -> Unit>(
            { r.see(playing(track("A"), 0)) },
            { r.pass(30 * S); r.see(playing(track("A"), 30 * S)) },
            { r.engine.updateSettings(ON.copy(enabled = false)) },
            { r.pass(30 * S); r.see(playing(track("A"), 60 * S)) },
            { r.pass(200 * S); r.see(playing(track("B"), 0)) },
            { r.pass(30 * S); r.tick() },
        )
        queue.forEach { it() }
        assertTrue(r.stored().isEmpty())
        assertTrue(r.store.inner.loadOpenPlays().isEmpty())
        assertTrue(r.returned.isEmpty())
    }

    @Test fun observationsQueuedBehindDeleteStartAFreshPlay() {
        val r = Rig()
        r.listen(track("A"), 120 * S)
        r.see(playing(track("B"), 0))
        r.pass(50 * S); r.see(playing(track("B"), 50 * S))
        assertTrue(r.engine.deleteAll())
        r.pass(10 * S); r.see(playing(track("B"), 60 * S)) // was queued behind the delete
        r.pass(140 * S); r.see(playing(track("C"), 0))
        val b = r.stored().single().play
        assertEquals("B", b.track)
        assertEquals(140 * S, b.playedMs, "only time after the delete")
        assertTrue(PlayFlags.has(b.flags, PlayFlags.JOINED_IN_PROGRESS))
        assertFalse(r.stored().any { it.play.clientPlayId == "play-2" }, "the deleted play's id never reappears")
    }

    @Test fun aDeleteThatFailsIsRetriedFirstAndNothingDeletedIsWrittenBack() {
        val r = Rig()
        r.listen(track("A"), 120 * S)
        r.see(playing(track("B"), 0)) // A stored
        r.pass(120 * S)
        r.store.down = true
        r.see(playing(track("C"), 0)) // B finished, buffered
        assertFalse(r.engine.deleteAll())
        assertTrue(r.engine.health().deletePending)
        assertEquals(0, r.engine.health().pendingPlays, "the buffered B is dropped, not kept for later")
        assertFalse(r.engine.hasOpenPlays(), "C in progress is discarded too")
        r.pass(5 * S); r.see(playing(track("C"), 5 * S)) // queued behind the delete: a fresh play
        r.pass(115 * S); r.see(playing(track("D"), 0))
        r.store.down = false
        r.pass(1 * S); r.tick()
        assertEquals(listOf("C"), r.storedTracks(), "A and B deleted; only C, observed after the request, remains")
        assertEquals(115 * S, r.stored().single().play.playedMs)
        assertFalse(r.engine.health().deletePending)
    }

    @Test fun aDeleteRequestedBeforeStorageIsReadableStopsOldCheckpointsComingBack() {
        val r = Rig()
        r.listen(track("A"), 120 * S) // A open in the durable checkpoint
        r.store.down = true
        r.processRestart(gapMs = 10 * S)
        assertFalse(r.engine.deleteAll())
        r.store.down = false
        r.pass(10 * S); r.see(playing(track("B"), 0))
        r.pass(120 * S); r.see(playing(track("C"), 0))
        assertEquals(listOf("B"), r.storedTracks(), "A was neither resumed nor closed from the old checkpoint")
    }

    @Test fun storageFailuresNeverThrowToTheCaller() {
        val r = Rig()
        r.store.down = true
        r.listen(track("A"), 300 * S)
        r.tick()
        r.engine.updateSettings(ON)
        r.engine.deleteAll()
        r.processRestart(1 * S)
        r.tick()
        // Reaching this line is the main assertion.
        assertTrue(r.engine.health().consecutiveFailures > 0)
    }
}

class RecorderDisclosureTests {
    @Test fun consentNamesTheSpotifyPrivateSessionLimitation() {
        val t = RecorderDisclosure.TEXT.lowercase()
        assertTrue("private session" in t)
        assertTrue("not detected" in t)
        assertTrue("turn the spotify source" in t, "and says what to do about it")
        assertTrue("private session" in RecorderDisclosure.CONSENT_FOOTER.lowercase())
    }

    @Test fun consentGivenToTheEarlierNoticeNoLongerRecords() {
        assertTrue(RecorderSettings.CURRENT_DISCLOSURE >= 2)
        assertFalse(RecorderSettings(enabled = true, disclosureAccepted = 1).records(SourceMapper.SOURCE_SPOTIFY))
        assertTrue(RecorderSettings(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE)
            .records(SourceMapper.SOURCE_SPOTIFY))
    }

    @Test fun theRecorderScreenShowsTheSharedNotice() {
        val activity = java.io.File("src/main/java/com/listeningmirror/companion/android/RecorderActivity.kt").readText()
        assertTrue("RecorderDisclosure.TEXT" in activity)
        assertTrue("RecorderDisclosure.CONSENT_FOOTER" in activity)
        assertFalse("const val DISCLOSURE" in activity, "one source of truth for the notice")
    }
}
