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
        column.addView(label(DISCLOSURE, 12f))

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
        io({ store.loadSettings() }) { s ->
            if (s.enabled) {
                save(s.copy(enabled = false))
            } else {
                AlertDialog.Builder(this)
                    .setTitle("Record listening on this phone?")
                    .setMessage(DISCLOSURE + "\n\nYou can turn this off, export or delete everything at any time.")
                    .setPositiveButton("Turn on") { _, _ ->
                        save(s.copy(enabled = true, disclosureAccepted = RecorderSettings.CURRENT_DISCLOSURE))
                    }
                    .setNegativeButton("Cancel", null)
                    .show()
            }
        }
    }

    private fun save(s: RecorderSettings) {
        io({ store.saveSettings(s) }) {
            ListeningRecorder.current?.reloadSettings()
            refresh()
        }
    }

    private fun refresh() {
        io({ Triple(store.loadSettings(), store.stats(), store.page((store.stats().lastSeq - 10).coerceAtLeast(0), 10)) }) { (s, st, page) ->
            toggle.text = if (s.enabled) "Turn recording off" else "Turn recording on…"
            sources.removeAllViews()
            for (policy in SourcePolicies.ALL) {
                val reviewed = policy.status == PolicyStatus.REVIEWED_LOCAL_PERSONAL
                sources.addView(CheckBox(this).apply {
                    text = if (reviewed) policy.label else "${policy.label} (not reviewed: cannot be recorded)"
                    isEnabled = reviewed && s.enabled
                    isChecked = reviewed && (s.sourceEnabled[policy.source] ?: policy.enabledByDefault)
                    setOnCheckedChangeListener { _, checked ->
                        save(s.copy(sourceEnabled = s.sourceEnabled + (policy.source to checked)))
                    }
                })
            }
            status.text = buildString {
                append("recording       ").append(if (s.enabled) "ON" else "OFF").append('\n')
                append("plays stored    ").append(st.plays).append(" / ").append(store.capacity).append('\n')
                append("countable       ").append(st.countable).append('\n')
                append("in progress     ").append(st.openPlays).append('\n')
                append("first / last    ").append(fmt(st.firstWallMs)).append(" / ").append(fmt(st.lastWallMs)).append('\n')
                append("not stored      ").append(st.droppedEmpty).append(" empty, ").append(st.droppedFull).append(" outbox full\n")
                append("uploaded        never (LDE.4a is local-only)")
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
            .setMessage("Every stored play and every play in progress is removed from this phone. This cannot be undone. Your settings are kept.")
            .setPositiveButton("Delete") { _, _ ->
                val rec = ListeningRecorder.current
                if (rec != null) {
                    rec.deleteAll { runOnUiThread { toastStatus("Deleted."); refresh() } }
                } else {
                    io({ store.deleteAll() }) { toastStatus("Deleted."); refresh() }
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

        const val DISCLOSURE =
            "When on, the Companion keeps a private log of what you play in Spotify, YouTube Music and YouTube on " +
                "this phone: artist, title, album, how long you actually listened, and when. It reads the same media " +
                "information it already shows on the Mirror; it does not listen to audio for this.\n\n" +
                "The log stays on this phone, in storage that is excluded from Android backups. It is not uploaded to " +
                "Listening Mirror or anywhere else. Other media apps and ambient recognitions are not recorded. " +
                "Recording is off until you turn it on."
    }
}
