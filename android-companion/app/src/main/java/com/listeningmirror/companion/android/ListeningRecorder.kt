package com.listeningmirror.companion.android

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import com.listeningmirror.companion.logic.recorder.Clock
import com.listeningmirror.companion.logic.recorder.EngineHealth
import com.listeningmirror.companion.logic.recorder.ObservationMapper
import com.listeningmirror.companion.logic.recorder.RecorderEngine
import com.listeningmirror.companion.logic.recorder.RecorderSettings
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

    /** Last known engine health, for the recorder screen. */
    @Volatile var health: EngineHealth? = null
        private set

    private val tickRunnable = object : Runnable {
        override fun run() {
            // The tick also retries any write that failed (see RecorderEngine).
            guarded("tick") { engine?.tick(now()) }
            if (!stopped) handler.postDelayed(this, TICK_MS)
        }
    }

    fun start() {
        post("start") {
            // The constructor touches no storage; start() retries itself on
            // later calls if the database cannot be read yet.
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
                // The engine checks settings when this runs, not when it was
                // queued, so observations queued behind "turn off" are ignored.
                engine?.observe(ObservationMapper.fromSessions(sessions, clock.elapsedMs), clock)
            }
        } catch (e: Exception) {
            Log.w(TAG, "observe dropped: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Applies settings on the recorder thread, behind any queued observations.
     * [done] gets true when they were also saved. Returns false if the
     * recorder has stopped (the caller then saves directly).
     */
    fun updateSettings(settings: RecorderSettings, done: (Boolean) -> Unit): Boolean = postWithResult("settings", done) {
        engine?.updateSettings(settings) ?: run { SqliteRecorderStore.get(appContext).saveSettings(settings); true }
    }

    /**
     * Deletes everything on the recorder thread, so no queued step can write a
     * deleted play back. [done] gets true when storage confirmed it; otherwise
     * the engine retries before any other write. Returns false if stopped.
     */
    fun deleteAll(done: (Boolean) -> Unit): Boolean = postWithResult("delete", done) {
        engine?.deleteAll() ?: run { SqliteRecorderStore.get(appContext).deleteAll(); true }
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

    private fun post(what: String, block: () -> Unit): Boolean {
        if (stopped) return false
        return handler.post { guarded(what, block) }
    }

    private fun postWithResult(what: String, done: (Boolean) -> Unit, block: () -> Boolean): Boolean =
        post(what) {
            val ok = try { block() } catch (e: Exception) {
                Log.w(TAG, "$what failed: ${e.javaClass.simpleName}")
                false
            }
            done(ok)
        }

    private fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "$what failed: ${e.javaClass.simpleName}")
        } finally {
            val h = engine?.health()
            if (h != null && h.consecutiveFailures > 0 && h != health) {
                Log.w(TAG, "storage failing: ${h.consecutiveFailures} attempt(s), ${h.pendingPlays} play(s) buffered, ${h.lastFailure}")
            }
            health = h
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
