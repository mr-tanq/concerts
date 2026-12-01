package com.yoda.pet.logic

import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class GoingTests {
    private val zone = ZoneId.of("Europe/Amsterdam")
    private val today = LocalDate.of(2026, 12, 1)
    private fun at(y: Int, m: Int, d: Int, h: Int, min: Int = 0) = ZonedDateTime.of(y, m, d, h, min, 0, 0, zone).toInstant().toEpochMilli()
    private val mono = GoingConcert("m", "MONO", emptyList(), LocalDate.of(2026, 12, 13), "TivoliVredenburg", "Utrecht", true, at(2026, 12, 13, 19))
    private val motor = GoingConcert("x", "Motörhead Tribute", listOf("The Cure"), LocalDate.of(2026, 12, 2), "013", "Tilburg", false, null)
    private val past = GoingConcert("p", "MONO", emptyList(), LocalDate.of(2026, 11, 1), "Paradiso", "Amsterdam", true, null)

    @Test fun matchesHeadlinerOrSupportIgnoringCaseAccentsAndThe() {
        val all = listOf(mono, motor, past)
        assertEquals(mono, Going.match("Mono", all, today))
        assertEquals(motor, Going.match("Cure", all, today))
        assertEquals(motor, Going.match("Someone feat. The Cure", all, today))
        assertEquals(motor, Going.match("MOTORHEAD TRIBUTE", all, today))
        assertNull(Going.match("Metallica", all, today))
        assertNull(Going.match("", all, today))
    }

    @Test fun splitsOnlyOnWholeSeparatorWords() {
        assertEquals(listOf("Within Temptation"), Going.splitArtists("Within Temptation"))
        assertEquals(listOf("A", "B", "C", "D"), Going.splitArtists("A, B & C feat. D"))
        assertEquals(listOf("Exodus"), Going.splitArtists("Exodus"))
    }

    @Test fun describesWhen() {
        assertEquals("in 12 days", Going.whenText(mono, today))
        assertEquals("tomorrow", Going.whenText(motor, today))
        assertEquals("TONIGHT", Going.whenText(mono, LocalDate.of(2026, 12, 13)))
        assertEquals("TivoliVredenburg, Utrecht · Sun 13 Dec", Going.where(mono))
    }

    @Test fun remindsTheEveningBeforeAndTwoHoursBeforeDoorsOnlyWithTicket() {
        val all = listOf(mono, motor)
        assertEquals(emptyList(), Going.reminders(all, at(2026, 12, 12, 17), zone, emptySet()))
        assertEquals(listOf("eve:m"), Going.reminders(all, at(2026, 12, 12, 19), zone, emptySet()).map { it.key })
        val d = Going.reminders(all, at(2026, 12, 13, 17, 30), zone, emptySet())
        assertEquals(listOf("doors:m"), d.map { it.key })
        assertEquals("Doors open at 19:00 (in 1 h 30 min)\nTivoliVredenburg, Utrecht · Sun 13 Dec", d[0].body)
        assertEquals(emptyList(), Going.reminders(all, at(2026, 12, 13, 17, 30), zone, setOf("doors:m")))
        assertEquals(emptyList(), Going.reminders(all, at(2026, 12, 13, 19, 5), zone, emptySet()))
    }
}
