package com.yoda.pet

import android.annotation.SuppressLint
import android.content.Context
import java.time.LocalDate

/**
 * Which pet is on screen. Images are named "<skin>_<pose>" (koton_walk_1,
 * koton_sit …); any pose a skin doesn't have yet falls back to Yoda's, so a
 * new skin can be added a few animations at a time.
 *
 * In the Christmas season "<skin>_xmas_<pose>" (Santa hat) is used first
 * where it exists.
 */
object Skins {
    /** [he]/[him]/[his] are the pronouns the app's texts use for this pet. */
    data class Skin(val id: String, val name: String, val he: String, val him: String, val his: String)

    val ALL = listOf(
        Skin("yoda", "Yoda", "she", "her", "her"),
        Skin("koton", "Koton", "he", "him", "his"),
    )
    private const val BASE = "yoda"

    fun current(ctx: Context): Skin = ALL.firstOrNull { it.id == Prefs(ctx).skin } ?: ALL[0]

    /** The other pet, for "both pets on screen". */
    fun other(ctx: Context): Skin = ALL.firstOrNull { it.id != current(ctx).id } ?: ALL[0]

    /** True once the skin has at least its own walk cycle. */
    fun isReady(ctx: Context, skin: Skin) = skin.id == BASE || id(ctx, "${skin.id}_walk_1") != 0

    /** 1 Dec – 6 Jan, unless turned off. */
    fun christmas(ctx: Context): Boolean {
        if (!Prefs(ctx).seasonal) return false
        val d = LocalDate.now()
        return d.monthValue == 12 || (d.monthValue == 1 && d.dayOfMonth <= 6)
    }

    private fun prefixes(ctx: Context, skin: Skin): List<String> {
        val own = if (christmas(ctx)) listOf("${skin.id}_xmas", skin.id) else listOf(skin.id)
        val base = if (christmas(ctx)) listOf("${BASE}_xmas", BASE) else listOf(BASE)
        return (own + base).distinct()
    }

    /** Drawable for [pose] in [skin], or Yoda's if this skin doesn't have it. */
    fun drawable(ctx: Context, skin: Skin, pose: String): Int =
        prefixes(ctx, skin).asSequence().map { id(ctx, "${it}_$pose") }.firstOrNull { it != 0 } ?: 0

    /** <skin>_<name>_1 … _N; Yoda's set if this skin has none. Empty if nobody has it. */
    fun sequence(ctx: Context, skin: Skin, name: String): IntArray =
        prefixes(ctx, skin).asSequence().map { seq(ctx, it, name) }.firstOrNull { it.isNotEmpty() } ?: IntArray(0)

    /**
     * Only this skin's own frames (no borrowing from the other pet) — for
     * extras like the ball or the sock, where borrowing would show the
     * wrong dog. Empty if this skin doesn't have them yet.
     */
    fun own(ctx: Context, skin: Skin, name: String): IntArray {
        val mine = if (christmas(ctx)) listOf("${skin.id}_xmas", skin.id) else listOf(skin.id)
        return mine.asSequence().map { seq(ctx, it, name) }.firstOrNull { it.isNotEmpty() } ?: IntArray(0)
    }

    private fun seq(ctx: Context, prefix: String, name: String) = generateSequence(1) { it + 1 }
        .map { id(ctx, "${prefix}_${name}_$it") }.takeWhile { it != 0 }.toList().toIntArray()

    @SuppressLint("DiscouragedApi")
    private fun id(ctx: Context, name: String) = ctx.resources.getIdentifier(name, "drawable", ctx.packageName)
}
