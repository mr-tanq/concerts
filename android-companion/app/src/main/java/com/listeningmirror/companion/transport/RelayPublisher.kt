package com.listeningmirror.companion.transport

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import com.listeningmirror.companion.android.ProviderSnapshot
import com.listeningmirror.companion.logic.AmbientSourceSelector
import com.listeningmirror.companion.model.CurrentListeningState
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Latest publish outcome, for the settings/debug screen. */
data class PublishStatus(
    val lastAttemptAt: String?,
    val lastSuccessAt: String?,
    val lastResult: String?,
    val consecutiveFailures: Int,
    val hasSecret: Boolean,
    val lastRejectionReason: String?,
    /** Battery benchmark counters (counts only). */
    val publishesSent: Long = 0,
    val publishesSkipped: Long = 0,
    /** True while the heartbeat sleeps because "nothing playing" was accepted. */
    val heartbeatSuspended: Boolean = false,
)

/**
 * Owns everything between local listening sources and the relay: source
 * arbitration, debounce, sequence allocation, heartbeat re-anchoring, retry.
 *
 * Device MediaSession playback wins over ambient recognition while playing.
 * Ambient may replace a merely paused/stopped MediaSession. The web still
 * performs the higher-level Spotify-Web-vs-Android arbitration unchanged.
 */
class RelayPublisher(context: Context) {

    private data class AnchoredState(
        val state: CurrentListeningState,
        val anchorElapsedMs: Long,
    )

    private val appContext = context.applicationContext
    private val identity = DeviceIdentity(appContext)
    private val secrets = DeviceSecretStore(appContext)

    private val thread = HandlerThread("relay-publisher").apply { start() }
    private val handler = Handler(thread.looper)

    private val isoFormat = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
    }

    private var lastMediaState: AnchoredState? = null
    private var lastAmbientState: AnchoredState? = null

    private var retryIndex = 0
    private var consecutiveFailures = 0
    private var lastAttemptAt: String? = null
    private var lastSuccessAt: String? = null
    private var lastResult: String? = null
    private var lastRejectionReason: String? = null

    @Volatile private var running = false

    // Battery state, touched on the publisher thread only.
    /** Whether the relay last ACCEPTED "nothing playing"; null = unknown (publish). */
    private var lastAcceptedWasNull: Boolean? = null
    private var heartbeatArmed = false
    @Volatile private var publishesSent = 0L
    @Volatile private var publishesSkipped = 0L

    private val debounceRunnable = Runnable { publishNow(reanchorForHeartbeat = false) }
    private val heartbeatRunnable = Runnable {
        heartbeatArmed = false
        if (running) publishNow(reanchorForHeartbeat = true)
    }

    fun start() {
        running = true
        handler.post {
            handler.removeCallbacks(heartbeatRunnable)
            heartbeatArmed = false
            armHeartbeat()
            // First publish right away, as before: the stored row may still
            // hold a state from before this start.
            scheduleDebouncedPublish()
        }
    }

    /**
     * The heartbeat keeps a shown state fresh (Mirror drops rows older than
     * 60 s). It runs at most every HEARTBEAT_MS and is re-armed by each
     * publish while needed; see RelayPublishPolicy.keepHeartbeat.
     */
    private fun armHeartbeat() {
        if (!running || heartbeatArmed) return
        handler.postDelayed(heartbeatRunnable, RelayConfig.HEARTBEAT_MS)
        heartbeatArmed = true
    }

    private fun disarmHeartbeat() {
        handler.removeCallbacks(heartbeatRunnable)
        heartbeatArmed = false
    }

    fun stop() {
        running = false
        handler.removeCallbacksAndMessages(null)
        lastMediaState = null
        lastAmbientState = null
        handler.post {
            publishNow(reanchorForHeartbeat = false)
            thread.quitSafely()
        }
    }

    fun saveSecret(secret: String) {
        secrets.save(secret.trim())
        // The heartbeat sleeps while there is no secret: publish now to wake it.
        handler.post { lastAcceptedWasNull = null; scheduleDebouncedPublish() }
    }
    fun clearSecret() = secrets.clear()
    fun status(): PublishStatus = PublishStatus(
        lastAttemptAt, lastSuccessAt, lastResult, consecutiveFailures,
        secrets.hasSecret(), lastRejectionReason,
        publishesSent, publishesSkipped, running && !heartbeatArmed,
    )

    /** MediaSession path, unchanged except that its state now has a sibling. */
    fun onSnapshot(snapshot: ProviderSnapshot) {
        handler.post {
            val next = snapshot.selectedState?.let {
                AnchoredState(it, SystemClock.elapsedRealtime())
            }
            val unchanged = isUnchanged(lastMediaState, next)
            lastMediaState = next
            // The provider emits on every callback of every session; most do
            // not change the selected state. Keep the fresher anchor for the
            // heartbeat, but send nothing Mirror would render identically.
            if (unchanged) publishesSkipped++ else scheduleDebouncedPublish()
        }
    }

    /** Ambient recognition path. Null explicitly clears the ambient candidate. */
    fun onAmbientState(state: CurrentListeningState?) {
        handler.post {
            val next = state?.let { AnchoredState(it, SystemClock.elapsedRealtime()) }
            // The recognition loop clears ambient every 5 s while the phone
            // itself is playing: null after null is not a change.
            val unchanged = isUnchanged(lastAmbientState, next)
            lastAmbientState = next
            if (unchanged) publishesSkipped++ else scheduleDebouncedPublish()
        }
    }

    private fun isUnchanged(prev: AnchoredState?, next: AnchoredState?): Boolean =
        RelayPublishPolicy.sameForMirror(prev?.state, prev?.anchorElapsedMs ?: 0L, next?.state, next?.anchorElapsedMs ?: 0L)

    private fun scheduleDebouncedPublish() {
        handler.removeCallbacks(debounceRunnable)
        handler.postDelayed(debounceRunnable, RelayConfig.DEBOUNCE_MS)
    }

    private fun selectedAnchoredState(): AnchoredState? {
        val media = lastMediaState
        val ambient = lastAmbientState
        val selected = AmbientSourceSelector.choose(media?.state, ambient?.state) ?: return null
        return when {
            media?.state === selected -> media
            ambient?.state === selected -> ambient
            else -> null
        }
    }

    private fun publishNow(reanchorForHeartbeat: Boolean) {
        val secret = secrets.load() ?: run {
            lastResult = "no secret configured"
            // Nothing can be sent: sleep until saveSecret() wakes it.
            disarmHeartbeat()
            return
        }
        val capturedAt = isoFormat.format(Date())

        val selected = selectedAnchoredState()
        val stateToSend: CurrentListeningState? = selected?.let { anchored ->
            if (reanchorForHeartbeat) {
                val delta = SystemClock.elapsedRealtime() - anchored.anchorElapsedMs
                PositionReanchor.reanchor(anchored.state, delta, capturedAt)
            } else anchored.state
        }

        if (!RelayPublishPolicy.needsPublish(stateToSend, lastAcceptedWasNull)) {
            // "Nothing" was already accepted: Mirror shows nothing either way.
            publishesSkipped++
            disarmHeartbeat()
            return
        }

        val sequence = try {
            identity.nextSequence()
        } catch (e: Exception) {
            lastResult = "sequence persistence failed: ${e.message}".take(160)
            consecutiveFailures++
            return
        }

        val envelope = JSONObject().apply {
            put("p_secret", secret)
            put("p_schema_version", RelayConfig.SCHEMA_VERSION)
            put("p_device_id", identity.deviceId)
            put("p_sequence", sequence)
            put("p_state", stateToSend?.let { StateJson.toJson(it) } ?: JSONObject.NULL)
            put("p_captured_at", stateToSend?.capturedAt ?: capturedAt)
        }

        lastAttemptAt = capturedAt
        publishesSent++
        val ok = post(envelope)
        lastAcceptedWasNull = if (ok) stateToSend == null else null
        if (RelayPublishPolicy.keepHeartbeat(stateToSend, ok, hasSecret = true)) armHeartbeat() else disarmHeartbeat()
        if (ok) {
            lastSuccessAt = capturedAt
            lastRejectionReason = null
            consecutiveFailures = 0
            retryIndex = 0
        } else {
            consecutiveFailures++
            if (retryIndex < RelayConfig.RETRY_BACKOFF_MS.size) {
                val delay = RelayConfig.RETRY_BACKOFF_MS[retryIndex]
                retryIndex++
                handler.postDelayed({ publishNow(reanchorForHeartbeat = true) }, delay)
            } else {
                retryIndex = 0
            }
        }
    }

    private fun post(body: JSONObject): Boolean {
        return try {
            val r = RelayHttp.postJson(RelayConfig.PUBLISH_RPC, body.toString())
            if (r.code in 200..299) {
                val text = r.body.orEmpty()
                val accepted = try { JSONObject(text).optBoolean("accepted", false) } catch (_: Exception) { false }
                val reason = try { JSONObject(text).optString("reason", "") } catch (_: Exception) { "" }
                lastRejectionReason = if (accepted) null else reason.ifEmpty { "rejected" }
                lastResult = if (accepted) "accepted ($reason)" else "REJECTED: ${reason.ifEmpty { "unknown" }}"
                accepted
            } else {
                lastRejectionReason = null
                lastResult = "HTTP ${r.code}"
                false
            }
        } catch (e: Exception) {
            lastResult = e.message?.take(160) ?: "network error"
            false
        }
    }
}
