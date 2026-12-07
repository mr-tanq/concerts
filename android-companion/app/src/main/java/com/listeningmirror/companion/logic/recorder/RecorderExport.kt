package com.listeningmirror.companion.logic.recorder

/**
 * Local export: JSON Lines, one header line then one line per play.
 *
 * The owner chooses where the file goes (Android's document picker); the
 * Companion never sends it anywhere. Only the fields listed here are
 * written: no device identity, no relay credentials, no raw session dumps.
 * Written by hand (no org.json) so the exact output is unit-tested.
 */
object RecorderExport {
    const val FORMAT = "lde-companion-export"
    const val VERSION = 1

    fun header(exportedAtWallMs: Long, stats: RecorderStats): String = obj(
        "format" to FORMAT,
        "version" to VERSION,
        "exported_at_ms" to exportedAtWallMs,
        "plays" to stats.plays,
        "dropped_full" to stats.droppedFull,
        "dropped_empty" to stats.droppedEmpty,
        "note" to "played_ms is observed playing time; track_duration_ms is the duration the app stated, or null.",
    )

    fun line(s: StoredPlay): String {
        val p = s.play
        return obj(
            "device_seq" to s.deviceSeq,
            "client_play_id" to p.clientPlayId,
            "source" to p.source,
            "package" to p.packageName,
            "artist" to p.artist,
            "track" to p.track,
            "album" to p.album,
            "media_id" to p.mediaId,
            "track_duration_ms" to p.trackDurationMs,
            "played_ms" to p.playedMs,
            "start_ms" to p.startWallMs,
            "end_ms" to p.endWallMs,
            "utc_offset_min" to p.utcOffsetMin,
            "start_position_ms" to p.startPositionMs,
            "max_position_ms" to p.maxPositionMs,
            "pause_count" to p.pauseCount,
            "seek_count" to p.seekCount,
            "end_reason" to p.endReason.name.lowercase(),
            "flags" to flagNames(p.flags),
            "qualification" to p.qualification.name.lowercase(),
            "confidence" to p.confidence.name.lowercase(),
            "countable" to p.countable,
        )
    }

    /** Writes the whole outbox, paging so memory stays flat. Returns the number of plays written. */
    fun writeAll(store: RecorderStore, exportedAtWallMs: Long, out: Appendable, pageSize: Int = 500): Long {
        out.append(header(exportedAtWallMs, store.stats())).append('\n')
        var after = 0L
        var n = 0L
        while (true) {
            val page = store.page(after, pageSize)
            if (page.isEmpty()) break
            for (s in page) { out.append(line(s)).append('\n'); n++ }
            after = page.last().deviceSeq
        }
        return n
    }

    fun flagNames(flags: Int): List<String> = listOf(
        PlayFlags.JOINED_IN_PROGRESS to "joined_in_progress",
        PlayFlags.RESUMED_AFTER_PROCESS_DEATH to "resumed_after_process_death",
        PlayFlags.END_INFERRED to "end_inferred",
        PlayFlags.IDENTITY_INCOMPLETE to "identity_incomplete",
        PlayFlags.AMBIGUOUS_RESTART to "ambiguous_restart",
        PlayFlags.METADATA_UPDATED to "metadata_updated",
        PlayFlags.CLOCK_ADJUSTED to "clock_adjusted",
        PlayFlags.ARTIST_UNRESOLVED to "artist_unresolved",
    ).filter { PlayFlags.has(flags, it.first) }.map { it.second }

    private fun obj(vararg fields: Pair<String, Any?>): String =
        fields.joinToString(",", "{", "}") { (k, v) -> quote(k) + ":" + value(v) }

    private fun value(v: Any?): String = when (v) {
        null -> "null"
        is String -> quote(v)
        is Boolean, is Int, is Long -> v.toString()
        is List<*> -> v.joinToString(",", "[", "]") { value(it) }
        else -> quote(v.toString())
    }

    fun quote(s: String): String {
        val b = StringBuilder(s.length + 2).append('"')
        for (c in s) {
            when {
                c == '"' -> b.append("\\\"")
                c == '\\' -> b.append("\\\\")
                c == '\n' -> b.append("\\n")
                c == '\r' -> b.append("\\r")
                c == '\t' -> b.append("\\t")
                // Control characters, and U+2028/2029 which break some JS readers.
                c < ' ' || c == ' ' || c == ' ' -> b.append("\\u").append(String.format("%04x", c.code))
                else -> b.append(c)
            }
        }
        return b.append('"').toString()
    }
}
