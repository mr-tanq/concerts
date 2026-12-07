package com.listeningmirror.companion.logic.recorder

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

class InMemoryRecorderStore(override val capacity: Int = RecorderStore.DEFAULT_CAPACITY) : RecorderStore {
    private var settings = RecorderSettings()
    private val plays = mutableListOf<StoredPlay>()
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

    override fun page(afterSeq: Long, limit: Int) = plays.filter { it.deviceSeq > afterSeq }.take(limit)

    override fun deleteAll() {
        plays.clear(); ids.clear(); open = emptyList()
        droppedFull = 0; droppedEmpty = 0
        // seq is deliberately kept: sequence numbers are never reused.
    }
}
