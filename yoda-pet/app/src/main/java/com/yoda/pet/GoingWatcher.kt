package com.yoda.pet

import android.content.Context
import com.yoda.pet.logic.Going
import com.yoda.pet.logic.GoingConcert
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.Executors

/**
 * Keeps the Listening Mirror "Going" list (planned.json on GitHub Pages)
 * on the phone: refreshed every 30 minutes with ETag, last copy kept so it
 * also works offline.
 */
class GoingWatcher(context: Context) {
    private val ctx = context.applicationContext
    private val prefs = Prefs(ctx)
    private val io = Executors.newSingleThreadExecutor()

    @Volatile
    var concerts: List<GoingConcert> = prefs.goingJson?.let { runCatching { parse(it) }.getOrNull() } ?: emptyList()
        private set

    fun refresh(done: () -> Unit = {}) {
        if (!prefs.goingAlerts) return
        io.execute {
            runCatching {
                val conn = URL(Going.FEED_URL).openConnection() as HttpURLConnection
                try {
                    conn.connectTimeout = 10_000
                    conn.readTimeout = 20_000
                    prefs.goingEtag?.let { conn.setRequestProperty("If-None-Match", it) }
                    when (val code = conn.responseCode) {
                        304 -> Unit
                        in 200..299 -> {
                            val text = conn.inputStream.bufferedReader().use { it.readText() }
                            concerts = parse(text)
                            prefs.goingJson = text
                            conn.getHeaderField("ETag")?.let { prefs.goingEtag = it }
                        }
                        else -> throw Exception("HTTP $code")
                    }
                } finally {
                    conn.disconnect()
                }
            }.onFailure { YodaLog.add(ctx, "🎟️ Couldn't read the Going list: ${it.message}") }
            done()
        }
    }

    private fun parse(text: String): List<GoingConcert> {
        val arr = JSONObject(text).optJSONArray("concerts") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val date = runCatching { LocalDate.parse(o.optString("date")) }.getOrNull() ?: return@mapNotNull null
            val support = o.optJSONArray("supportingArtists")
            val others = (0 until (support?.length() ?: 0)).mapNotNull { support!!.optString(it).takeIf { s -> s.isNotBlank() } }
            val doors = o.optJSONObject("schedule")?.optJSONObject("doors")?.optString("at")
                ?.takeIf { it.isNotBlank() && it != "null" }?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            GoingConcert(
                id = o.optString("id"),
                artist = o.optString("artist"),
                others = others,
                date = date,
                venue = o.optString("venue").takeIf { it.isNotBlank() && it != "null" },
                city = o.optString("city").takeIf { it.isNotBlank() && it != "null" },
                ticket = o.optJSONObject("practical")?.optBoolean("ticketBought") == true,
                doorsAt = doors,
            )
        }
    }
}
