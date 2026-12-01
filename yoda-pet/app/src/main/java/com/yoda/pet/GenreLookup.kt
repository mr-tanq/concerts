package com.yoda.pet

import android.content.Context
import com.yoda.pet.logic.MusicStyle
import com.yoda.pet.logic.MusicStyles
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.Executors

/**
 * Finds a song's genre on Deezer (public API, no key) and turns it into a
 * dance style. Remembered per artist, so each artist is looked up once.
 */
class GenreLookup(context: Context) {
    private val ctx = context.applicationContext
    private val sp = ctx.getSharedPreferences("yoda_genres", Context.MODE_PRIVATE)
    private val io = Executors.newSingleThreadExecutor()

    data class Result(val genre: String?, val style: MusicStyle?)

    fun lookup(artist: String, title: String, done: (Result) -> Unit) {
        val key = artist.trim().lowercase()
        if (key.isEmpty()) { done(Result(null, null)); return }
        sp.getString(key, null)?.let { cached ->
            val genre = cached.ifEmpty { null }
            done(Result(genre, genre?.let { MusicStyles.fromGenres(it.split(", ")) }))
            return
        }
        io.execute {
            val genres = runCatching { fetch(artist, title) }.getOrElse {
                YodaLog.add(ctx, "🎶 Couldn't look up the genre: ${it.message}")
                null
            }
            if (genres != null) sp.edit().putString(key, genres.joinToString(", ")).apply()
            val g = genres?.joinToString(", ")?.ifEmpty { null }
            done(Result(g, genres?.let { MusicStyles.fromGenres(it) }))
        }
    }

    /** Genre names of the song's album, or of one of the artist's albums. Empty list = Deezer has none. */
    private fun fetch(artist: String, title: String): List<String> {
        val q = "artist:\"$artist\" track:\"$title\""
        val track = get("https://api.deezer.com/search?limit=1&q=" + enc(q)).optJSONArray("data")?.optJSONObject(0)
        val albumIds = ArrayList<Long>()
        track?.optJSONObject("album")?.optLong("id")?.takeIf { it > 0 }?.let { albumIds += it }
        if (albumIds.isEmpty()) {
            val albums = get("https://api.deezer.com/search/album?limit=3&q=" + enc("artist:\"$artist\"")).optJSONArray("data")
            for (i in 0 until (albums?.length() ?: 0)) albums!!.optJSONObject(i)?.optLong("id")?.takeIf { it > 0 }?.let { albumIds += it }
        }
        for (id in albumIds.take(3)) {
            val g = get("https://api.deezer.com/album/$id").optJSONObject("genres")?.optJSONArray("data") ?: continue
            val names = (0 until g.length()).mapNotNull { g.optJSONObject(it)?.optString("name")?.takeIf { n -> n.isNotBlank() } }
            if (names.isNotEmpty()) return names
        }
        return emptyList()
    }

    private fun get(url: String): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 8_000
            conn.readTimeout = 10_000
            val code = conn.responseCode
            if (code !in 200..299) throw Exception("HTTP $code")
            return JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
        } finally {
            conn.disconnect()
        }
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")
}
