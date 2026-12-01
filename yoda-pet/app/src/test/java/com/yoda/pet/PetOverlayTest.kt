package com.yoda.pet

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import java.time.Duration
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class PetOverlayTest {
    private val ctx: Context = ApplicationProvider.getApplicationContext()

    private fun mode(o: PetOverlay): String =
        PetOverlay::class.java.getDeclaredField("mode").apply { isAccessible = true }.get(o).toString()

    private fun run(ms: Long) {
        var t = 0L
        while (t < ms) { ShadowLooper.idleMainLooper(16, java.util.concurrent.TimeUnit.MILLISECONDS); t += 16 }
    }

    @Test fun throwingTheBallMakesHerFetchAndBringItBack() {
        val o = PetOverlay(ctx)
        o.show()
        run(1000)
        o.throwBall()
        val seen = linkedSetOf(mode(o))
        repeat(600) { run(16); seen += mode(o) }
        println("modes after throw: $seen")
        assertTrue("FETCH" in seen, "should run after the ball: $seen")
        assertTrue("CARRY" in seen, "should bring the ball back: $seen")
    }
}
