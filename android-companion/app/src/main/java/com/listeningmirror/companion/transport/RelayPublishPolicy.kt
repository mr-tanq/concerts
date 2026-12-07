package com.listeningmirror.companion.transport

import com.listeningmirror.companion.model.CurrentListeningState
import kotlin.math.abs

/**
 * Pure rules that let the relay skip network requests that cannot change
 * what Mirror shows. Mirror's contract (js/android-listening-provider.js and
 * js/relay-config.js): it shows the stored state while the row is younger
 * than 60 s (FRESHNESS_BUDGET_MS), and nothing once it is older. It
 * interpolates a playing position itself from capturedAt.
 */
object RelayPublishPolicy {
    /** A position this close to where interpolation puts it is not news. */
    const val POSITION_TOLERANCE_MS = 1_000L

    /**
     * True when [next] (anchored at [nextAnchorMs] on the monotonic clock)
     * would render exactly like [prev] (anchored at [prevAnchorMs]): every
     * field equal except capturedAt, and the position where Mirror's own
     * interpolation already puts it. A seek, pause, resume, track change or
     * metadata change is always news.
     */
    fun sameForMirror(
        prev: CurrentListeningState?, prevAnchorMs: Long,
        next: CurrentListeningState?, nextAnchorMs: Long,
    ): Boolean {
        if (prev == null || next == null) return prev == null && next == null
        if (prev.copy(capturedAt = "", positionMs = null) != next.copy(capturedAt = "", positionMs = null)) return false
        val p = prev.positionMs
        val n = next.positionMs
        if (p == null || n == null) return p == null && n == null
        var expected = if (prev.isPlaying) p + (nextAnchorMs - prevAnchorMs).coerceAtLeast(0) else p
        val d = prev.durationMs
        if (d != null && d > 0 && expected > d) expected = d
        return abs(n - expected) <= POSITION_TOLERANCE_MS
    }

    /**
     * Whether a publish of [toSend] is needed at all. Publishing "nothing"
     * again after "nothing" was accepted cannot change Mirror: the stored row
     * already says nothing, and once it ages out Mirror shows nothing anyway.
     * [lastAcceptedWasNull] is null when unknown (fresh start): then publish.
     */
    fun needsPublish(toSend: CurrentListeningState?, lastAcceptedWasNull: Boolean?): Boolean =
        toSend != null || lastAcceptedWasNull != true

    /**
     * Whether to keep the 20 s heartbeat running after a publish attempt.
     * It is needed while a state is shown (it keeps the row fresh and
     * re-anchored) and while the last attempt failed (so Mirror recovers).
     * Once "nothing" is accepted the heartbeat would only repeat "nothing",
     * so it sleeps until the next state change wakes it.
     */
    fun keepHeartbeat(sent: CurrentListeningState?, accepted: Boolean, hasSecret: Boolean): Boolean =
        hasSecret && (sent != null || !accepted)
}

/**
 * Hands out strictly increasing relay sequence numbers while writing to disk
 * only once per [block] values. The relay accepts any sequence greater than
 * the stored one (publish_playback: excluded.sequence > c.sequence), so gaps
 * are fine; reuse is not. The ceiling is persisted BEFORE any value under it
 * is handed out, so after a crash or restart the next value is always above
 * every value already used. A failed write fails the call (fail closed).
 */
class SequenceReservation(
    private val block: Long,
    private val readCeiling: () -> Long,
    private val writeCeiling: (Long) -> Unit,
) {
    private var last: Long? = null
    private var ceiling = 0L

    @Synchronized
    fun next(): Long {
        val current = last ?: readCeiling().also { ceiling = it }
        val candidate = current + 1
        if (candidate > ceiling) {
            val newCeiling = current + block
            writeCeiling(newCeiling) // throws on failure: nothing handed out
            ceiling = newCeiling
        }
        last = candidate
        return candidate
    }
}

/**
 * The publisher's bookkeeping between attempts, kept pure so every path is
 * tested (RelayBatteryTests). Publisher thread only.
 *
 * Every attempt ends in exactly one of [accepted] or [failed]; "failed"
 * covers a rejected or unreachable post AND a sequence number that could not
 * be persisted (nothing was sent). A failure always forgets what the relay
 * last accepted and keeps the heartbeat running, so a heartbeat that was
 * suspended after an accepted "nothing" wakes up again, and the publisher
 * keeps retrying (fast backoff, then every heartbeat) until an attempt is
 * accepted.
 */
class RelayAttemptState(private val backoffMs: LongArray) {
    /** What the next step should do: run the heartbeat? retry sooner? */
    data class Next(val keepHeartbeat: Boolean, val retryInMs: Long?)

    /** Whether the relay last ACCEPTED "nothing playing"; null = unknown (publish). */
    var lastAcceptedWasNull: Boolean? = null
        private set
    var consecutiveFailures = 0
        private set
    private var retryIndex = 0

    fun needsPublish(toSend: CurrentListeningState?): Boolean =
        RelayPublishPolicy.needsPublish(toSend, lastAcceptedWasNull)

    /** The relay's state is no longer known (for example, a new secret). */
    fun forget() { lastAcceptedWasNull = null }

    fun accepted(sent: CurrentListeningState?): Next {
        lastAcceptedWasNull = sent == null
        consecutiveFailures = 0
        retryIndex = 0
        return Next(RelayPublishPolicy.keepHeartbeat(sent, accepted = true, hasSecret = true), null)
    }

    fun failed(): Next {
        lastAcceptedWasNull = null
        consecutiveFailures++
        val retry = if (retryIndex < backoffMs.size) backoffMs[retryIndex++] else { retryIndex = 0; null }
        return Next(keepHeartbeat = true, retryInMs = retry)
    }
}
