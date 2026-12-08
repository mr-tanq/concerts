package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.logic.sync.SyncOutbox

/** Counts shown on the recorder screen. Never contains track names. */
data class RecorderStats(
    val plays: Long,
    val countable: Long,
    val openPlays: Int,
    val firstWallMs: Long?,
    val lastWallMs: Long?,
    /** Plays not stored because the outbox was full. */
    val droppedFull: Long,
    /** Plays that ended with no observed playing time (counted, not stored). */
    val droppedEmpty: Long,
    val lastSeq: Long,
)

/**
 * The local outbox. Everything stays on the device: the Android
 * implementation keeps one SQLite file under noBackupFilesDir, which is
 * excluded from cloud backup and device-to-device transfer.
 *
 * Contract (shared by every implementation and tested on InMemoryRecorderStore):
 *  - commit() is atomic: finished plays, the open-play checkpoint and the
 *    counters change together or not at all.
 *  - A clientPlayId is stored at most once; replaying a commit is harmless.
 *  - deviceSeq increases by one per stored play and is never reused, even
 *    after deleteAll().
 *  - When the outbox holds [capacity] plays, new plays are counted in
 *    droppedFull and not stored (the oldest history is kept).
 */
interface RecorderStore {
    val capacity: Int
    fun loadSettings(): RecorderSettings
    fun saveSettings(settings: RecorderSettings)
    fun loadOpenPlays(): List<OpenPlay>
    fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int)
    fun stats(): RecorderStats
    /** Plays with deviceSeq > afterSeq, in order. */
    fun page(afterSeq: Long, limit: Int): List<StoredPlay>
    /** Deletes every play, the open-play checkpoint and the counters. Settings are kept. */
    fun deleteAll()

    companion object {
        const val DEFAULT_CAPACITY = 50_000
    }
}

class InMemoryRecorderStore(override val capacity: Int = RecorderStore.DEFAULT_CAPACITY) : RecorderStore, SyncOutbox {
    private var settings = RecorderSettings()
    private val plays = mutableListOf<StoredPlay>()
    /** LDE.4b: plays the Vault rejected for good, with the reason code. Kept, never resent. */
    private val aside = mutableMapOf<String, String>()
    /** Test hook: makes the next acknowledge or setAside fail before changing anything. */
    var failNextSyncWrite = false
    private val ids = mutableSetOf<String>()
    private var open = listOf<OpenPlay>()
    private var seq = 0L
    private var droppedFull = 0L
    private var droppedEmpty = 0L
    /** Test hook: makes the next commit fail part-way, to prove atomicity. */
    var failNextCommit = false

    override fun loadSettings() = settings
    override fun saveSettings(settings: RecorderSettings) { this.settings = settings }
    override fun loadOpenPlays() = open

    @Synchronized
    override fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int) {
        // Build the new state off to the side, then swap it in.
        val newPlays = plays.toMutableList()
        val newIds = ids.toMutableSet()
        var newSeq = seq
        var newFull = droppedFull
        for ((i, p) in completed.withIndex()) {
            if (failNextCommit && i == completed.size - 1) {
                failNextCommit = false
                throw IllegalStateException("injected failure")
            }
            if (p.clientPlayId in newIds) continue
            if (newPlays.size >= capacity) { newFull++; continue }
            newSeq++
            newPlays += StoredPlay(newSeq, p)
            newIds += p.clientPlayId
        }
        plays.clear(); plays += newPlays
        ids.clear(); ids += newIds
        seq = newSeq
        droppedFull = newFull
        this.droppedEmpty += droppedEmpty
        this.open = open
    }

    override fun stats() = RecorderStats(
        plays = plays.size.toLong(),
        countable = plays.count { it.play.countable }.toLong(),
        openPlays = open.size,
        firstWallMs = plays.minOfOrNull { it.play.startWallMs },
        lastWallMs = plays.maxOfOrNull { it.play.endWallMs },
        droppedFull = droppedFull, droppedEmpty = droppedEmpty, lastSeq = seq,
    )

    @Synchronized
    override fun page(afterSeq: Long, limit: Int) = plays.filter { it.deviceSeq > afterSeq }.take(limit)

    @Synchronized
    override fun pendingPage(afterSeq: Long, limit: Int) =
        plays.filter { it.deviceSeq > afterSeq && it.play.clientPlayId !in aside }.take(limit)

    @Synchronized
    override fun acknowledge(clientPlayIds: Collection<String>) {
        if (failNextSyncWrite) { failNextSyncWrite = false; throw IllegalStateException("injected failure") }
        val gone = clientPlayIds.toSet()
        plays.removeAll { it.play.clientPlayId in gone }
        ids.removeAll(gone)
    }

    @Synchronized
    override fun setAside(rejected: Map<String, String>) {
        if (failNextSyncWrite) { failNextSyncWrite = false; throw IllegalStateException("injected failure") }
        for ((id, code) in rejected) if (id in ids) aside[id] = code
    }

    @Synchronized
    override fun pendingCount() = plays.count { it.play.clientPlayId !in aside }.toLong()

    @Synchronized
    override fun setAsideCount() = aside.size.toLong()

    private var deletes = 0L

    @Synchronized
    override fun deleteGeneration() = deletes

    @Synchronized
    override fun deleteAll() {
        deletes++
        plays.clear(); ids.clear(); aside.clear(); open = emptyList()
        droppedFull = 0; droppedEmpty = 0
        // seq is deliberately kept: sequence numbers are never reused.
    }
}

/** The recorder's storage could not be opened (yet). A RuntimeException, so the engine's retry path handles it. */
class StorageUnavailableException(cause: Throwable) : RuntimeException(cause.javaClass.simpleName, cause)

/**
 * Opens the real store on first use instead of when the engine is built, so
 * a database that cannot be opened at start-up is just another storage
 * failure: the engine is created anyway, reports the failure, and its
 * bounded backoff (30 s doubling to 15 min, RecorderEngine.nextWakeDelayMs)
 * retries the open on its own timer, with no media event needed. The first
 * successful open is kept; a failed one is retried on the next call.
 */
class LazyRecorderStore(
    override val capacity: Int = RecorderStore.DEFAULT_CAPACITY,
    private val open: () -> RecorderStore,
) : RecorderStore {
    @Volatile private var opened: RecorderStore? = null

    /** Open attempts made so far (tests, diagnostics). */
    @Volatile var openAttempts = 0
        private set

    val isOpen: Boolean get() = opened != null

    private fun store(): RecorderStore = opened ?: synchronized(this) {
        opened ?: run {
            openAttempts++
            val s = try { open() } catch (e: RuntimeException) { throw e } catch (e: Exception) { throw StorageUnavailableException(e) }
            opened = s
            s
        }
    }

    override fun loadSettings() = store().loadSettings()
    override fun saveSettings(settings: RecorderSettings) = store().saveSettings(settings)
    override fun loadOpenPlays() = store().loadOpenPlays()
    override fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int) =
        store().commit(completed, open, droppedEmpty)
    override fun stats() = store().stats()
    override fun page(afterSeq: Long, limit: Int) = store().page(afterSeq, limit)
    override fun deleteAll() = store().deleteAll()
}
