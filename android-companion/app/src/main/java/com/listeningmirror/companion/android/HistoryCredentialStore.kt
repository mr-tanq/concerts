package com.listeningmirror.companion.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.listeningmirror.companion.logic.sync.DeviceCredential
import com.listeningmirror.companion.logic.sync.SyncCodec
import java.io.File
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * LDE.4b: this phone's history_write credential (device id + token),
 * encrypted with its OWN non-exportable Android Keystore AES/GCM key.
 *
 * Isolated from the relay on purpose: a different file, a different
 * Keystore alias, a different class. The relay's DeviceSecretStore is
 * untouched, and neither credential can be read through the other's code.
 * Stored under noBackupFilesDir (never in a backup or device transfer); a
 * reinstall means pairing again, which is the intended lifecycle.
 */
class HistoryCredentialStore(context: Context) {
    private val file = File(File(context.applicationContext.noBackupFilesDir, "history").apply { mkdirs() }, "device.bin")

    fun isPaired(): Boolean = file.exists()

    fun save(c: DeviceCredential) {
        require(SyncCodec.UUID_RE.matches(c.deviceId) && Regex("^[0-9a-f]{64}$").matches(c.tokenHex))
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = cipher.iv
        val ct = cipher.doFinal("${c.deviceId}\n${c.tokenHex}".toByteArray(Charsets.UTF_8))
        val out = ByteArray(1 + iv.size + ct.size)
        out[0] = iv.size.toByte()
        System.arraycopy(iv, 0, out, 1, iv.size)
        System.arraycopy(ct, 0, out, 1 + iv.size, ct.size)
        AtomicFile.write(file, out)
        synchronized(LOCK) { cached = c }
    }

    /** Null when not paired or unreadable (fail closed: pair again). */
    fun load(): DeviceCredential? {
        synchronized(LOCK) { cached?.let { if (file.exists()) return it } }
        if (!file.exists()) return null
        return try {
            val blob = file.readBytes()
            val ivLen = blob[0].toInt()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob.copyOfRange(1, 1 + ivLen)))
            val parts = String(cipher.doFinal(blob.copyOfRange(1 + ivLen, blob.size)), Charsets.UTF_8).split('\n')
            if (parts.size != 2) null else DeviceCredential(parts[0], parts[1]).also { synchronized(LOCK) { cached = it } }
        } catch (e: Exception) {
            null
        }
    }

    /** Forgets the credential on this phone (the Vault keeps the device until the owner revokes it there). */
    fun clear() {
        synchronized(LOCK) { cached = null }
        file.delete()
        try {
            java.security.KeyStore.getInstance(KEYSTORE).apply { load(null) }.deleteEntry(KEY_ALIAS)
        } catch (e: Exception) { /* a new key is made at the next pairing anyway */ }
    }

    private fun key(): SecretKey {
        val ks = java.security.KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getEntry(KEY_ALIAS, null) as? java.security.KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).apply {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
        }.generateKey()
    }

    private companion object {
        val LOCK = Any()
        var cached: DeviceCredential? = null
        const val KEYSTORE = "AndroidKeyStore"
        /** Not the relay's alias (lm_transport_write_secret). */
        const val KEY_ALIAS = "lm_history_write_token"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}

/** Write-to-temp, fsync, rename: a reader sees the old or the new file, never half of one. */
internal object AtomicFile {
    fun write(target: File, bytes: ByteArray) {
        val tmp = File(target.parentFile, target.name + ".tmp")
        java.io.FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        if (!tmp.renameTo(target)) {
            tmp.delete()
            throw java.io.IOException("rename failed")
        }
    }
}
