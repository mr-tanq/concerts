package com.yoda.pet.logic

import java.text.Normalizer
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** A concert on the Listening Mirror "Going" list (data/planned.json). */
data class GoingConcert(
    val id: String,
    val artist: String,
    val others: List<String>,
    val date: LocalDate,
    val venue: String?,
    val city: String?,
    val ticket: Boolean,
    val doorsAt: Long?,
)

object Going {
    const val FEED_URL = "https://mr-tanq.github.io/concerts/data/planned.json"

    /** "Motörhead" == "motorhead", "The Cure" == "cure". */
    fun norm(s: String): String {
        val plain = Normalizer.normalize(s.lowercase(Locale.ROOT), Normalizer.Form.NFD).replace(Regex("\\p{M}+"), "")
        return plain.replace(Regex("^the\\s+"), "").replace(Regex("[^a-z0-9]+"), "")
    }

    /** "A, B & C feat. D" → [A, B, C, D] */
    fun splitArtists(s: String): List<String> =
        s.split(Regex("\\s*[,&/]\\s*|\\s+(?:feat\\.?|ft\\.?|featuring|with|x)\\s+", RegexOption.IGNORE_CASE))
            .map { it.trim() }.filter { it.isNotEmpty() }

    /** The soonest upcoming concert by any artist in [playing] (headliner or support), if any. */
    fun match(playing: String, concerts: List<GoingConcert>, today: LocalDate): GoingConcert? {
        val names = splitArtists(playing).map(::norm).filter { it.length >= 2 }.toSet()
        if (names.isEmpty()) return null
        return concerts.filter { !it.date.isBefore(today) }
            .filter { c -> (listOf(c.artist) + c.others).any { norm(it) in names } }
            .minByOrNull { it.date }
    }

    fun whenText(c: GoingConcert, today: LocalDate): String {
        val days = ChronoUnit.DAYS.between(today, c.date)
        return when {
            days == 0L -> "TONIGHT"
            days == 1L -> "tomorrow"
            else -> "in $days days"
        }
    }

    fun where(c: GoingConcert): String {
        val place = listOfNotNull(c.venue, c.city?.takeIf { it != c.venue }).joinToString(", ")
        val day = c.date.format(DateTimeFormatter.ofPattern("EEE d MMM", Locale.ENGLISH))
        return listOf(place, day).filter { it.isNotEmpty() }.joinToString(" · ")
    }

    data class Reminder(val key: String, val title: String, val body: String)

    /**
     * Concert reminders due now, for concerts you have a ticket for:
     * the evening before (from 18:00) and two hours before doors.
     */
    fun reminders(concerts: List<GoingConcert>, now: Long, zone: ZoneId, sent: Set<String>): List<Reminder> {
        val local = Instant.ofEpochMilli(now).atZone(zone)
        val today = local.toLocalDate()
        val out = ArrayList<Reminder>()
        for (c in concerts.filter { it.ticket }) {
            if (c.date == today.plusDays(1) && local.hour >= 18) {
                val key = "eve:${c.id}"
                if (key !in sent) out += Reminder(key, "🎟️ Tomorrow: ${c.artist}!", where(c))
            }
            val doors = c.doorsAt
            if (doors != null && now in (doors - 2 * 3_600_000L) until doors) {
                val key = "doors:${c.id}"
                val mins = ((doors - now) / 60_000).toInt()
                val clock = Instant.ofEpochMilli(doors).atZone(zone).toLocalTime().format(DateTimeFormatter.ofPattern("HH:mm"))
                if (key !in sent) out += Reminder(key, "🤘 ${c.artist} tonight!",
                    "Doors open at $clock (in ${if (mins >= 60) "${mins / 60} h ${mins % 60} min" else "$mins min"})\n${where(c)}")
            }
        }
        return out
    }
}
