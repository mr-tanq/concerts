package com.listeningmirror.companion.logic.recorder

import com.listeningmirror.companion.model.RawPlaybackState

/**
 * Compact text encoding for rows in the local SQLite outbox. Pure so the
 * round trip is unit-tested; the SQLite store only moves strings.
 *
 * Fields are tab-separated; backslash, tab and newline are escaped and a
 * null is "\N". The first field is a version tag so the format can change.
 */
object RecordCodec {
    private const val PLAY_V = "p1"
    private const val OPEN_V = "o1"
    private const val SETTINGS_V = "s1"

    fun encodePlay(p: CompletedPlay): String = join(PLAY_V,
        p.clientPlayId, p.source, p.packageName, p.artist, p.track, p.album, p.mediaId,
        p.trackDurationMs, p.playedMs, p.startWallMs, p.endWallMs, p.utcOffsetMin, p.bootCount,
        p.startElapsedMs, p.endElapsedMs, p.startPositionMs, p.maxPositionMs, p.pauseCount, p.seekCount,
        p.endReason.name, p.flags, p.qualification.name, p.confidence.name, p.countable)

    fun decodePlay(s: String): CompletedPlay {
        val f = split(s, PLAY_V, 24)
        return CompletedPlay(
            clientPlayId = f[0]!!, source = f[1]!!, packageName = f[2]!!,
            artist = f[3], track = f[4], album = f[5], mediaId = f[6],
            trackDurationMs = f[7]?.toLong(), playedMs = f[8]!!.toLong(),
            startWallMs = f[9]!!.toLong(), endWallMs = f[10]!!.toLong(), utcOffsetMin = f[11]!!.toInt(),
            bootCount = f[12]!!.toInt(), startElapsedMs = f[13]!!.toLong(), endElapsedMs = f[14]!!.toLong(),
            startPositionMs = f[15]?.toLong(), maxPositionMs = f[16]?.toLong(),
            pauseCount = f[17]!!.toInt(), seekCount = f[18]!!.toInt(),
            endReason = EndReason.valueOf(f[19]!!), flags = f[20]!!.toInt(),
            qualification = Qualification.valueOf(f[21]!!), confidence = Confidence.valueOf(f[22]!!),
            countable = f[23]!!.toBoolean(),
        )
    }

    fun encodeOpen(p: OpenPlay): String = join(OPEN_V,
        p.clientPlayId, p.packageName,
        p.identity.source, p.identity.packageName, p.identity.artist, p.identity.track, p.identity.album,
        p.identity.mediaId, p.identity.durationMs, p.identity.artistResolved,
        p.bootCount, p.startElapsedMs, p.startWallMs, p.utcOffsetMin, p.startPositionMs, p.playedMs,
        p.lastElapsedMs, p.lastWallMs, p.lastState.name, p.lastPositionMs, p.maxPositionMs,
        p.lastAudibleElapsedMs, p.idleSinceElapsedMs, p.pauseCount, p.seekCount, p.flags)

    fun decodeOpen(s: String): OpenPlay {
        val f = split(s, OPEN_V, 26)
        return OpenPlay(
            clientPlayId = f[0]!!, packageName = f[1]!!,
            identity = TrackIdentity(
                source = f[2]!!, packageName = f[3]!!, artist = f[4], track = f[5], album = f[6],
                mediaId = f[7], durationMs = f[8]?.toLong(), artistResolved = f[9]!!.toBoolean(),
            ),
            bootCount = f[10]!!.toInt(), startElapsedMs = f[11]!!.toLong(), startWallMs = f[12]!!.toLong(),
            utcOffsetMin = f[13]!!.toInt(), startPositionMs = f[14]?.toLong(), playedMs = f[15]!!.toLong(),
            lastElapsedMs = f[16]!!.toLong(), lastWallMs = f[17]!!.toLong(),
            lastState = RawPlaybackState.valueOf(f[18]!!), lastPositionMs = f[19]?.toLong(),
            maxPositionMs = f[20]?.toLong(), lastAudibleElapsedMs = f[21]!!.toLong(),
            idleSinceElapsedMs = f[22]?.toLong(), pauseCount = f[23]!!.toInt(), seekCount = f[24]!!.toInt(),
            flags = f[25]!!.toInt(),
        )
    }

    fun encodeSettings(s: RecorderSettings): String = join(SETTINGS_V,
        s.enabled, s.disclosureAccepted,
        s.sourceEnabled.toSortedMap().entries.joinToString(",") { "${it.key}=${if (it.value) 1 else 0}" })

    /** Unknown or damaged settings fall back to the safe default: recording off. */
    fun decodeSettings(s: String?): RecorderSettings {
        if (s == null) return RecorderSettings()
        return try {
            val f = split(s, SETTINGS_V, 3)
            val sources = f[2].orEmpty().split(',').filter { '=' in it }.associate {
                it.substringBefore('=') to (it.substringAfter('=') == "1")
            }
            RecorderSettings(f[0]!!.toBoolean(), f[1]!!.toInt(), sources)
        } catch (e: RuntimeException) {
            RecorderSettings()
        }
    }

    private fun join(version: String, vararg fields: Any?): String =
        (listOf(version) + fields.map { if (it == null) "\\N" else escape(it.toString()) }).joinToString("\t")

    private fun split(s: String, version: String, n: Int): List<String?> {
        val parts = s.split('\t')
        require(parts.size == n + 1 && parts[0] == version) { "bad record" }
        return parts.drop(1).map { if (it == "\\N") null else unescape(it) }
    }

    private fun escape(s: String) = s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n")

    private fun unescape(s: String): String {
        val b = StringBuilder(s.length)
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c == '\\' && i + 1 < s.length) {
                when (s[i + 1]) {
                    't' -> b.append('\t'); 'n' -> b.append('\n'); '\\' -> b.append('\\')
                    else -> b.append(c).append(s[i + 1])
                }
                i += 2
            } else { b.append(c); i++ }
        }
        return b.toString()
    }
}
