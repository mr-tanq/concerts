package com.yoda.pet

import android.annotation.SuppressLint
import android.content.Context

/**
 * Which pet is on screen. Images are named "<skin>_<pose>" (koton_walk_1,
 * koton_sit …); any pose a skin doesn't have yet falls back to Yoda's, so a
 * new skin can be added a few animations at a time.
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

    /** True once the skin has at least its own walk cycle. */
    fun isReady(ctx: Context, skin: Skin) = skin.id == BASE || id(ctx, "${skin.id}_walk_1") != 0

    /** Drawable for [pose] in [skin], or Yoda's if this skin doesn't have it. */
    fun drawable(ctx: Context, skin: Skin, pose: String): Int =
        id(ctx, "${skin.id}_$pose").takeIf { it != 0 } ?: id(ctx, "${BASE}_$pose")

    /** <skin>_<name>_1 … _N; Yoda's set if this skin has none. */
    fun sequence(ctx: Context, skin: Skin, name: String): IntArray {
        fun seq(prefix: String) = generateSequence(1) { it + 1 }
            .map { id(ctx, "${prefix}_${name}_$it") }.takeWhile { it != 0 }.toList().toIntArray()
        return seq(skin.id).takeIf { it.isNotEmpty() } ?: seq(BASE)
    }

    @SuppressLint("DiscouragedApi")
    private fun id(ctx: Context, name: String) = ctx.resources.getIdentifier(name, "drawable", ctx.packageName)
}
