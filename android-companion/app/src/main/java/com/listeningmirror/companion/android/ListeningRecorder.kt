package com.listeningmirror.companion.android

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import com.listeningmirror.companion.logic.recorder.Clock
import com.listeningmirror.companion.logic.recorder.ObservationMapper
import com.listeningmirror.companion.logic.recorder.RecorderEngine
import com.listeningmirror.companion.model.RawSessionSnapshot
import java.util.TimeZone
import java.util.UUID

/**
 * LDE.4a: records finished plays into the local outbox.
 *
 * A passive reader of the provider's session list. It runs on its own
 * thread, every step is wrapped so a recorder fault can never reach the
 * relay, the Mirror or ambient recognition, and it has no network code at
 * all: plays stay in noBackupFilesDir until the owner exports or deletes
 * them. Logs carry counts and exception types only, never track data.
 */
class ListeningRecorder(context: Context) {
    private val appContext = context.applicationContext
    private val thread = HandlerThread("lde-recorder").apply { start() }
    private val handler = Handler(thread.looper)
    private var engine: RecorderEngine? = null
    @Volatile private var stopped = false

    private val tickRunnable = object : Runnable {
        override fun run() {
            guarded("tick") { engine?.tick(now()) }
            if (!stopped) handler.postDelayed(this, TICK_MS)
        }
    }

    fun start() {
        post("start") {
            val e = RecorderEngine(
                store = SqliteRecorderStore.get(appContext),
                newId = { UUID.randomUUID().toString() },
                utcOffsetMin = { wall -> TimeZone.getDefault().getOffset(wall) / 60_000 },
            )
            engine = e
            val r = e.start(bootCount(), now())
            if (r.completed.isNotEmpty()) Log.i(TAG, "recovered: ${r.completed.size} play(s) closed")
        }
        handler.postDelayed(tickRunnable, TICK_MS)
        current = this
    }

    /** Called on the provider's thread for every snapshot. Never throws. */
    fun onSessions(sessions: List<RawSessionSnapshot>) {
        if (stopped) return
        try {
            // Read the clocks now, at the instant the snapshot describes.
            val clock = now()
            post("observe") {
                val e = engine ?: return@post
                if (!e.settings.enabled) return@post
                e.observe(ObservationMapper.fromSessions(sessions, clock.elapsedMs), clock)
            }
        } catch (e: Exception) {
            Log.w(TAG, "observe dropped: ${e.javaClass.simpleName}")
        }
    }

    /** The owner changed settings on the recorder screen (already saved to the store). */
    fun reloadSettings() = post("settings") {
        val e = engine ?: return@post
        e.updateSettings(SqliteRecorderStore.get(appContext).loadSettings())
    }

    /** Delete everything, on the recorder thread so no in-flight step can re-save an open play. */
    fun deleteAll(done: () -> Unit) = post("delete") {
        engine?.deleteAll() ?: SqliteRecorderStore.get(appContext).deleteAll()
        done()
    }

    fun stop() {
        if (stopped) return
        if (current === this) current = null
        // Final checkpoint, so a restart can resume or close the open plays precisely.
        post("stop") { engine?.tick(now()) }
        stopped = true
        handler.removeCallbacks(tickRunnable)
        thread.quitSafely()
    }

    private fun post(what: String, block: () -> Unit) {
        if (stopped) return
        handler.post { guarded(what, block) }
    }

    private fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "$what failed: ${e.javaClass.simpleName}")
        }
    }

    private fun now() = Clock(SystemClock.elapsedRealtime(), System.currentTimeMillis())

    private fun bootCount(): Int =
        try { Settings.Global.getInt(appContext.contentResolver, Settings.Global.BOOT_COUNT, -1) } catch (e: Exception) { -1 }

    companion object {
        private const val TAG = "LdeRecorder"
        const val TICK_MS = 30_000L

        /** The running recorder, if the listener service is connected. */
        @Volatile var current: ListeningRecorder? = null
            private set
    }
}
