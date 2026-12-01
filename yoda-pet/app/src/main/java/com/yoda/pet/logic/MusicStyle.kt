package com.yoda.pet.logic

/** How the pet moves to a song. */
enum class MusicStyle { HEADBANG, GUITAR, DANCE, TANGO, CHILL }

object MusicStyles {
    // Checked in this order: a "metal" tag beats a "rock" tag, and so on.
    private val table = listOf(
        MusicStyle.HEADBANG to listOf("metal", "hardcore", "punk", "grind", "thrash", "sludge", "doom", "djent", "deathcore", "screamo"),
        MusicStyle.GUITAR to listOf("rock", "alternative", "indie", "grunge", "blues", "stoner", "shoegaze", "garage", "math"),
        MusicStyle.TANGO to listOf("latin", "tango", "salsa", "flamenco", "bossa", "cumbia", "bachata", "brazil", "samba", "mexican", "mexicano", "reggaeton", "merengue"),
        MusicStyle.DANCE to listOf("dance", "pop", "electro", "house", "techno", "edm", "rap", "hip hop", "hip-hop", "r&b", "rnb", "soul", "funk", "disco", "trap", "drum", "dubstep", "k-pop"),
        MusicStyle.CHILL to listOf("jazz", "chill", "lounge", "ambient", "classical", "folk", "acoustic", "reggae", "lo-fi", "lofi", "singer", "new age", "soundtrack", "film", "piano", "country", "easy listening"),
    )

    /** Style for a list of genre names (e.g. Deezer's "Rock", "Metal"), or null if none fits. */
    fun fromGenres(genres: List<String>): MusicStyle? {
        val all = genres.joinToString(" | ").lowercase()
        if (all.isBlank()) return null
        // "Reggaeton" must not count as "reggae", nor "Pop punk" as just pop: first match in table order wins.
        for ((style, words) in table) {
            if (words.any { w -> Regex("(^|[^a-z])" + Regex.escape(w)).containsMatchIn(all) }) return style
        }
        return null
    }
}
