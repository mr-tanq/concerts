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

    @org.junit.Before fun frames() {
        // Real-ish 60 Hz display so the per-frame loop doesn't spin forever in the simulator.
        org.robolectric.shadows.ShadowChoreographer.setPaused(true)
        org.robolectric.shadows.ShadowChoreographer.setFrameDelay(Duration.ofMillis(16))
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

    private fun touch(o: PetOverlay, action: Int, x: Float, y: Float, down: Long) {
        val root = PetOverlay::class.java.getDeclaredField("root").apply { isAccessible = true }.get(o) as android.view.View
        val e = android.view.MotionEvent.obtain(down, android.os.SystemClock.uptimeMillis(), action, x, y, 0)
        root.dispatchTouchEvent(e)
        e.recycle()
    }

    @Test fun strokingPetsHerAndHoldThenMoveCarriesHer() {
        val o = PetOverlay(ctx)
        o.show()
        run(1000)
        o.dismissBubble()
        // Stroke: finger slides straight away -> petting, and it lasts while the finger moves.
        var t = android.os.SystemClock.uptimeMillis()
        touch(o, android.view.MotionEvent.ACTION_DOWN, 50f, 50f, t)
        for (i in 1..30) { touch(o, android.view.MotionEvent.ACTION_MOVE, 50f + (i % 2) * 60f, 50f, t); run(48) }
        assertTrue(mode(o) == "PET", "stroking should pet, was ${mode(o)}")
        touch(o, android.view.MotionEvent.ACTION_UP, 50f, 50f, t)
        assertTrue(mode(o) == "SIT", "after petting she sits, was ${mode(o)}")

        // Hold still (menu opens), then move -> carried.
        run(500)
        t = android.os.SystemClock.uptimeMillis()
        touch(o, android.view.MotionEvent.ACTION_DOWN, 50f, 50f, t)
        run(800)
        touch(o, android.view.MotionEvent.ACTION_MOVE, 200f, 120f, t)
        assertTrue(mode(o) == "DRAG", "hold then move should carry her, was ${mode(o)}")
        touch(o, android.view.MotionEvent.ACTION_UP, 200f, 120f, t)
        assertTrue(mode(o) != "DRAG", "dropped after lifting the finger")
    }

    @Test fun aFriendsPhoneWithoutListeningMirrorGetsNoneOfItsAlerts() {
        val prefs = Prefs(ctx)
        assertTrue(!prefs.hasListeningMirror, "no Companion installed in this test phone")
        assertTrue(!prefs.concertAlerts && !prefs.goingAlerts, "Listening Mirror alerts must be off by default without the Companion")
    }

    @Test fun aSignInFromTheOldSpotifyAppAsksToConnectAgain() {
        val prefs = Prefs(ctx)
        // Signed in before the move to the "Yoda" Spotify app (no record of which app).
        prefs.spotifyRefresh = "old-refresh-token"
        prefs.spotifyAccess = "old-access-token"
        val sp = SpotifyClient(ctx)
        assertTrue(!sp.isConnected, "old sign-in must not count as connected")
        assertTrue(prefs.spotifyRefresh == null, "old tokens are cleared")
        // A sign-in made with the current app stays connected.
        prefs.spotifyRefresh = "new-refresh-token"
        prefs.spotifyClientUsed = BuildConfig.SPOTIFY_CLIENT_ID
        assertTrue(sp.isConnected, "sign-in with the Yoda Spotify app is kept")
    }
}
