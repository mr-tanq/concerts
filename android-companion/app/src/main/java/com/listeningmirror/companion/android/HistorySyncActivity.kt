package com.listeningmirror.companion.android

import android.app.AlertDialog
import android.graphics.Typeface
import android.os.Bundle
import android.text.InputType
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.listeningmirror.companion.logic.sync.HistorySyncActivation
import com.listeningmirror.companion.logic.sync.ScheduleHealth
import com.listeningmirror.companion.logic.sync.ScheduleResult
import com.listeningmirror.companion.logic.sync.SyncBlock
import com.listeningmirror.companion.logic.sync.SyncDisclosure
import com.listeningmirror.companion.logic.sync.SyncSettings
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * LDE.4b: the owner's controls for uploading recorded plays to the Vault.
 * Not exported. Shows the status (pending plays, plays set aside, last
 * successful upload). In the historySync activation candidate it lists the
 * activation gates instead. While HistorySyncActivation.ACTIVATION_ALLOWED is
 * false (every published build), pairing, turning uploads on and "upload now" are disabled and the
 * screen lists what activation is waiting for. Unpairing is always possible.
 */
class HistorySyncActivity : AppCompatActivity() {
    private lateinit var status: TextView
    private lateinit var pairButton: Button
    private lateinit var toggle: Button
    private lateinit var unmetered: CheckBox
    private lateinit var syncNow: Button
    private lateinit var unpair: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 48) }
        column.addView(label("UPLOAD LISTENING HISTORY TO YOUR VAULT", 13f, mono = true))
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) {
            column.addView(label("NOT ACTIVE YET. Uploading stays off in this version until:\n" +
                HistorySyncActivation.BLOCKERS.joinToString("\n") { "• $it" } +
                "\n\nNothing is uploaded and no upload job is scheduled.", 12f))
        } else {
            column.addView(label("ACTIVATION CANDIDATE BUILD. Uploading can be turned on in this build. " +
                "It is meant to be installed only after every gate below is satisfied:\n" +
                HistorySyncActivation.GATES.joinToString("\n") { "• $it" } +
                "\n\nNothing is uploaded until you pair this phone, accept the notice and turn uploads on, " +
                "and the Vault accepts uploads only while you have enabled them in Listening Mirror Settings. " +
                "Emergency pause: turn uploads off here, or pause ingestion in Settings.", 12f))
        }
        column.addView(label(SyncDisclosure.TEXT, 12f))

        pairButton = Button(this).apply { text = "Pair with a code from the Vault…"; setOnClickListener { askCode() } }
        toggle = Button(this).apply { setOnClickListener { onToggle() } }
        unmetered = CheckBox(this).apply { text = "Upload on Wi-Fi (unmetered networks) only" }
        syncNow = Button(this).apply { text = "Upload now (when battery and network allow)"; setOnClickListener {
            io({ HistorySync.syncNow(this@HistorySyncActivity) }) { r ->
                toast(when (r) {
                    ScheduleResult.SCHEDULED -> "Upload queued: it runs when the battery is not low and the network allows."
                    ScheduleResult.DEFERRED_RUNNING -> "An upload is already running."
                    ScheduleResult.CANCELLED -> "Nothing to upload, or uploads are blocked (see status)."
                    ScheduleResult.UNAVAILABLE -> "The job scheduler is not available."
                    ScheduleResult.FAILED -> "Could not schedule the upload: " + ScheduleHealth.describe(HistorySync.scheduleFailure(this@HistorySyncActivity))
                })
                refresh()
            }
        } }
        unpair = Button(this).apply { text = "Unpair this phone"; setOnClickListener { confirmUnpair() } }
        for (v in listOf(pairButton, toggle, unmetered, syncNow, unpair)) column.addView(v)

        status = label("", 12f, mono = true)
        column.addView(status)
        setContentView(ScrollView(this).apply { addView(column) })
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private data class View(val settings: SyncSettings, val paired: Boolean, val block: SyncBlock?,
                            val pending: Long?, val aside: Long?, val st: com.listeningmirror.companion.logic.sync.SyncStatus,
                            val sched: com.listeningmirror.companion.logic.sync.ScheduleFailure?)

    private fun refresh() {
        io({
            val store = runCatching { SqliteRecorderStore.get(this) }.getOrNull()
            View(HistorySync.settings(this), HistoryCredentialStore(this).isPaired(), HistorySync.block(this),
                store?.let { runCatching { it.pendingCount() }.getOrNull() }, store?.let { runCatching { it.setAsideCount() }.getOrNull() },
                HistorySync.status(this), HistorySync.scheduleFailure(this))
        }) { v ->
            val active = HistorySyncActivation.ACTIVATION_ALLOWED
            pairButton.isEnabled = active && !v.paired
            toggle.isEnabled = active
            toggle.text = if (v.settings.consented) "Turn uploads off" else "Turn uploads on…"
            unmetered.isEnabled = active
            unmetered.setOnCheckedChangeListener(null)
            unmetered.isChecked = v.settings.unmeteredOnly
            unmetered.setOnCheckedChangeListener { _, checked ->
                io({ HistorySync.saveSettings(this, HistorySync.settings(this).copy(unmeteredOnly = checked)) }) { refresh() }
            }
            syncNow.isEnabled = active && v.block == null
            unpair.isEnabled = v.paired
            status.text = buildString {
                append("activation      ").append(if (active) "allowed" else "OFF (this version)").append('\n')
                append("uploads         ").append(if (v.settings.consented) "ON" else "OFF").append('\n')
                append("paired          ").append(if (v.paired) "yes" else "no").append(if (v.st.credentialRejected) " (key refused by the Vault: pair again)" else "").append('\n')
                append("waiting         ").append(v.pending ?: "?").append(" play(s)\n")
                append("not accepted    ").append(v.aside ?: "?").append(" play(s) (kept on the phone, see export)\n")
                append("last success    ").append(fmt(v.st.lastSuccessWallMs)).append('\n')
                append("last attempt    ").append(fmt(v.st.lastAttemptWallMs)).append("  ").append(v.st.lastResult ?: "-").append('\n')
                append("scheduler       ").append(ScheduleHealth.describe(v.sched)).append(v.sched?.let { " at " + fmt(it.atWallMs) } ?: "").append('\n')
                append("uploaded        ").append(v.st.uploadedTotal).append(" (+").append(v.st.duplicateTotal).append(" already there)\n")
                append("blocked by      ").append(v.block?.name?.lowercase() ?: "nothing")
            }
        }
    }

    private fun onToggle() {
        val s = HistorySync.settings(this)
        if (s.consented) {
            io({ HistorySync.saveSettings(this, s.copy(enabled = false)) }) { refresh() }
            return
        }
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return
        AlertDialog.Builder(this)
            .setTitle("Upload recorded plays to your Vault?")
            .setMessage(SyncDisclosure.TEXT + "\n\n" + SyncDisclosure.CONSENT_FOOTER)
            .setPositiveButton("Turn on") { _, _ ->
                io({ HistorySync.saveSettings(this, s.copy(enabled = true, disclosureAccepted = SyncDisclosure.VERSION)) }) { refresh() }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun askCode() {
        if (!HistorySyncActivation.ACTIVATION_ALLOWED) return
        val input = EditText(this).apply { inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS; hint = "XXXXX-XXXXX-XXXXX-XXXXX" }
        AlertDialog.Builder(this)
            .setTitle("Pairing code")
            .setMessage("Create a code in the Vault (valid for 10 minutes, used once) and type it here.")
            .setView(input)
            .setPositiveButton("Pair") { _, _ ->
                val code = input.text.toString()
                io({ HistorySync.pair(this, code) }) { failure ->
                    toast(if (failure == null) "Paired." else "Pairing failed ($failure).")
                    refresh()
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun confirmUnpair() {
        AlertDialog.Builder(this)
            .setTitle("Unpair this phone?")
            .setMessage("Uploads stop and this phone forgets its upload key. Recorded plays stay on the phone. " +
                "To make sure the old key can never be used, also revoke this phone in the Vault.")
            .setPositiveButton("Unpair") { _, _ -> io({ HistorySync.unpair(this) }) { refresh() } }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun toast(msg: String) = android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_LONG).show()

    private fun <T> io(work: () -> T, then: (T) -> Unit = {}) {
        Thread {
            val r = try { Result.success(work()) } catch (e: Exception) { Result.failure(e) }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                r.fold(then) { toast("Error: ${it.javaClass.simpleName}") }
            }
        }.start()
    }

    private fun fmt(ms: Long?) = ms?.let { SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(it)) } ?: "never"

    private fun label(t: String, size: Float, mono: Boolean = false) = TextView(this).apply {
        text = t
        textSize = size
        if (mono) typeface = Typeface.MONOSPACE
        setPadding(0, 16, 0, 16)
    }
}
