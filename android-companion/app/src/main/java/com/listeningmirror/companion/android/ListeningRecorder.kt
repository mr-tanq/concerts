package com.listeningmirror.companion.android

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import com.listeningmirror.companion.logic.recorder.AmbientHeard
import com.listeningmirror.companion.logic.recorder.AmbientObservations
import com.listeningmirror.companion.logic.recorder.AmbientState
import com.listeningmirror.companion.logic.recorder.Clock
import com.listeningmirror.companion.logic.recorder.EngineCounters
import com.listeningmirror.companion.logic.recorder.EngineHealth
import com.listeningmirror.companion.logic.recorder.LazyRecorderStore
import com.listeningmirror.companion.logic.recorder.Observation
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
 * them (or History Sync uploads them, when activated). Songs that Ambient
 * mode recognizes are fed in as one more source (onAmbient). Logs carry counts and exception types only, never track data.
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

    /** Work counters since this recorder started, for the battery benchmark. */
    @Volatile var counters: EngineCounters? = null
        private set

    /**
     * Battery: false once settings are known and recording is off, so the
     * provider's snapshots are not even handed to this thread.
     */
    @Volatile private var accepting = true

    /** The provider's latest session list (a reference, no copy), replayed when recording is turned on. */
    @Volatile private var latestSessions: List<RawSessionSnapshot>? = null

    /** What Ambient mode last recognized, and since when it has heard nothing. */
    @Volatile private var ambient: AmbientState? = null
    /** Recorder thread: the ambient state of the last observation handed to the engine. */
    private var ambientSeen: AmbientState? = null

    // Event-driven: scheduled only when the engine has a deadline (a play is
    // open, a write must be retried) or ambient's observation is about to
    // change by itself (a stale recognition, the end of its grace period).
    // Nothing open = no timer at all.
    private val tickRunnable = Runnable {
        guarded("tick") {
            val due = AmbientObservations.nextChangeElapsedMs(ambientSeen, SystemClock.elapsedRealtime() - 1)
            if (due != null && due <= SystemClock.elapsedRealtime()) observeNow() else engine?.tick(now())
        }
    }

    fun start() {
        post("start") {
            // Neither the constructor nor the store touches storage here: the
            // database is opened on first use. If it cannot be opened (or
            // read), the engine still exists, reports the failure and its
            // bounded backoff timer retries the open, with or without media
            // events, until it succeeds.
            val e = RecorderEngine(
                store = LazyRecorderStore { SqliteRecorderStore.get(appContext) },
                newId = { UUID.randomUUID().toString() },
                utcOffsetMin = { wall -> TimeZone.getDefault().getOffset(wall) / 60_000 },
                // LDE.4b durability: a delete-all survives process death (a marker file).
                deleteIntent = HistorySync.deleteIntent(appContext),
            )
            engine = e
            val r = e.start(bootCount(), now())
            if (r.completed.isNotEmpty()) Log.i(TAG, "recovered: ${r.completed.size} play(s) closed")
        }
        current = this
    }

    /** Called on the provider's thread for every snapshot. Never throws. */
    fun onSessions(sessions: List<RawSessionSnapshot>) {
        if (stopped) return
        latestSessions = sessions
        if (!accepting) return
        try {
            // Read the clocks now, at the instant the snapshot describes.
            val clock = now()
            post("observe") {
                // The engine checks settings when this runs, not when it was
                // queued, so observations queued behind "turn off" are ignored.
                engine?.observe(observations(sessions, clock), clock)
            }
        } catch (e: Exception) {
            Log.w(TAG, "observe dropped: ${e.javaClass.simpleName}")
        }
    }

    /**
     * Called by Ambient mode with each recognition, or null when it hears no
     * song (no match, too quiet, the phone itself playing, ambient off).
     * Never throws; repeated nulls cost nothing.
     */
    fun onAmbient(heard: AmbientHeard?) {
        if (stopped) return
        val before = ambient
        val next = (before ?: AmbientState(null, null)).next(heard, SystemClock.elapsedRealtime())
        if (next == before || (before == null && heard == null)) return
        ambient = next
        if (!accepting) return
        try {
            post("ambient") { observeNow() }
        } catch (e: Exception) {
            Log.w(TAG, "ambient dropped: ${e.javaClass.simpleName}")
        }
    }

    /** Recorder thread: one observation of every app and of ambient, now. */
    private fun observeNow() {
        val clock = now()
        engine?.observe(observations(latestSessions ?: emptyList(), clock), clock)
    }

    /** Recorder thread only. */
    private fun observations(sessions: List<RawSessionSnapshot>, clock: Clock): List<Observation> {
        val a = ambient
        ambientSeen = a
        return AmbientObservations.merge(
            ObservationMapper.fromSessions(sessions, clock.elapsedMs),
            AmbientObservations.at(a, clock.elapsedMs),
        )
    }

    /**
     * Applies settings on the recorder thread, behind any queued observations.
     * [done] gets true when they were also saved. Returns false if the
     * recorder has stopped (the caller then saves directly).
     */
    fun updateSettings(settings: RecorderSettings, done: (Boolean) -> Unit): Boolean = postWithResult("settings", done) {
        val e = engine
        if (e == null) {
            SqliteRecorderStore.get(appContext).saveSettings(settings)
            true
        } else {
            val saved = e.updateSettings(settings)
            // Snapshots were not forwarded while recording was off: replay the
            // latest one so a track already playing is picked up now, not at
            // its next media event. Positions are re-derived for this instant.
            val sessions = latestSessions
            if (e.settings.enabled && (sessions != null || ambient != null)) {
                val clock = now()
                e.observe(observations(sessions ?: emptyList(), clock), clock)
            }
            saved
        }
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
            reschedule()
            val before = counters?.playsStored ?: 0L
            counters = engine?.counters()
            // LDE.4b: new plays in the outbox may need an upload job. With
            // activation off this returns at once; it never does network I/O.
            val added = (counters?.playsStored ?: 0L) - before
            if (added > 0) HistorySync.nudge(appContext, added)
            val h = engine?.health()
            if (h != null && h.consecutiveFailures > 0 && h != health) {
                Log.w(TAG, "storage failing: ${h.consecutiveFailures} attempt(s), ${h.pendingPlays} play(s) buffered, ${h.lastFailure}")
            }
            health = h
        }
    }

    /** Re-arms the single tick timer from the engine's next deadline, or leaves none. Recorder thread only. */
    private fun reschedule() {
        val e = engine
        accepting = e == null || !e.isStarted || e.settings.enabled
        handler.removeCallbacks(tickRunnable)
        if (stopped || e == null) return
        val engineDelay = try { e.nextWakeDelayMs(now()) } catch (ex: Exception) { null }
        // Only while recording: ambient's next change, if the engine would sleep past it.
        val nowMs = SystemClock.elapsedRealtime()
        val ambientDelay = if (accepting && e.isStarted) AmbientObservations.nextChangeElapsedMs(ambientSeen, nowMs)?.let { it - nowMs } else null
        val delay = listOfNotNull(engineDelay, ambientDelay).minOrNull() ?: return
        handler.postDelayed(tickRunnable, delay.coerceAtLeast(0L))
    }

    private fun now() = Clock(SystemClock.elapsedRealtime(), System.currentTimeMillis())

    private fun bootCount(): Int =
        try { Settings.Global.getInt(appContext.contentResolver, Settings.Global.BOOT_COUNT, -1) } catch (e: Exception) { -1 }

    companion object {
        private const val TAG = "LdeRecorder"

        /** The running recorder, if the listener service is connected. */
        @Volatile var current: ListeningRecorder? = null
            private set
    }
}
