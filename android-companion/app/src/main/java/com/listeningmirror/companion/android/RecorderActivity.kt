package com.listeningmirror.companion.android

import android.app.AlertDialog
import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.listeningmirror.companion.logic.recorder.PolicyStatus
import com.listeningmirror.companion.logic.recorder.RecorderDisclosure
import com.listeningmirror.companion.logic.recorder.RecorderExport
import com.listeningmirror.companion.logic.recorder.RecorderSettings
import com.listeningmirror.companion.logic.recorder.SourcePolicies
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * LDE.4a: the owner's controls for local listening recording.
 * Not exported. Every database call runs off the UI thread.
 */
class RecorderActivity : AppCompatActivity() {
    private val store by lazy { SqliteRecorderStore.get(this) }
    private lateinit var status: TextView
    private lateinit var toggle: Button
    private lateinit var sources: LinearLayout
    private lateinit var recent: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = ScrollView(this)
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 48, 32, 48)
        }
        root.addView(column)

        column.addView(label("LOCAL LISTENING RECORDER", 13f, mono = true))
        column.addView(label(RecorderDisclosure.TEXT, 12f))

        toggle = Button(this).apply { setOnClickListener { onToggle() } }
        column.addView(toggle)

        column.addView(label("SOURCES", 13f, mono = true))
        sources = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        column.addView(sources)

        status = label("", 12f, mono = true)
        column.addView(status)

        column.addView(Button(this).apply {
            text = "Export to a file…"
            setOnClickListener { startExport() }
        })
        column.addView(Button(this).apply {
            text = "Delete all recorded listening"
            setOnClickListener { confirmDelete() }
        })

        column.addView(label("RECENT PLAYS (ON THIS PHONE ONLY)", 13f, mono = true))
        recent = label("", 11f, mono = true)
        column.addView(recent)

        setContentView(root)
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun onToggle() {
        io({ store.loadSettings() }, onError = { e ->
            // Stopping must never depend on reading the database.
            AlertDialog.Builder(this)
                .setTitle("Recorder storage cannot be read (${e.javaClass.simpleName})")
                .setMessage("Turn recording off anyway? Recording stops at once; the setting is saved when storage works again.")
                .setPositiveButton("Turn off") { _, _ -> save(RecorderSettings(enabled = false)) }
                .setNegativeButton("Cancel", null)
                .show()
        }) { s ->
            if (recording(s)) {
                save(s.copy(enabled = false))
            } else {
                AlertDialog.Builder(this)
                    .setTitle(if (s.enabled) "The recording notice has changed" else "Record listening on this phone?")
                    .setMessage(RecorderDisclosure.TEXT + "\n\n" + RecorderDisclosure.CONSENT_FOOTER)
                    .setPositiveButton("Turn on") { _, _ ->
                        save(s.copy(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE))
                    }
                    .setNegativeButton("Cancel", null)
                    .show()
            }
        }
    }

    /** On only if the owner accepted the current notice. */
    private fun recording(s: RecorderSettings) = s.enabled && s.disclosureAccepted >= RecorderSettings.CURRENT_DISCLOSURE

    /**
     * Settings go through the running recorder, on its thread, behind any
     * queued observations. Turning something off takes effect there even
     * if the database write fails (it is retried); turning on needs the write.
     */
    private fun save(s: RecorderSettings) {
        val queued = ListeningRecorder.current?.updateSettings(s) { saved ->
            runOnUiThread {
                if (!saved) toastStatus(if (recording(s)) "Could not save; recording was not turned on." else "Applied, but not saved yet; the recorder keeps retrying.")
                refresh()
            }
        } ?: false
        if (!queued) io({ store.saveSettings(s) }, onError = { toastStatus("Could not save settings: ${it.javaClass.simpleName}"); refresh() }) { refresh() }
    }

    private fun refresh() {
        io({ Triple(store.loadSettings(), store.stats(), store.page((store.stats().lastSeq - 10).coerceAtLeast(0), 10)) }) { (s, st, page) ->
            toggle.text = when {
                recording(s) -> "Turn recording off"
                s.enabled -> "Review the updated notice…"
                else -> "Turn recording on…"
            }
            sources.removeAllViews()
            for (policy in SourcePolicies.ALL) {
                val reviewed = policy.status == PolicyStatus.REVIEWED_LOCAL_PERSONAL
                sources.addView(CheckBox(this).apply {
                    text = if (reviewed) policy.label else "${policy.label} (not reviewed: cannot be recorded)"
                    isEnabled = reviewed && recording(s)
                    isChecked = reviewed && (s.sourceEnabled[policy.source] ?: policy.enabledByDefault)
                    setOnCheckedChangeListener { _, checked ->
                        save(s.copy(sourceEnabled = s.sourceEnabled + (policy.source to checked)))
                    }
                })
            }
            status.text = buildString {
                append("recording       ").append(if (recording(s)) "ON" else "OFF").append('\n')
                append("plays stored    ").append(st.plays).append(" / ").append(store.capacity).append('\n')
                append("countable       ").append(st.countable).append('\n')
                append("in progress     ").append(st.openPlays).append('\n')
                append("first / last    ").append(fmt(st.firstWallMs)).append(" / ").append(fmt(st.lastWallMs)).append('\n')
                append("not stored      ").append(st.droppedEmpty).append(" empty, ").append(st.droppedFull).append(" outbox full\n")
                append("uploaded        never (LDE.4a is local-only)")
                ListeningRecorder.current?.health?.let { h ->
                    if (h.consecutiveFailures > 0 || h.pendingPlays > 0 || h.deletePending || h.settingsUnsaved) {
                        append("\nstorage         FAILING (${h.lastFailure}); retrying (30 s, backing off to 15 min)")
                        append("\n  waiting       ${h.pendingPlays} play(s)")
                        if (h.deletePending) append(", delete")
                        if (h.settingsUnsaved) append(", settings")
                    }
                    if (h.lostUnpersisted > 0) append("\n  lost          ${h.lostUnpersisted} play(s) (storage failed too long)")
                }
                // Battery benchmark (COMPANION_BATTERY.md): work done since the service started.
                ListeningRecorder.current?.counters?.let { c ->
                    append("\nwork            ${c.observations} events, ${c.ticks} wake-ups, ${c.commits} writes, ${c.commitsSkipped} skipped")
                }
            }
            recent.text = if (page.isEmpty()) "(none)" else page.reversed().joinToString("\n\n") { sp ->
                val p = sp.play
                "${fmt(p.startWallMs)}  ${p.artist ?: "?"} — ${p.track ?: "?"}\n" +
                    "  played ${p.playedMs / 1000}s of ${p.trackDurationMs?.let { "${it / 1000}s" } ?: "unknown"}" +
                    " · ${p.qualification.name.lowercase()} · ${p.confidence.name.lowercase()}" +
                    " · ${p.endReason.name.lowercase()}" + if (p.countable) " · counts" else ""
            }
        }
    }

    // ---------------------------------------------------------------- export

    private fun startExport() {
        val day = SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(Date())
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/octet-stream"
            putExtra(Intent.EXTRA_TITLE, "lde-listening-$day.jsonl")
        }
        @Suppress("DEPRECATION")
        startActivityForResult(intent, REQ_EXPORT)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val uri = data?.data
        if (requestCode != REQ_EXPORT || resultCode != RESULT_OK || uri == null) return
        io({
            contentResolver.openOutputStream(uri, "wt")!!.bufferedWriter(Charsets.UTF_8).use { w ->
                RecorderExport.writeAll(store, System.currentTimeMillis(), w)
            }
        }, onError = { toastStatus("Export failed: ${it.javaClass.simpleName}") }) { n ->
            toastStatus("Exported $n play(s) to the file you chose.")
        }
    }

    // ---------------------------------------------------------------- delete

    private fun confirmDelete() {
        AlertDialog.Builder(this)
            .setTitle("Delete all recorded listening?")
            .setMessage("Every stored play and every play in progress is removed from this phone. This cannot be undone. Your settings are kept." +
                if (HistoryCredentialStore(this).isPaired()) " Plays already uploaded to your Vault are not affected: delete them in the Vault." else "")
            .setPositiveButton("Delete") { _, _ ->
                val queued = ListeningRecorder.current?.deleteAll { ok ->
                    runOnUiThread {
                        toastStatus(if (ok) "Deleted." else "Plays in progress were discarded, but the stored history could not be deleted yet. The recorder retries before writing anything else.")
                        refresh()
                    }
                } ?: false
                if (!queued) {
                    io({ store.deleteAll() }, onError = { toastStatus("Delete failed: ${it.javaClass.simpleName}. Nothing was deleted; try again.") }) {
                        toastStatus("Deleted."); refresh()
                    }
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    // --------------------------------------------------------------- helpers

    private fun toastStatus(msg: String) {
        android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_LONG).show()
    }

    private fun <T> io(work: () -> T, onError: (Exception) -> Unit = { toastStatus("Recorder error: ${it.javaClass.simpleName}") }, then: (T) -> Unit) {
        Thread {
            val result = try { Result.success(work()) } catch (e: Exception) { Result.failure(e) }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.fold(then) { onError(it as Exception) }
            }
        }.start()
    }

    private fun fmt(ms: Long?) = ms?.let { SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(it)) } ?: "—"

    private fun label(t: String, size: Float, mono: Boolean = false) = TextView(this).apply {
        text = t
        textSize = size
        if (mono) typeface = Typeface.MONOSPACE
        setPadding(0, 16, 0, 16)
    }

    companion object {
        private const val REQ_EXPORT = 4001
    }
}
