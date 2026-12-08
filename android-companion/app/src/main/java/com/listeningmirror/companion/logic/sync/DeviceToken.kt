package com.listeningmirror.companion.logic.sync

import java.security.MessageDigest
import java.security.SecureRandom

/** The history_write token: 256 random bits made on this phone. Only its SHA-256 is sent at pairing. */
object DeviceToken {
    fun generate(random: SecureRandom = SecureRandom()): String {
        val b = ByteArray(32)
        random.nextBytes(b)
        return hex(b)
    }

    /** SHA-256 of the token's 32 raw bytes, as the Vault computes it (sha256(decode(token, 'hex'))). */
    fun sha256Hex(tokenHex: String): String {
        require(Regex("^[0-9a-f]{64}$").matches(tokenHex)) { "bad token" }
        val raw = ByteArray(32) { i -> tokenHex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
        return hex(MessageDigest.getInstance("SHA-256").digest(raw))
    }

    /** What the owner typed, tidied for display; the Vault normalises it again. */
    fun normalizeCode(typed: String): String =
        typed.uppercase().filter { it.isLetterOrDigit() }.map { when (it) { 'O' -> '0'; 'I', 'L' -> '1'; else -> it } }.joinToString("")

    fun looksLikeCode(typed: String): Boolean = Regex("^[0-9A-HJKMNP-TV-Z]{20}$").matches(normalizeCode(typed))

    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it.toInt() and 0xff) }
}
