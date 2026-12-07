package com.listeningmirror.companion.transport

import android.content.Context
import java.io.File
import java.util.UUID

/**
 * Per-install device id and publish sequence.
 *
 * Stored under context.noBackupFilesDir DELIBERATELY, not SharedPreferences.
 * Android Auto Backup would otherwise restore a previous install's deviceId
 * and sequence counter onto a fresh install -- resurrecting a stale identity
 * whose high sequence number would then silently reject the new install's
 * own publishes (which correctly restart at 1). Excluding these from backup
 * gives the required lifecycle:
 *
 *     reinstall / cleared data -> new deviceId -> fresh sequence space
 *
 * Sequence allocation is synchronized and writes the file before returning,
 * so two concurrent publishes can never reuse or reorder a sequence value.
 */
class DeviceIdentity(context: Context) {

    private val dir = File(context.noBackupFilesDir, "transport").apply { mkdirs() }
    private val idFile = File(dir, "device_id")
    private val seqFile = File(dir, "sequence")
    private val lock = Any()

    val deviceId: String by lazy {
        synchronized(lock) {
            if (idFile.exists()) {
                idFile.readText().trim().ifEmpty { newDeviceId() }
            } else {
                newDeviceId()
            }
        }
    }

    private fun newDeviceId(): String {
        val id = UUID.randomUUID().toString()
        idFile.writeText(id)
        return id
    }

    /**
     * Allocate the next sequence: strictly increasing, never reused, even
     * across a process restart. Battery: the counter file is written once
     * per [SEQUENCE_BLOCK] publishes (a reserved ceiling), not on every
     * publish; see SequenceReservation. Process-wide, because an old and a
     * new RelayPublisher can briefly overlap on a listener reconnect.
     */
    fun nextSequence(): Long = reservationFor(seqFile).next()

    companion object {
        /** About 33 minutes of 20 s heartbeats per file write. */
        const val SEQUENCE_BLOCK = 100L

        private val reservations = HashMap<String, SequenceReservation>()

        @Synchronized
        private fun reservationFor(seqFile: File): SequenceReservation =
            reservations.getOrPut(seqFile.absolutePath) {
                SequenceReservation(
                    block = SEQUENCE_BLOCK,
                    readCeiling = {
                        if (seqFile.exists()) seqFile.readText().trim().toLongOrNull() ?: 0L else 0L
                    },
                    writeCeiling = { ceiling ->
                        val tmp = File(seqFile.parentFile, "sequence.tmp")
                        tmp.writeText(ceiling.toString())
                        // FAIL CLOSED. renameTo returns false rather than
                        // throwing; ignoring it would hand out numbers whose
                        // ceiling never reached disk, and after a restart the
                        // counter would rewind and reuse them, which the relay
                        // rejects as stale, silently wedging publishing.
                        if (!tmp.renameTo(seqFile)) {
                            tmp.delete()
                            throw java.io.IOException("Could not durably persist sequence ceiling $ceiling")
                        }
                    },
                )
            }
    }
}
