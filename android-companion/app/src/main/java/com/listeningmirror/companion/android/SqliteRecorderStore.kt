package com.listeningmirror.companion.android

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import com.listeningmirror.companion.logic.recorder.CompletedPlay
import com.listeningmirror.companion.logic.recorder.OpenPlay
import com.listeningmirror.companion.logic.recorder.RecordCodec
import com.listeningmirror.companion.logic.recorder.RecorderSettings
import com.listeningmirror.companion.logic.recorder.RecorderStats
import com.listeningmirror.companion.logic.recorder.RecorderStore
import com.listeningmirror.companion.logic.recorder.StoredPlay
import com.listeningmirror.companion.logic.sync.SyncOutbox
import java.io.File

/**
 * The LDE.4a outbox: one SQLite file in noBackupFilesDir, so listening
 * history is never included in Google cloud backup or device transfer.
 * Same contract as InMemoryRecorderStore (see RecorderStore). One instance
 * per process (SQLiteDatabase is thread-safe); use [get].
 */
class SqliteRecorderStore private constructor(
    private val db: SQLiteDatabase,
    override val capacity: Int,
) : RecorderStore, SyncOutbox {

    override fun loadSettings(): RecorderSettings = RecordCodec.decodeSettings(meta(K_SETTINGS))

    override fun saveSettings(settings: RecorderSettings) {
        putMeta(db, K_SETTINGS, RecordCodec.encodeSettings(settings))
    }

    override fun loadOpenPlays(): List<OpenPlay> =
        db.rawQuery("select body from open_plays order by package", null).use { c ->
            buildList {
                while (c.moveToNext()) {
                    // A damaged checkpoint row is skipped rather than blocking recording.
                    runCatching { RecordCodec.decodeOpen(c.getString(0)) }.getOrNull()?.let { add(it) }
                }
            }
        }

    override fun commit(completed: List<CompletedPlay>, open: List<OpenPlay>, droppedEmpty: Int) {
        db.beginTransaction()
        try {
            val seq0 = meta(K_SEQ)?.toLong() ?: 0L
            val full0 = meta(K_DROPPED_FULL)?.toLong() ?: 0L
            var seq = seq0
            var full = full0
            var count = if (completed.isEmpty()) 0L else count("select count(*) from plays")
            for (p in completed) {
                if (count("select count(*) from plays where client_play_id = ?", p.clientPlayId) > 0) continue
                if (count >= capacity) { full++; continue }
                seq++
                db.insertOrThrow("plays", null, ContentValues().apply {
                    put("device_seq", seq)
                    put("client_play_id", p.clientPlayId)
                    put("countable", if (p.countable) 1 else 0)
                    put("start_ms", p.startWallMs)
                    put("end_ms", p.endWallMs)
                    put("body", RecordCodec.encodePlay(p))
                })
                count++
            }
            // Battery: write only the checkpoint rows that changed, and only
            // the counters that moved. Typically one row per 30 s while playing.
            val existing = db.rawQuery("select package, body from open_plays", null).use { c ->
                buildMap { while (c.moveToNext()) put(c.getString(0), c.getString(1)) }
            }
            val wanted = open.associate { it.packageName to RecordCodec.encodeOpen(it) }
            for (pkg in existing.keys - wanted.keys) db.delete("open_plays", "package = ?", arrayOf(pkg))
            for ((pkg, body) in wanted) {
                if (existing[pkg] == body) continue
                db.insertWithOnConflict("open_plays", null, ContentValues().apply {
                    put("package", pkg)
                    put("body", body)
                }, SQLiteDatabase.CONFLICT_REPLACE)
            }
            if (seq != seq0) putMeta(db, K_SEQ, seq.toString())
            if (full != full0) putMeta(db, K_DROPPED_FULL, full.toString())
            if (droppedEmpty > 0) {
                putMeta(db, K_DROPPED_EMPTY, ((meta(K_DROPPED_EMPTY)?.toLong() ?: 0L) + droppedEmpty).toString())
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun stats(): RecorderStats = db.rawQuery(
        "select count(*), coalesce(sum(countable), 0), min(start_ms), max(end_ms) from plays", null,
    ).use { c ->
        c.moveToFirst()
        RecorderStats(
            plays = c.getLong(0),
            countable = c.getLong(1),
            openPlays = count("select count(*) from open_plays").toInt(),
            firstWallMs = if (c.isNull(2)) null else c.getLong(2),
            lastWallMs = if (c.isNull(3)) null else c.getLong(3),
            droppedFull = meta(K_DROPPED_FULL)?.toLong() ?: 0L,
            droppedEmpty = meta(K_DROPPED_EMPTY)?.toLong() ?: 0L,
            lastSeq = meta(K_SEQ)?.toLong() ?: 0L,
        )
    }

    override fun page(afterSeq: Long, limit: Int): List<StoredPlay> = db.rawQuery(
        "select device_seq, body from plays where device_seq > ? order by device_seq limit ?",
        arrayOf(afterSeq.toString(), limit.toString()),
    ).use { c ->
        buildList {
            while (c.moveToNext()) {
                runCatching { StoredPlay(c.getLong(0), RecordCodec.decodePlay(c.getString(1))) }.getOrNull()?.let { add(it) }
            }
        }
    }

    // ------------------------------------------------ LDE.4b upload outbox

    override fun pendingPage(afterSeq: Long, limit: Int): List<StoredPlay> = db.rawQuery(
        "select device_seq, body from plays where device_seq > ? and sync_state = 0 order by device_seq limit ?",
        arrayOf(afterSeq.toString(), limit.toString()),
    ).use { c ->
        buildList {
            while (c.moveToNext()) {
                // An unreadable row is skipped here; it stays in the outbox and in the export.
                runCatching { StoredPlay(c.getLong(0), RecordCodec.decodePlay(c.getString(1))) }.getOrNull()?.let { add(it) }
            }
        }
    }

    /** Ack-before-delete: only plays the Vault acknowledged are removed, in one transaction. */
    override fun acknowledge(clientPlayIds: Collection<String>) {
        if (clientPlayIds.isEmpty()) return
        db.beginTransaction()
        try {
            for (chunk in clientPlayIds.chunked(500)) {
                db.delete("plays", "client_play_id in (" + chunk.joinToString(",") { "?" } + ")", chunk.toTypedArray())
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun setAside(rejected: Map<String, String>) {
        if (rejected.isEmpty()) return
        db.beginTransaction()
        try {
            for ((id, code) in rejected) {
                db.update("plays", ContentValues().apply { put("sync_state", SYNC_SET_ASIDE); put("sync_code", code) },
                    "client_play_id = ?", arrayOf(id))
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    override fun pendingCount(): Long = count("select count(*) from plays where sync_state = 0")
    override fun setAsideCount(): Long = count("select count(*) from plays where sync_state = $SYNC_SET_ASIDE")

    override fun deleteGeneration(): Long = DELETES.get()

    override fun deleteAll() {
        // Counted before the delete starts, so an upload run that is between
        // batches stops even if the delete then fails (it is retried).
        DELETES.incrementAndGet()
        db.beginTransaction()
        try {
            db.delete("plays", null, null)
            db.delete("open_plays", null, null)
            db.delete("meta", "key in (?, ?)", arrayOf(K_DROPPED_FULL, K_DROPPED_EMPTY))
            // K_SEQ is kept: device sequence numbers are never reused.
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        // Rewrite the file so deleted rows do not linger in free pages. Best
        // effort: the delete above is already committed, so a failed vacuum
        // (low disk space) must not report the delete itself as failed.
        try { db.execSQL("vacuum") } catch (e: RuntimeException) { /* rows are gone; free pages remain */ }
        // With WAL, old page images can sit in the -wal file until a
        // checkpoint: fold it back and truncate it so deleted plays do not
        // linger there either. Also best effort.
        try { db.rawQuery("pragma wal_checkpoint(truncate)", null).use { it.moveToFirst() } } catch (e: RuntimeException) { }
    }

    private fun meta(key: String): String? =
        db.rawQuery("select value from meta where key = ?", arrayOf(key)).use { c -> if (c.moveToFirst()) c.getString(0) else null }

    private fun count(sql: String, vararg args: String): Long =
        db.rawQuery(sql, args).use { c -> c.moveToFirst(); c.getLong(0) }

    companion object {
        const val FILE_NAME = "lde-recorder.db"
        /** Process-wide: every handle to the database file shares it. */
        private val DELETES = java.util.concurrent.atomic.AtomicLong()
        private const val SCHEMA_VERSION = 2
        /** plays.sync_state: 0 waiting for upload, 2 rejected by the Vault (kept, not resent). */
        private const val SYNC_SET_ASIDE = 2
        private const val K_SETTINGS = "settings"
        private const val K_SEQ = "device_seq"
        private const val K_DROPPED_FULL = "dropped_full"
        private const val K_DROPPED_EMPTY = "dropped_empty"

        @Volatile private var instance: SqliteRecorderStore? = null

        /** The recorder database file: always under noBackupFilesDir. */
        fun file(context: Context): File = File(context.applicationContext.noBackupFilesDir, FILE_NAME)

        fun get(context: Context): SqliteRecorderStore = instance ?: synchronized(this) {
            instance ?: open(file(context)).also { instance = it }
        }

        private fun open(file: File): SqliteRecorderStore {
            // WAL: one fsync per commit instead of the rollback journal's
            // create/sync/delete cycle, and readers (the recorder screen) never
            // block the writer. synchronous=FULL keeps every committed play
            // durable across power loss, as before.
            val db = SQLiteDatabase.openDatabase(file.absolutePath, null,
                SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.CREATE_IF_NECESSARY or
                    SQLiteDatabase.ENABLE_WRITE_AHEAD_LOGGING)
            try {
                prepare(db)
            } catch (e: Exception) {
                // Do not leak a handle per retry: the recorder retries the open with backoff.
                try { db.close() } catch (_: Exception) { }
                throw e
            }
            return SqliteRecorderStore(db, RecorderStore.DEFAULT_CAPACITY)
        }

        private fun prepare(db: SQLiteDatabase) {
            db.rawQuery("pragma synchronous = full", null).use { it.moveToFirst() }
            if (db.version < SCHEMA_VERSION) {
                db.beginTransaction()
                try {
                    db.execSQL("""create table if not exists plays (
                        device_seq integer primary key,
                        client_play_id text not null unique,
                        countable integer not null,
                        start_ms integer not null,
                        end_ms integer not null,
                        body text not null)""")
                    db.execSQL("create table if not exists open_plays (package text primary key, body text not null)")
                    db.execSQL("create table if not exists meta (key text primary key, value text not null)")
                    if (db.version < 2) {
                        // LDE.4b: upload state. Existing plays start as "waiting".
                        db.execSQL("alter table plays add column sync_state integer not null default 0")
                        db.execSQL("alter table plays add column sync_code text")
                    }
                    db.version = SCHEMA_VERSION
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        }

        private fun putMeta(db: SQLiteDatabase, key: String, value: String) {
            db.insertWithOnConflict("meta", null, ContentValues().apply {
                put("key", key); put("value", value)
            }, SQLiteDatabase.CONFLICT_REPLACE)
        }
    }
}
