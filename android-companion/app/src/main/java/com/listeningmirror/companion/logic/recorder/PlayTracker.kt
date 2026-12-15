package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.model.RawPlaybackState
import kotlin.math.abs

data class TrackerConfig(
    /** Not playing for longer than this ends the play (at the moment audio was last heard). */
    val idleTimeoutMs: Long = 30 * 60_000L,
    /** A position this far from where it should be counts as a seek. */
    val seekToleranceMs: Long = 3_000L,
    /** A position below this counts as "back at the start". */
    val restartPositionMs: Long = 5_000L,
    /** A play that starts past this position is flagged JOINED_IN_PROGRESS. */
    val joinedPositionMs: Long = 10_000L,
    /** "Near the end" for repeat detection: past this fraction of the stated duration... */
    val nearEndFraction: Double = 0.9,
    /** ...or within this much of the end. */
    val nearEndMs: Long = 15_000L,
    /** Still PLAYING this long past the stated end with no event: the end was missed. */
    val staleGraceMs: Long = 60_000L,
    /** After a process death, a play is resumed only if it is seen again within this. */
    val resumeWindowMs: Long = 120_000L,
    /** ...and the player's position matches where the play should be, within this. */
    val resumePositionToleranceMs: Long = 5_000L,
    /** Wall clock moving this far against the monotonic clock sets CLOCK_ADJUSTED. */
    val clockJumpMs: Long = 60_000L,
    /**
     * Apps report a track change as two callbacks (metadata, then playback
     * state, in either order), so for a moment the new track can carry the
     * old track's position or the old track the new one's. During this long
     * after a play starts, a position jump re-anchors the play instead of
     * counting as a seek or a repeat, and a different identity replaces the
     * play's identity instead of ending it.
     */
    val settleMs: Long = 3_000L,
    /** Checkpoint interval while something is PLAYING (bounds what a process death can lose). */
    val checkpointMs: Long = 30_000L,
)

/** What one step of the tracker produced. */
data class StepResult(
    val completed: List<CompletedPlay> = emptyList(),
    /** Plays that ended with no observed playing time: not stored, only counted. */
    val droppedEmpty: Int = 0,
    /** Plays thrown away because their source was turned off. */
    val discarded: Int = 0,
) {
    operator fun plus(o: StepResult) =
        StepResult(completed + o.completed, droppedEmpty + o.droppedEmpty, discarded + o.discarded)
}

/**
 * Turns a stream of per-app observations into finished plays.
 *
 * Rules (see docs/lde/COMPANION_RECORDER.md):
 *  - A play starts only when an app is PLAYING a track it names.
 *  - Played time grows only between two instants at which the app was known
 *    to be PLAYING, measured with the monotonic clock. Repeated identical
 *    observations (heartbeats, duplicate callbacks) therefore add nothing.
 *  - Pauses, buffering and missing metadata stop the clock but keep the play
 *    open; an idle period longer than idleTimeoutMs ends it.
 *  - A different recording in the same app ends the play (TRACK_CHANGE).
 *    The same recording restarting near 0 after nearing its stated end is a
 *    new play (REPEAT). Jumping back to 0 when the end was not near, or when
 *    no duration is known, is a seek and stays one play.
 *  - Each app (package) has its own play, so two apps never merge.
 *
 * Not thread-safe: the Android recorder drives it from one thread.
 */
class PlayTracker(
    private val newId: () -> String,
    private val utcOffsetMin: (wallMs: Long) -> Int,
    private val config: TrackerConfig = TrackerConfig(),
) {
    private val open = linkedMapOf<String, OpenPlay>()
    /** Plays restored after a process death, waiting for proof that the same playback continued. */
    private val pendingResume = mutableSetOf<String>()
    private var recoveredAtElapsedMs: Long? = null

    fun openPlays(): List<OpenPlay> = open.values.toList()

    // ---------------------------------------------------------------- restore

    /**
     * Called once at startup with the plays that were open at the last
     * checkpoint. Plays from an earlier boot end at their last checkpoint;
     * plays from this boot wait for the first observation to decide whether
     * the same playback simply continued while the Companion was not running.
     */
    fun restore(persisted: List<OpenPlay>, bootCount: Int, now: Clock): StepResult {
        var result = StepResult()
        recoveredAtElapsedMs = now.elapsedMs
        for (p in persisted) {
            val rebooted = (bootCount >= 0 && p.bootCount >= 0 && p.bootCount != bootCount) ||
                now.elapsedMs < p.lastElapsedMs
            if (rebooted) {
                result += finish(p, p.lastAudibleElapsedMs, EndReason.DEVICE_RESTART, PlayFlags.END_INFERRED)
            } else if (p.lastState != RawPlaybackState.PLAYING) {
                // Not playing at the checkpoint. Its position cannot have
                // moved, so the checkpoint stays valid however old it is
                // (idle checkpoints are not rewritten just to refresh clocks):
                // only the idle timeout limits it. The end was observed.
                if (now.elapsedMs - idleReference(p) > config.idleTimeoutMs) {
                    result += finish(p, p.lastAudibleElapsedMs, EndReason.PAUSE_TIMEOUT, 0)
                } else {
                    open[p.packageName] = p
                    pendingResume += p.packageName
                }
            } else if (now.elapsedMs - p.lastElapsedMs > config.resumeWindowMs) {
                // Too long since the checkpoint for any resume to be accepted.
                result += finish(p, p.lastAudibleElapsedMs, EndReason.PROCESS_DEATH, PlayFlags.END_INFERRED)
            } else {
                open[p.packageName] = p
                pendingResume += p.packageName
            }
        }
        return result
    }

    // --------------------------------------------------------------- observe

    /**
     * One snapshot of every visible app. Apps missing from the list have no
     * media session any more. Observations from sources that are not being
     * recorded are ignored, and any open play of theirs is discarded.
     */
    fun observe(observations: List<Observation>, now: Clock, records: (String) -> Boolean): StepResult {
        var result = discardUnrecorded(records)
        val seen = observations.filter { o ->
            val src = o.identity?.source ?: open[o.packageName]?.identity?.source
            src == null || records(src)
        }.associateBy { it.packageName }

        for (pkg in (open.keys + seen.keys).toSortedSet()) {
            result += step(pkg, seen[pkg], now)
        }
        pendingResume.clear()
        return result
    }

    /** Periodic checkpoint with no new information from the players. */
    fun tick(now: Clock, records: (String) -> Boolean): StepResult {
        var result = discardUnrecorded(records)
        // A restored play that was never seen again within the window ended
        // when the Companion stopped observing it.
        val recovered = recoveredAtElapsedMs
        if (pendingResume.isNotEmpty() && recovered != null && now.elapsedMs - recovered > config.resumeWindowMs) {
            for (pkg in pendingResume.toList()) {
                val p = open.remove(pkg) ?: continue
                result += finish(p, p.lastAudibleElapsedMs, EndReason.PROCESS_DEATH, PlayFlags.END_INFERRED)
            }
            pendingResume.clear()
        }
        for (pkg in open.keys.toList()) {
            if (pkg in pendingResume) continue
            val p = open[pkg] ?: continue
            val (advanced, ended) = advance(p, now)
            if (ended != null) { open.remove(pkg); result += ended } else open[pkg] = advanced!!
        }
        return result
    }

    /**
     * How long until the tracker needs a tick, or null if nothing will change
     * without a new observation. Event-driven: no tick while nothing is open.
     *  - something PLAYING: the checkpoint interval (durability);
     *  - only idle plays: when the first idle timeout expires;
     *  - restored plays awaiting evidence: when the resume window closes.
     */
    fun nextDeadlineMs(now: Clock): Long? {
        var next: Long? = null
        fun consider(ms: Long) { val d = ms.coerceAtLeast(1_000L); if (next == null || d < next!!) next = d }
        val recovered = recoveredAtElapsedMs
        if (pendingResume.isNotEmpty() && recovered != null) {
            consider(recovered + config.resumeWindowMs + 1_000L - now.elapsedMs)
        }
        for ((pkg, p) in open) {
            if (pkg in pendingResume) continue
            if (p.lastState == RawPlaybackState.PLAYING) consider(config.checkpointMs)
            else consider(idleReference(p) + config.idleTimeoutMs + 1_000L - now.elapsedMs)
        }
        return next
    }

    /** Recording was turned off (or data deleted): open plays are thrown away, not stored. */
    fun discardAll(): Int {
        val n = open.size
        open.clear()
        pendingResume.clear()
        return n
    }

    // -------------------------------------------------------------- internals

    fun discardUnrecorded(records: (String) -> Boolean): StepResult {
        val gone = open.values.filter { !records(it.identity.source) }.map { it.packageName }
        gone.forEach { open.remove(it); pendingResume.remove(it) }
        return StepResult(discarded = gone.size)
    }

    private fun step(pkg: String, o: Observation?, now: Clock): StepResult {
        var result = StepResult()
        var p = open[pkg]

        // After a process death: resume only with positive evidence that the
        // same playback carried on; otherwise end at the last checkpoint.
        if (p != null && pkg in pendingResume) {
            if (resumes(p, o, now)) {
                p = p.copy(flags = p.flags or PlayFlags.RESUMED_AFTER_PROCESS_DEATH)
                if (o!!.state == RawPlaybackState.PAUSED && p.lastState == RawPlaybackState.PLAYING) {
                    // It paused somewhere in the gap: credit only the distance
                    // the position moved, not the whole gap.
                    val last = p.lastPositionMs!!
                    val credit = (o.positionMs!! - last).coerceIn(0, now.elapsedMs - p.lastElapsedMs)
                    val stoppedAt = p.lastElapsedMs + credit
                    p = p.copy(playedMs = p.playedMs + credit, lastState = RawPlaybackState.TRANSITIONAL,
                        lastPositionMs = o.positionMs, maxPositionMs = maxOf(p.maxPositionMs, o.positionMs),
                        lastAudibleElapsedMs = stoppedAt, idleSinceElapsedMs = stoppedAt)
                }
            } else {
                result += finish(p, p.lastAudibleElapsedMs, EndReason.PROCESS_DEATH, PlayFlags.END_INFERRED)
                open.remove(pkg)
                p = null
            }
        }

        // Bring the open play up to now (played time, idle timeout, stale end).
        if (p != null) {
            val (advanced, ended) = advance(p, now)
            if (ended != null) { result += ended; open.remove(pkg); p = null } else p = advanced
        }

        when {
            o == null -> if (p != null) { result += finish(p, p.lastAudibleElapsedMs, EndReason.SESSION_GONE, 0); open.remove(pkg) }

            o.state == RawPlaybackState.STOPPED || o.state == RawPlaybackState.NONE || o.state == RawPlaybackState.ERROR ->
                if (p != null) { result += finish(p, p.lastAudibleElapsedMs, EndReason.STOPPED, 0); open.remove(pkg) }

            o.identity == null || o.state == RawPlaybackState.TRANSITIONAL -> {
                // Buffering, skipping, or playing something unnamed (an ad):
                // the clock stops, the play stays open.
                if (p != null) open[pkg] = idle(p, now, RawPlaybackState.TRANSITIONAL, positionOr(o.positionMs, p))
            }

            else -> {
                val id = o.identity
                val settling = p != null && now.elapsedMs - p.startElapsedMs <= config.settleMs &&
                    PlayFlags.has(p.flags, PlayFlags.RESUMED_AFTER_PROCESS_DEATH).not()
                if (p != null && !ObservationMapper.sameRecording(p.identity, id)) {
                    if (settling) {
                        p = p.copy(identity = id)
                    } else {
                        result += finish(p, p.lastAudibleElapsedMs, EndReason.TRACK_CHANGE, 0)
                        open.remove(pkg)
                        p = null
                    }
                }
                if (p != null && !settling && isRepeat(p, o)) {
                    result += finish(p, p.lastAudibleElapsedMs, EndReason.REPEAT, 0)
                    open.remove(pkg)
                    p = null
                }
                if (p == null) {
                    if (o.state == RawPlaybackState.PLAYING) open[pkg] = start(pkg, id, o, now)
                } else {
                    open[pkg] = update(p, id, o, now, settling)
                }
            }
        }
        return result
    }

    private fun idleReference(p: OpenPlay) = p.idleSinceElapsedMs ?: p.lastElapsedMs

    private fun resumes(p: OpenPlay, o: Observation?, now: Clock): Boolean {
        if (o?.identity == null) return false
        if (!ObservationMapper.sameRecording(p.identity, o.identity)) return false
        if (p.lastState != RawPlaybackState.PLAYING) {
            // Idle at the checkpoint: resume only if still within the idle
            // timeout and the app is at the same position (still paused, or
            // just resumed from it). Nothing was credited while idle.
            if (now.elapsedMs - idleReference(p) > config.idleTimeoutMs) return false
            if (o.state != RawPlaybackState.PLAYING && o.state != RawPlaybackState.PAUSED) return false
            val last = p.lastPositionMs ?: return false
            val pos = o.positionMs ?: return false
            return abs(pos - last) <= config.resumePositionToleranceMs
        }
        if (now.elapsedMs - p.lastElapsedMs > config.resumeWindowMs) return false
        if (o.state != RawPlaybackState.PLAYING && o.state != RawPlaybackState.PAUSED) return false
        val last = p.lastPositionMs ?: return false
        val pos = o.positionMs ?: return false
        val expected = if (p.lastState == RawPlaybackState.PLAYING) last + (now.elapsedMs - p.lastElapsedMs) else last
        // If it was playing, it may have paused somewhere in the gap: the
        // position can be anywhere between the checkpoint and the expectation.
        val low = last - config.resumePositionToleranceMs
        val high = expected + config.resumePositionToleranceMs
        return pos in low..high && (o.state == RawPlaybackState.PAUSED || abs(pos - expected) <= config.resumePositionToleranceMs)
    }

    /**
     * Accumulates played time up to now if the app was playing, and ends the
     * play if it has been idle too long or has run past its stated end with
     * no event. Returns (updated, null) or (null, ended).
     */
    private fun advance(p: OpenPlay, now: Clock): Pair<OpenPlay?, StepResult?> {
        val dt = (now.elapsedMs - p.lastElapsedMs).coerceAtLeast(0)
        var flags = p.flags
        if (abs((now.wallMs - p.lastWallMs) - (now.elapsedMs - p.lastElapsedMs)) > config.clockJumpMs) {
            flags = flags or PlayFlags.CLOCK_ADJUSTED
        }
        if (p.lastState == RawPlaybackState.PLAYING) {
            val dur = p.identity.durationMs
            val pos = p.lastPositionMs
            if (dur != null && pos != null && pos + dt > dur + config.staleGraceMs) {
                // The app never said the track ended. Credit it up to its end,
                // no further, and take back time earlier checkpoints credited
                // past the end while it was still within the grace period.
                val credit = dt - (pos + dt - dur)
                val ended = p.copy(playedMs = (p.playedMs + credit).coerceAtLeast(0), flags = flags,
                    lastAudibleElapsedMs = (p.lastElapsedMs + credit).coerceAtLeast(p.startElapsedMs))
                return null to finish(ended, ended.lastAudibleElapsedMs, EndReason.STALE_NO_END, PlayFlags.END_INFERRED)
            }
            val newPos = pos?.plus(dt)
            return p.copy(
                playedMs = p.playedMs + dt,
                lastElapsedMs = now.elapsedMs, lastWallMs = now.wallMs,
                lastPositionMs = newPos, maxPositionMs = maxOf(p.maxPositionMs, newPos),
                lastAudibleElapsedMs = now.elapsedMs, flags = flags,
            ) to null
        }
        val idleSince = p.idleSinceElapsedMs ?: p.lastElapsedMs
        if (now.elapsedMs - idleSince > config.idleTimeoutMs) {
            return null to finish(p.copy(flags = flags), p.lastAudibleElapsedMs, EndReason.PAUSE_TIMEOUT, 0)
        }
        return p.copy(lastElapsedMs = now.elapsedMs, lastWallMs = now.wallMs, flags = flags) to null
    }

    private fun isRepeat(p: OpenPlay, o: Observation): Boolean {
        val pos = o.positionMs ?: return false
        if (pos >= config.restartPositionMs) return false
        val dur = p.identity.durationMs ?: o.identity?.durationMs ?: return false
        val reached = p.maxPositionMs ?: return false
        return reached >= (dur * config.nearEndFraction).toLong() || reached >= dur - config.nearEndMs
    }

    private fun start(pkg: String, id: TrackIdentity, o: Observation, now: Clock): OpenPlay {
        var flags = identityFlags(id)
        if (o.positionMs != null && o.positionMs > config.joinedPositionMs) flags = flags or PlayFlags.JOINED_IN_PROGRESS
        return OpenPlay(
            clientPlayId = newId(), packageName = pkg, identity = id, bootCount = currentBoot,
            startElapsedMs = now.elapsedMs, startWallMs = now.wallMs, utcOffsetMin = utcOffsetMin(now.wallMs),
            startPositionMs = o.positionMs, playedMs = 0,
            lastElapsedMs = now.elapsedMs, lastWallMs = now.wallMs, lastState = RawPlaybackState.PLAYING,
            lastPositionMs = o.positionMs, maxPositionMs = o.positionMs,
            lastAudibleElapsedMs = now.elapsedMs, idleSinceElapsedMs = null,
            pauseCount = 0, seekCount = 0, flags = flags,
        )
    }

    /** Boot count stamped on new plays; the Android recorder sets it at startup. */
    var currentBoot: Int = -1

    private fun update(p: OpenPlay, id: TrackIdentity, o: Observation, now: Clock, settling: Boolean): OpenPlay {
        if (settling && o.positionMs != null) {
            // Re-anchor: the position the play started at was the previous
            // track's, or a stale anchor. Not a seek.
            val startPos = (o.positionMs - p.playedMs).coerceAtLeast(0)
            var flags = p.flags and PlayFlags.JOINED_IN_PROGRESS.inv()
            if (startPos > config.joinedPositionMs) flags = flags or PlayFlags.JOINED_IN_PROGRESS
            return update(p.copy(startPositionMs = startPos, lastPositionMs = o.positionMs,
                maxPositionMs = o.positionMs, flags = flags), id, o, now, settling = false)
        }
        // p has already been advanced to now, so p.lastPositionMs is where
        // the app should be if nobody touched the scrubber.
        var seeks = p.seekCount
        var flags = p.flags
        val expected = p.lastPositionMs
        if (o.positionMs != null && expected != null && abs(o.positionMs - expected) > config.seekToleranceMs) {
            seeks++
            val knownDuration = (id.durationMs ?: p.identity.durationMs) != null
            if (o.positionMs < config.restartPositionMs && !knownDuration && (p.maxPositionMs ?: 0) >= PlayRules.MIN_TRACK_MS) {
                flags = flags or PlayFlags.AMBIGUOUS_RESTART
            }
        }
        // Same recording, possibly with metadata that arrived late.
        var identity = p.identity
        if (id != p.identity) {
            identity = id.copy(
                artist = id.artist ?: p.identity.artist,
                album = id.album ?: p.identity.album,
                mediaId = id.mediaId ?: p.identity.mediaId,
                durationMs = id.durationMs ?: p.identity.durationMs,
                artistResolved = if (id.artist != null) id.artistResolved else p.identity.artistResolved,
            )
            if (identity != p.identity) flags = flags or PlayFlags.METADATA_UPDATED
        }
        flags = (flags and (PlayFlags.IDENTITY_INCOMPLETE or PlayFlags.ARTIST_UNRESOLVED).inv()) or identityFlags(identity)

        val pos = o.positionMs ?: p.lastPositionMs
        val base = p.copy(identity = identity, seekCount = seeks, flags = flags)
        return when (o.state) {
            RawPlaybackState.PLAYING -> base.copy(
                lastState = RawPlaybackState.PLAYING, lastPositionMs = pos,
                maxPositionMs = maxOf(p.maxPositionMs, pos), idleSinceElapsedMs = null,
                lastElapsedMs = now.elapsedMs, lastWallMs = now.wallMs,
            )
            RawPlaybackState.PAUSED -> {
                val newPause = p.lastState != RawPlaybackState.PAUSED
                idle(base.copy(pauseCount = if (newPause) p.pauseCount + 1 else p.pauseCount), now, RawPlaybackState.PAUSED, pos)
            }
            else -> idle(base, now, RawPlaybackState.TRANSITIONAL, pos)
        }
    }

    private fun idle(p: OpenPlay, now: Clock, state: RawPlaybackState, pos: Long?) = p.copy(
        lastState = state, lastPositionMs = pos, maxPositionMs = maxOf(p.maxPositionMs, pos),
        idleSinceElapsedMs = p.idleSinceElapsedMs ?: now.elapsedMs,
        lastElapsedMs = now.elapsedMs, lastWallMs = now.wallMs,
    )

    private fun positionOr(pos: Long?, p: OpenPlay) = pos ?: p.lastPositionMs

    private fun identityFlags(id: TrackIdentity): Int {
        var f = 0
        if (id.artist == null || id.track == null) f = f or PlayFlags.IDENTITY_INCOMPLETE
        if (!id.artistResolved) f = f or PlayFlags.ARTIST_UNRESOLVED
        return f
    }

    private fun finish(p: OpenPlay, endElapsedMs: Long, reason: EndReason, extraFlags: Int): StepResult {
        if (p.playedMs <= 0) return StepResult(droppedEmpty = 1)
        val flags = p.flags or extraFlags
        val end = endElapsedMs.coerceAtLeast(p.startElapsedMs)
        val q = PlayRules.qualify(p.identity.source, p.playedMs, p.identity.durationMs)
        val play = CompletedPlay(
            clientPlayId = p.clientPlayId, source = p.identity.source, packageName = p.packageName,
            artist = p.identity.artist, track = p.identity.track, album = p.identity.album,
            mediaId = p.identity.mediaId, trackDurationMs = p.identity.durationMs,
            playedMs = p.playedMs,
            startWallMs = p.startWallMs,
            // Derived from the monotonic clock, so a wall-clock jump mid-play
            // cannot make a play end before it started.
            endWallMs = p.startWallMs + (end - p.startElapsedMs),
            utcOffsetMin = p.utcOffsetMin, bootCount = p.bootCount,
            startElapsedMs = p.startElapsedMs, endElapsedMs = end,
            startPositionMs = p.startPositionMs, maxPositionMs = p.maxPositionMs,
            pauseCount = p.pauseCount, seekCount = p.seekCount,
            endReason = reason, flags = flags, qualification = q,
            confidence = PlayRules.confidence(flags),
            countable = PlayRules.countable(p.identity.source, q, flags),
        )
        return StepResult(completed = listOf(play))
    }

    private fun maxOf(a: Long?, b: Long?): Long? = when {
        a == null -> b
        b == null -> a
        else -> kotlin.math.max(a, b)
    }
}
