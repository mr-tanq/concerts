package com.listeningmirror.companion.logic.sync

import com.listeningmirror.companion.logic.recorder.RecorderExport
import com.listeningmirror.companion.logic.recorder.StoredPlay

/**
 * The upload wire format and the server's answers. Pure (org.json is not
 * available in JVM unit tests), so it is fully tested.
 *
 * The field list is closed and mirrors lde_device_upload's allow-list. Not
 * sent: boot counts, monotonic clock values, positions, pause and seek
 * counts, the Companion's own qualification / confidence / countable
 * verdicts (the Vault recomputes those), device identity, relay credentials.
 */
object SyncCodec {
    /** The fields of one uploaded play, in order. Changing this needs a server change too. */
    val WIRE_FIELDS = listOf(
        "id", "seq", "source", "artist", "track", "album", "media_id", "duration_ms",
        "played_ms", "start_ms", "end_ms", "utc_offset_min", "end_reason", "flags",
    )

    fun encodePlay(s: StoredPlay): String {
        val p = s.play
        val values = listOf<Any?>(
            p.clientPlayId, s.deviceSeq, p.source, p.artist, p.track, p.album, p.mediaId, p.trackDurationMs,
            p.playedMs, p.startWallMs, p.endWallMs, p.utcOffsetMin, p.endReason.name, p.flags,
        )
        return WIRE_FIELDS.zip(values).joinToString(",", "{", "}") { (k, v) -> "\"$k\":" + value(v) }
    }

    fun encodeBatch(plays: List<StoredPlay>): String = plays.joinToString(",", "[", "]") { encodePlay(it) }

    /** The lde_device_upload request body. The token is only ever placed here, never logged. */
    fun uploadRequest(credential: DeviceCredential, playsJson: String): String =
        "{\"p_device\":${RecorderExport.quote(credential.deviceId)},\"p_token\":${RecorderExport.quote(credential.tokenHex)},\"p_plays\":$playsJson}"

    /** The lde_device_pair request body: the code and the token's SHA-256, never the token. */
    fun pairRequest(code: String, tokenSha256Hex: String): String =
        "{\"p_code\":${RecorderExport.quote(code)},\"p_token_sha256\":${RecorderExport.quote(tokenSha256Hex)}}"

    private fun value(v: Any?): String = when (v) {
        null -> "null"
        is String -> RecorderExport.quote(v)
        is Number, is Boolean -> v.toString()
        else -> RecorderExport.quote(v.toString())
    }

    // ------------------------------------------------------------ answers

    /**
     * Classifies an HTTP answer to lde_device_upload. [body] is the raw
     * response body (success or error), or null when none was read.
     */
    fun uploadResult(httpCode: Int, body: String?): UploadResult {
        if (httpCode in 200..299) {
            val acks = parseAcks(body) ?: return UploadResult.Failed(FailureKind.TRANSIENT, "malformed_response")
            return UploadResult.Acked(acks)
        }
        return UploadResult.Failed(classify(errorCode(body)), errorCode(body) ?: "http_$httpCode")
    }

    /** The server's short error code (message "lde_…" or a PostgREST code), or null. */
    fun errorCode(body: String?): String? {
        val o = runCatching { MiniJson.parse(body ?: return null) }.getOrNull() as? Map<*, *> ?: return null
        val message = o["message"] as? String
        if (message != null && Regex("^lde_[a-z_]{1,60}$").matches(message)) return message
        val code = o["code"] as? String
        return if (code != null && Regex("^[A-Z0-9]{1,10}$").matches(code)) code else null
    }

    fun classify(code: String?): FailureKind = when (code) {
        "lde_device_unauthorized" -> FailureKind.UNAUTHORIZED
        "lde_device_ingest_disabled" -> FailureKind.INGEST_DISABLED
        "lde_bad_rows", "lde_bad_chunk_size", "lde_payload_too_large" -> FailureKind.CLIENT_ERROR
        // lde_capacity_stop, lde_rollback_in_progress, PGRST202 (not deployed),
        // timeouts, 5xx, anything unknown: try again later.
        else -> FailureKind.TRANSIENT
    }

    /** Null when the body is not a well-formed acknowledgement list. */
    fun parseAcks(body: String?): List<Ack>? {
        val o = runCatching { MiniJson.parse(body ?: return null) }.getOrNull() as? Map<*, *> ?: return null
        val list = o["acks"] as? List<*> ?: return null
        return list.map { a ->
            val m = a as? Map<*, *> ?: return null
            val index = (m["i"] as? Number)?.toLong() ?: return null
            if (index < 0 || index > Int.MAX_VALUE) return null
            val status = when (m["s"]) {
                "accepted" -> AckStatus.ACCEPTED
                "duplicate" -> AckStatus.DUPLICATE
                "rejected" -> AckStatus.REJECTED
                else -> return null
            }
            Ack(index.toInt(), m["id"] as? String, status, m["c"] as? String)
        }
    }

    /** Pairing answer: the new device id, or the failure code. */
    fun pairResult(httpCode: Int, body: String?): Pair<String?, String?> {
        if (httpCode in 200..299) {
            val o = runCatching { MiniJson.parse(body ?: "") }.getOrNull() as? Map<*, *>
            val id = o?.get("device_id") as? String
            return if (id != null && UUID_RE.matches(id)) id to null else null to "malformed_response"
        }
        return null to (errorCode(body) ?: "http_$httpCode")
    }

    val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

    // ------------------------------------------------------- local state

    fun encodeSettings(s: SyncSettings) = "v1\t${s.enabled}\t${s.disclosureAccepted}\t${s.unmeteredOnly}"

    fun decodeSettings(text: String?): SyncSettings {
        val f = text?.trim()?.split('\t') ?: return SyncSettings()
        if (f.size != 4 || f[0] != "v1") return SyncSettings()   // unreadable: off (fail closed)
        return SyncSettings(f[1] == "true", f[2].toIntOrNull() ?: 0, f[3] == "true")
    }

    fun encodeStatus(s: SyncStatus) = listOf(
        "v1", s.lastAttemptWallMs ?: "", s.lastSuccessWallMs ?: "", s.lastResult ?: "", s.consecutiveFailures,
        s.uploadedTotal, s.duplicateTotal, s.rejectedTotal, s.credentialRejected,
    ).joinToString("\t")

    fun decodeStatus(text: String?): SyncStatus {
        val f = text?.trim('\n')?.split('\t') ?: return SyncStatus()
        if (f.size != 9 || f[0] != "v1") return SyncStatus()
        return SyncStatus(
            f[1].toLongOrNull(), f[2].toLongOrNull(), f[3].ifEmpty { null }, f[4].toIntOrNull() ?: 0,
            f[5].toLongOrNull() ?: 0, f[6].toLongOrNull() ?: 0, f[7].toLongOrNull() ?: 0, f[8] == "true",
        )
    }
}

/** A small, strict JSON reader for the server's answers. Throws on malformed input. */
object MiniJson {
    fun parse(text: String): Any? {
        val p = Parser(text)
        val v = p.value()
        p.ws()
        require(p.i == text.length) { "trailing data" }
        return v
    }

    private class Parser(val s: String) {
        var i = 0
        var depth = 0

        fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }

        fun value(): Any? {
            ws()
            require(i < s.length) { "eof" }
            return when (s[i]) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", null)
                else -> num()
            }
        }

        private fun lit(word: String, v: Any?): Any? {
            require(s.startsWith(word, i)) { "bad literal" }
            i += word.length
            return v
        }

        private fun obj(): Map<String, Any?> {
            require(++depth <= 32) { "too deep" }
            i++
            val m = LinkedHashMap<String, Any?>()
            ws()
            if (s.getOrNull(i) == '}') { i++; depth--; return m }
            while (true) {
                ws()
                require(s.getOrNull(i) == '"') { "key" }
                val k = str()
                ws()
                require(s.getOrNull(i) == ':') { "colon" }
                i++
                m[k] = value()
                ws()
                when (s.getOrNull(i)) {
                    ',' -> i++
                    '}' -> { i++; depth--; return m }
                    else -> throw IllegalArgumentException("object")
                }
            }
        }

        private fun arr(): List<Any?> {
            require(++depth <= 32) { "too deep" }
            i++
            val l = ArrayList<Any?>()
            ws()
            if (s.getOrNull(i) == ']') { i++; depth--; return l }
            while (true) {
                l += value()
                ws()
                when (s.getOrNull(i)) {
                    ',' -> i++
                    ']' -> { i++; depth--; return l }
                    else -> throw IllegalArgumentException("array")
                }
            }
        }

        private fun str(): String {
            i++
            val b = StringBuilder()
            while (true) {
                require(i < s.length) { "unterminated string" }
                val c = s[i++]
                when {
                    c == '"' -> return b.toString()
                    c == '\\' -> {
                        require(i < s.length) { "escape" }
                        when (val e = s[i++]) {
                            '"', '\\', '/' -> b.append(e)
                            'b' -> b.append('\b')
                            'f' -> b.append('\u000C')
                            'n' -> b.append('\n')
                            'r' -> b.append('\r')
                            't' -> b.append('\t')
                            'u' -> {
                                require(i + 4 <= s.length) { "unicode" }
                                b.append(s.substring(i, i + 4).toInt(16).toChar())
                                i += 4
                            }
                            else -> throw IllegalArgumentException("escape")
                        }
                    }
                    c < ' ' -> throw IllegalArgumentException("control character")
                    else -> b.append(c)
                }
            }
        }

        private fun num(): Number {
            val start = i
            if (s.getOrNull(i) == '-') i++
            while (i < s.length && (s[i].isDigit() || s[i] in ".eE+-")) i++
            val t = s.substring(start, i)
            require(t.isNotEmpty() && t != "-") { "number" }
            return t.toLongOrNull() ?: t.toDouble()
        }
    }
}
