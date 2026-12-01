package com.yoda.pet.logic

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class MusicStyleTests {
    @Test fun mapsDeezerGenres() {
        assertEquals(MusicStyle.HEADBANG, MusicStyles.fromGenres(listOf("Metal")))
        assertEquals(MusicStyle.HEADBANG, MusicStyles.fromGenres(listOf("Rock", "Metal")))
        assertEquals(MusicStyle.GUITAR, MusicStyles.fromGenres(listOf("Rock")))
        assertEquals(MusicStyle.GUITAR, MusicStyles.fromGenres(listOf("Alternative")))
        assertEquals(MusicStyle.DANCE, MusicStyles.fromGenres(listOf("Pop")))
        assertEquals(MusicStyle.DANCE, MusicStyles.fromGenres(listOf("Rap/Hip Hop")))
        assertEquals(MusicStyle.DANCE, MusicStyles.fromGenres(listOf("Electro")))
        assertEquals(MusicStyle.TANGO, MusicStyles.fromGenres(listOf("Latin Music")))
        assertEquals(MusicStyle.TANGO, MusicStyles.fromGenres(listOf("Reggaeton")))
        assertEquals(MusicStyle.CHILL, MusicStyles.fromGenres(listOf("Jazz")))
        assertEquals(MusicStyle.CHILL, MusicStyles.fromGenres(listOf("Chill Out")))
        assertEquals(MusicStyle.CHILL, MusicStyles.fromGenres(listOf("Reggae")))
        assertEquals(MusicStyle.CHILL, MusicStyles.fromGenres(listOf("Classical")))
        assertEquals(MusicStyle.HEADBANG, MusicStyles.fromGenres(listOf("Pop punk")))
        assertNull(MusicStyles.fromGenres(listOf("Kids")))
        assertNull(MusicStyles.fromGenres(emptyList()))
    }
}
