package com.yoda.pet

import android.annotation.SuppressLint
import android.app.ActivityOptions
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.TypedValue
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.view.Choreographer
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.yoda.pet.logic.Perimeter
import kotlin.math.PI
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.random.Random

/**
 * Yoda herself: a small window that walks around the edges of the screen
 * on top of other apps (or just along the bottom), can be picked up and
 * dropped with a finger, plus a speech-bubble window that floats next to her.
 */
class PetOverlay(
    private val ctx: Context,
    skinOverride: Skins.Skin? = null,
    /** The main pet gets the alerts; a second pet (both-pets mode) just plays along. */
    val primary: Boolean = true,
) : SensorEventListener {

    private enum class Mode {
        WALK, STAND, SIT, SLEEP, JUMP, TALK, DRAG, DANCE, SCRATCH, YAWN,
        PLAY, RUN, FETCH, CARRY, PET, EAT, DIZZY, TIRED, PEEK, SOCK, TAIL, GUITAR,
        BEAT, TANGO, CHILL,
    }

    /** Modes that are "moving to the music". */
    private val musicModes = setOf(Mode.DANCE, Mode.GUITAR, Mode.BEAT, Mode.TANGO, Mode.CHILL)

    private val wm = ctx.getSystemService(WindowManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val prefs = Prefs(ctx)
    private val spotify = SpotifyClient(ctx)
    private val density = ctx.resources.displayMetrics.density
    private fun dp(v: Float) = (v * density).roundToInt()
    private fun dp(v: Int) = dp(v.toFloat())

    // All sprites share one scale: walk frames are 260 px tall in the source art.
    private val scale = dp(prefs.petSizeDp) / 260f
    // Square window: the same box fits every edge, so corners join up without a jump
    // and she can turn smoothly in place.
    private val winW = (300 * scale).roundToInt()
    private val winH = winW
    private val jumpHeight = dp(prefs.petSizeDp * 0.9f)
    private val speed = dp(prefs.petSizeDp * 0.42f).toFloat() // px per second
    private val touchSlop = ViewConfiguration.get(ctx).scaledTouchSlop

    private val skin = skinOverride ?: Skins.current(ctx)
    val skinName: String get() = skin.name
    /** <skin>_walk_1 … _N — however many frames the art has (4, 8, 12 …). */
    private val walkFrames: IntArray = Skins.sequence(ctx, skin, "walk")
    /** Distance covered by one full walk cycle, so feet don't slide. */
    private val strideLength = winW * 1.0f // one full 8-frame gait cycle
    private var walked = 0f
    private val choreographer = Choreographer.getInstance()
    private fun frames(name: String) = Skins.sequence(ctx, skin, name)
    private val idleFrames = frames("idle")
    private val headbangFrames = frames("headbang")
    private val jumpFrames = frames("jump")
    private val sleepFrames = frames("sleep")
    private val yawnFrames = frames("yawn")
    private val scratchFrames = frames("scratch")
    private val dangleFrames = frames("dangle")

    /** Loops [f] at [ms] per frame. */
    private fun loop(f: IntArray, now: Long, ms: Long) = f[((now / ms) % f.size).toInt()]
    private val mailFrames = frames("mail")
    private val barkFrames = frames("bark")
    private val sitSprite = Skins.drawable(ctx, skin, "sit")

    // Extras: only this pet's own art (null until its pictures are added; each has a fallback).
    private fun extra(name: String) = Skins.own(ctx, skin, name).takeIf { it.isNotEmpty() }
    private val playFrames = extra("play")
    private val runFrames = extra("run")
    private val runBallFrames = extra("runball")
    private val petFrames = extra("pet")
    private val eatFrames = extra("eat")
    private val dizzyFrames = extra("dizzy")
    private val tiredFrames = extra("tired")
    private val peekFrames = extra("peek")
    private val sockFrames = extra("sock")
    private val tailFrames = extra("tail")
    private val guitarFrames = extra("guitar")
    private val beatFrames = extra("dance")
    private val tangoFrames = extra("tango")
    private val chillFrames = extra("chill")

    /** Style of the song playing now (from its genre), and the genre to show in the bubble. */
    private var musicStyle: com.yoda.pet.logic.MusicStyle? = null
    private var musicGenre: String? = null

    fun setMusicStyle(style: com.yoda.pet.logic.MusicStyle?, genre: String?) {
        musicStyle = style
        musicGenre = genre
        if (mode in musicModes) setMode(musicMode())
    }

    // Set by the service.
    /** 00:00–07:00: slower, sleepier. */
    var night = false
    /** A meeting is going on: sit quietly, no mischief. */
    var calm = false
    var charging = false
    var batteryLow = false
    /** Called (main pet only) when a new song starts playing on the phone. */
    var onSong: ((NowPlaying.Song) -> Unit)? = null
    /** Extra line for the "Now playing" bubble, e.g. "🎟️ You're seeing them in 12 days". */
    var goingLine: ((String) -> String?)? = null
    private var lastSongKey: String? = null

    // While a bubble is up she can play a short animation (envelope, barking).
    private var talkFrames: IntArray? = null
    private var talkFrameMs = 200L
    private var talkAnimUntil = 0L

    // Dancing when music plays on the phone.
    private var musicPlaying = false
    private var nextMusicCheck = 0L
    private val drawables = HashMap<Int, Drawable>()

    /** Draws the current sprite, turned so her feet face the edge she walks on. */
    private inner class PetView : View(ctx) {
        var sprite: Drawable? = null
        var rotationDeg = 0f
        var wobble = 0f
        var flip = false

        override fun onDraw(c: Canvas) {
            val d = sprite ?: return
            // Same scale for every pose; a pose wider/taller than the window (long play bow,
            // stretched-out nap, dizzy stars) is shrunk just enough to fit instead of being cut off.
            val fit = minOf(1f, winW / (d.intrinsicWidth * scale), winH / (d.intrinsicHeight * scale))
            val dw = d.intrinsicWidth * scale * fit
            val dh = d.intrinsicHeight * scale * fit
            c.save()
            c.translate(width / 2f, height / 2f)
            c.rotate(rotationDeg + wobble)
            if (flip) c.scale(-1f, 1f)
            // In the art's own frame the window is winW x winH; feet on its bottom line.
            d.setBounds((-dw / 2).roundToInt(), (winH / 2f - dh).roundToInt(), (dw / 2).roundToInt(), (winH / 2f).roundToInt())
            d.draw(c)
            c.restore()
        }
    }

    private val root = PetView()
    private val petParams = WindowManager.LayoutParams(
        winW, winH,
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.START
        title = "Yoda"
        if (Build.VERSION.SDK_INT >= 30) fitInsetsTypes = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
    }

    private var attached = false
    private var running = false
    private var mode = Mode.WALK
    private var modeUntil = 0L
    private var pos = 0f              // position along the path
    private var dir = 1               // +1 counter-clockwise (right along the bottom), -1 the other way
    private var pose: Perimeter.Pose? = null
    private var targetRotation = 0f
    private var lastFrameNanos = 0L
    private var jumpStart = 0L
    private var modeStart = 0L
    private var lastInteraction = SystemClock.uptimeMillis()

    // Dragging
    private var downX = 0f
    private var downY = 0f
    private var frameOffX = 0
    private var frameOffY = 0
    private var dragX = 0f
    private var dragY = 0f

    // Speech bubble
    private var bubble: View? = null
    private var bubbleParams: WindowManager.LayoutParams? = null
    private var bubbleDismissOnOutside = true
    private val hideBubble = Runnable { dismissBubble() }

    init {
        attachGestures()
    }

    // ---------------------------------------------------------------- lifecycle

    fun show() {
        if (attached) return
        pos = Random.nextFloat() * (areaWidth() - winW).coerceAtLeast(1) // start somewhere on the bottom
        applyPose(path().pose(pos), 0, 0)
        wm.addView(root, petParams)
        attached = true
        setMode(Mode.WALK)
        resume()
        if (primary) {
            PetBus.overlay = this
            main.postDelayed({ say("Woof! I'm ${skin.name} 🐾", "Tap: what's playing · Double-tap: a favourite song · Stroke me for pets · Hold: menu · Hold & move: carry me", autoHideMs = 6000) }, 800)
        }
    }

    fun hide() {
        pause()
        dismissBubble()
        removeBall()
        if (attached) runCatching { wm.removeView(root) }
        attached = false
        if (PetBus.overlay === this) PetBus.overlay = null
    }

    fun pause() {
        running = false
        choreographer.removeFrameCallback(frame)
        runCatching { sensors?.unregisterListener(this) }
    }

    fun resume() {
        if (!attached || running) return
        running = true
        lastFrameNanos = 0L
        choreographer.postFrameCallback(frame)
        sensors?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)?.let { sensors.registerListener(this, it, SensorManager.SENSOR_DELAY_UI) }
    }

    fun onScreenSizeChanged() {
        pos = path().normalize(pos)
        positionBubble()
    }

    // ---------------------------------------------------------------- geometry

    /** The overlay frame: the screen minus status/navigation bars and camera cutout. */
    private fun areaWidth(): Int = areaSize().first
    private fun areaHeight(): Int = areaSize().second

    private fun areaSize(): Pair<Int, Int> {
        if (Build.VERSION.SDK_INT >= 30) {
            val m = wm.currentWindowMetrics
            val i = m.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            return (m.bounds.width() - i.left - i.right) to (m.bounds.height() - i.top - i.bottom)
        }
        val dm = ctx.resources.displayMetrics
        val sbId = ctx.resources.getIdentifier("status_bar_height", "dimen", "android")
        val sb = if (sbId > 0) ctx.resources.getDimensionPixelSize(sbId) else 0
        return dm.widthPixels to (dm.heightPixels - sb)
    }

    private fun path(): Perimeter {
        val (w, h) = areaSize()
        return Perimeter(w, h, winW, winH, prefs.wholeScreen)
    }

    private fun applyPose(p: Perimeter.Pose, offX: Int, offY: Int) {
        val sizeChanged = petParams.width != p.winW || petParams.height != p.winH
        val nx = p.x + offX
        val ny = p.y + offY
        if (sizeChanged || nx != petParams.x || ny != petParams.y) {
            petParams.width = p.winW
            petParams.height = p.winH
            petParams.x = nx
            petParams.y = ny
            if (attached) wm.updateViewLayout(root, petParams)
        }
        targetRotation = p.rotation.toFloat()
        pose = p
    }

    // ---------------------------------------------------------------- animation

    /** Runs once per screen refresh (60/90/120 Hz), so movement stays smooth. */
    private val frame = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (!running) return
            val dt = if (lastFrameNanos == 0L) 0f else ((frameTimeNanos - lastFrameNanos) / 1e9f).coerceIn(0f, 0.1f)
            lastFrameNanos = frameTimeNanos
            step(dt)
            choreographer.postFrameCallback(this)
        }
    }

    private fun step(dt: Float) {
        val now = SystemClock.uptimeMillis()
        if (mode == Mode.DRAG) { setSprite(loop(dangleFrames, now, 170), false); return }
        val side = dir < 0 // the art faces right; flip when walking the other way
        val since = now - modeStart

        val path = path()
        var offX = 0
        var offY = 0
        var wobble = 0f

        when (mode) {
            Mode.WALK -> { moveAlong(path, speed * pace(), dt); strideSprite(walkFrames, strideLength) }
            Mode.RUN -> { moveAlong(path, speed * 2.4f, dt); runSprite(runFrames) }
            Mode.FETCH -> {
                val delta = shortest(path, fetchTarget - pos)
                dir = if (delta >= 0) 1 else -1
                val stepLen = speed * 2.4f * dt
                if (kotlin.math.abs(delta) <= stepLen + 2f) { pos = fetchTarget; pickUpBall() }
                else moveAlong(path, speed * 2.4f, dt)
                runSprite(runFrames)
            }
            Mode.CARRY -> { moveAlong(path, speed * 1.6f, dt); runSprite(runBallFrames ?: runFrames) }
            Mode.SOCK -> { moveAlong(path, speed * 0.9f, dt); strideSprite(sockFrames ?: walkFrames, strideLength * 0.5f) }
            Mode.PLAY -> {
                val f = playFrames
                if (f != null) setSprite(loop(f, now, 180), side)
                else {
                    // No play art yet: happy little hops.
                    setSprite(loop(idleFrames, now, 200), side)
                    val (jx, jy) = Perimeter.jumpOffset(path.pose(pos).edge, (kotlin.math.abs(sin(PI * since / 330.0)) * jumpHeight * 0.3f).roundToInt())
                    offX = jx; offY = jy
                }
            }
            Mode.PET -> setSprite(loop(petFrames ?: idleFrames, now, 320), side)
            Mode.EAT -> {
                val f = eatFrames
                if (f != null) setSprite(f[(since / 900).toInt().coerceAtMost(f.size - 1)], side) else setSprite(sitSprite, false)
            }
            Mode.DIZZY -> {
                val f = dizzyFrames
                if (f != null) setSprite(loop(f, now, 200), false)
                else { setSprite(sitSprite, false); wobble = (sin(since / 90.0) * 16).toFloat() }
            }
            Mode.TIRED -> setSprite(loop(tiredFrames ?: sleepFrames, now, 900), side)
            Mode.PEEK -> peekFrames?.let { setSprite(it[(since / 450).toInt().coerceAtMost(it.size - 1)], false) }
            Mode.TAIL -> tailFrames?.let { setSprite(loop(it, now, 110), false) }
            Mode.GUITAR -> setSprite(loop(guitarFrames ?: headbangFrames, now, 150), side)
            Mode.STAND -> setSprite(loop(idleFrames, now, 420), side)
            Mode.TALK -> {
                val frames = talkFrames
                if (frames != null && now < talkAnimUntil) setSprite(loop(frames, now, talkFrameMs), side)
                else setSprite(loop(idleFrames, now, 420), side)
            }
            Mode.DANCE -> setSprite(loop(headbangFrames, now, 125), side) // 🤘 two bangs a second
            Mode.BEAT -> {
                val f = beatFrames
                if (f != null) setSprite(loop(f, now, 240), false)
                else {
                    // No dance art yet: bounce to the beat.
                    setSprite(loop(idleFrames, now, 240), side)
                    val (jx, jy) = Perimeter.jumpOffset(path.pose(pos).edge, (kotlin.math.abs(sin(PI * since / 260.0)) * jumpHeight * 0.18f).roundToInt())
                    offX = jx; offY = jy
                }
            }
            Mode.TANGO -> {
                val f = tangoFrames
                if (f != null) setSprite(loop(f, now, 320), side)
                else { setSprite(loop(idleFrames, now, 420), side); wobble = (sin(since / 380.0) * 9).toFloat() }
            }
            Mode.CHILL -> {
                val f = chillFrames
                if (f != null) setSprite(loop(f, now, 520), side)
                else { setSprite(sitSprite, false); wobble = (sin(since / 650.0) * 6).toFloat() }
            }
            Mode.SIT -> setSprite(sitSprite, false)
            Mode.SCRATCH -> setSprite(
                if (since < 250) scratchFrames[0] else scratchFrames[1 + ((since / 140) % 3).toInt()], side)
            Mode.YAWN -> setSprite(yawnFrames[(since / 450).toInt().coerceAtMost(3)], side)
            Mode.SLEEP -> setSprite(loop(sleepFrames, now, 750), side)
            Mode.JUMP -> {
                val t = (now - jumpStart) / 800f
                if (t >= 1f) {
                    setMode(if (bubble != null) Mode.TALK else Mode.WALK)
                } else {
                    // crouch → take-off → in the air → landing; she only leaves the ground after the crouch.
                    val frame = when {
                        t < 0.18f -> 0
                        t < 0.38f -> 1
                        t < 0.78f -> 2
                        else -> 3
                    }
                    val air = ((t - 0.18f) / 0.82f).coerceIn(0f, 1f)
                    val edge = path.pose(pos).edge
                    val (jx, jy) = Perimeter.jumpOffset(edge, (sin(PI * air) * jumpHeight).roundToInt())
                    offX = jx; offY = jy
                    setSprite(jumpFrames[frame], side)
                }
            }
            Mode.DRAG -> Unit
        }
        pos = path.normalize(pos)
        if (root.wobble != wobble) { root.wobble = wobble; root.invalidate() }
        if (ball != null) placeBall(path, now)

        if (now >= nextMusicCheck) checkMusic(now)
        if (mode != Mode.TALK && mode != Mode.JUMP && now >= modeUntil) nextMode()
        applyPose(path.pose(pos), offX, offY)
        turnTowardTarget(dt)
    }

    private fun pace() = when {
        night -> 0.6f
        calm -> 0.7f
        else -> 1f
    }

    /** Moves along the path; on the bottom-only path she turns around at the ends. */
    private fun moveAlong(path: Perimeter, spd: Float, dt: Float) {
        pos += dir * spd * dt
        walked += spd * dt
        if (!path.wholeScreen) {
            if (pos <= 0f) { pos = 0f; dir = 1 }
            if (pos >= path.length) { pos = path.length; dir = -1 }
        }
    }

    /** Picks the frame from the distance covered, so paws don't slide. */
    private fun strideSprite(frames: IntArray, stride: Float) {
        val n = frames.size
        val i = (((walked % stride) / stride) * n).toInt().coerceIn(0, n - 1)
        setSprite(frames[i], flip = dir < 0)
    }

    private fun runSprite(frames: IntArray?) =
        if (frames != null) strideSprite(frames, winW * 1.1f) else strideSprite(walkFrames, strideLength * 0.8f)

    /** Signed shortest distance along the path (wraps around on the whole-screen path). */
    private fun shortest(path: Perimeter, d: Float): Float {
        if (!path.wholeScreen || path.length <= 0f) return d
        var x = d % path.length
        if (x > path.length / 2) x -= path.length
        if (x < -path.length / 2) x += path.length
        return x
    }

    /** Turn gradually (about a fifth of a second per corner) instead of snapping. */
    private fun turnTowardTarget(dt: Float) {
        var delta = (targetRotation - root.rotationDeg) % 360f
        if (delta > 180f) delta -= 360f
        if (delta < -180f) delta += 360f
        if (delta == 0f) return
        val maxStep = 450f * dt
        root.rotationDeg = if (kotlin.math.abs(delta) <= maxStep) targetRotation else root.rotationDeg + kotlin.math.sign(delta) * maxStep
        root.invalidate()
    }

    /** Every few seconds: is music playing on the phone? Start dancing when it starts. */
    private fun checkMusic(now: Long) {
        nextMusicCheck = now + 4000
        if (!prefs.danceToMusic) { musicPlaying = false; return }
        val song = runCatching { NowPlaying.onThisPhone(ctx) }.getOrNull()
        val playing = song?.playing == true
        val started = playing && !musicPlaying
        musicPlaying = playing
        if (primary && playing && song != null) {
            val key = "${song.title}|${song.artist}"
            if (key != lastSongKey) { lastSongKey = key; onSong?.invoke(song) }
        }
        if (started && mode in setOf(Mode.WALK, Mode.STAND, Mode.SIT, Mode.SLEEP, Mode.SCRATCH, Mode.YAWN)) setMode(musicMode())
        if (!playing && mode in musicModes) setMode(Mode.WALK)
    }

    private fun nextMode() {
        val idleFor = SystemClock.uptimeMillis() - lastInteraction
        val sleepy = idleFor > 3 * 60_000 || night || charging
        if (musicPlaying && mode !in musicModes && mode != Mode.CARRY && Random.nextFloat() < 0.6f) {
            setMode(musicMode()); return
        }
        when (mode) {
            Mode.WALK, Mode.RUN, Mode.SOCK -> setMode(restMode())
            Mode.CARRY -> dropBall()
            Mode.SIT -> when {
                batteryLow && Random.nextFloat() < 0.5f -> setMode(Mode.TIRED)
                sleepy && Random.nextFloat() < (if (night || charging) 0.6f else 0.4f) -> setMode(Mode.YAWN) // then sleeps
                calm && Random.nextFloat() < 0.75f -> setMode(Mode.SIT) // stay put during meetings
                !calm && Random.nextFloat() < 0.25f -> setMode(Mode.SCRATCH)
                !calm && !night && Random.nextFloat() < 0.2f && mischief() -> Unit
                Random.nextFloat() < 0.12f -> setMode(Mode.YAWN)
                else -> { if (Random.nextFloat() < 0.35f) dir = -dir; setMode(Mode.WALK) }
            }
            Mode.SCRATCH -> setMode(if (Random.nextFloat() < 0.5f) Mode.SIT else Mode.WALK)
            Mode.YAWN -> setMode(if (sleepy) Mode.SLEEP else Mode.SIT)
            Mode.STAND -> when {
                batteryLow && Random.nextFloat() < 0.5f -> setMode(Mode.TIRED)
                sleepy && Random.nextFloat() < 0.35f -> setMode(Mode.YAWN)
                calm -> setMode(Mode.SIT)
                !night && Random.nextFloat() < 0.15f && mischief() -> Unit
                else -> {
                    if (Random.nextFloat() < 0.35f) dir = -dir
                    setMode(Mode.WALK)
                }
            }
            Mode.TIRED -> setMode(if (batteryLow) Mode.TIRED else Mode.SIT)
            Mode.SLEEP -> setMode(if (night && Random.nextFloat() < 0.7f) Mode.SLEEP else Mode.SIT)
            Mode.PET, Mode.EAT, Mode.DIZZY, Mode.PEEK, Mode.TAIL, Mode.PLAY -> setMode(Mode.SIT)
            else -> setMode(Mode.WALK)
        }
    }

    private fun restMode() = when {
        batteryLow && Random.nextFloat() < 0.5f -> Mode.TIRED
        calm -> Mode.SIT
        Random.nextFloat() < 0.6f -> Mode.STAND
        else -> Mode.SIT
    }

    /** Headbang for metal, air guitar for rock, dance for pop/electronic/hip-hop, tango for latin, chill for jazz & co. */
    private fun musicMode(): Mode = when (musicStyle) {
        com.yoda.pet.logic.MusicStyle.HEADBANG -> Mode.DANCE
        com.yoda.pet.logic.MusicStyle.GUITAR -> if (guitarFrames != null) Mode.GUITAR else Mode.DANCE
        com.yoda.pet.logic.MusicStyle.DANCE -> Mode.BEAT
        com.yoda.pet.logic.MusicStyle.TANGO -> Mode.TANGO
        com.yoda.pet.logic.MusicStyle.CHILL -> Mode.CHILL
        null -> if (guitarFrames != null && Random.nextFloat() < 0.4f) Mode.GUITAR else Mode.DANCE
    }

    /** Now and then, if this pet has the pictures for it: peek, steal a sock or chase its tail. */
    private fun mischief(): Boolean {
        val options = listOfNotNull(
            if (peekFrames != null) Mode.PEEK else null,
            if (sockFrames != null) Mode.SOCK else null,
            if (tailFrames != null) Mode.TAIL else null,
        )
        if (options.isEmpty()) return false
        setMode(options.random())
        return true
    }

    private fun setMode(m: Mode) {
        // Anything other than fetching/carrying ends the ball game.
        if (ball != null && m != Mode.FETCH && m != Mode.CARRY) removeBall()
        mode = m
        val now = SystemClock.uptimeMillis()
        val duration = when (m) {
            Mode.WALK -> Random.nextLong(6_000, 14_000)
            Mode.STAND -> Random.nextLong(2_500, 5_000)
            Mode.SIT -> Random.nextLong(4_000, 8_000)
            Mode.SLEEP -> Random.nextLong(30_000, 90_000)
            Mode.DANCE -> Random.nextLong(8_000, 16_000)
            Mode.SCRATCH -> Random.nextLong(2_000, 3_200)
            Mode.YAWN -> 1_900L
            Mode.PLAY -> 2_600L
            Mode.RUN -> 4_000L
            Mode.CARRY -> 3_500L
            Mode.EAT -> 3_600L
            Mode.DIZZY -> 3_000L
            Mode.TIRED -> 60_000L
            Mode.PEEK -> 3_600L
            Mode.SOCK -> Random.nextLong(5_000, 8_000)
            Mode.TAIL -> 3_000L
            Mode.GUITAR -> Random.nextLong(8_000, 14_000)
            Mode.BEAT, Mode.TANGO, Mode.CHILL -> Random.nextLong(8_000, 16_000)
            Mode.JUMP, Mode.TALK, Mode.DRAG, Mode.FETCH, Mode.PET -> Long.MAX_VALUE
        }
        // "Until something else happens": never add to MAX_VALUE — it overflows to the past
        // and the mode would end on the very next frame (that broke fetching and petting).
        modeUntil = if (duration == Long.MAX_VALUE) Long.MAX_VALUE else now + duration
        if (m == Mode.JUMP) jumpStart = now
        modeStart = now
    }

    private fun setSprite(id: Int, flip: Boolean) {
        val d = drawables.getOrPut(id) { ctx.getDrawable(id)!! }
        if (root.sprite !== d || root.flip != flip) {
            root.sprite = d
            root.flip = flip
            root.invalidate()
        }
    }

    private fun jump() {
        if (mode != Mode.JUMP && mode != Mode.DRAG) setMode(Mode.JUMP)
    }

    private fun screenWidth(): Int = areaWidth()

    // ---------------------------------------------------------------- touch

    // Touch: 0 = tap/press, 2 = dragging, 3 = petting, 4 = held down (menu shown, finger still on her).
    // Moving the finger over her straight away = petting; hold first, then move = pick her up.
    private var gesture = 0

    @SuppressLint("ClickableViewAccessibility")
    private fun attachGestures() {
        val detector = GestureDetector(ctx, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent) = true
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean { onTap(); return true }
            override fun onDoubleTap(e: MotionEvent): Boolean { onDoubleTap(); return true }
            override fun onLongPress(e: MotionEvent) {
                if (gesture == 0) { gesture = 4; onLongPress() }
            }
        })
        root.setOnTouchListener { _, e ->
            val moved = hypot(e.rawX - downX, e.rawY - downY) > touchSlop
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; gesture = 0 }
                MotionEvent.ACTION_MOVE -> when {
                    gesture == 0 && moved -> {
                        // Finger slides over her before the long-press: that's petting.
                        gesture = 3
                        val cancel = MotionEvent.obtain(e).apply { action = MotionEvent.ACTION_CANCEL }
                        detector.onTouchEvent(cancel)
                        cancel.recycle()
                        startPet()
                    }
                    gesture == 4 && moved -> {
                        // Held down, now moving: pick her up (and close the menu).
                        gesture = 2
                        startDrag()
                    }
                }
            }
            when (gesture) {
                0, 4 -> detector.onTouchEvent(e)
                2 -> when (e.actionMasked) {
                    MotionEvent.ACTION_MOVE -> moveDrag(e.rawX, e.rawY)
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> endDrag(e.rawX, e.rawY)
                }
                3 -> when (e.actionMasked) {
                    MotionEvent.ACTION_MOVE -> lastInteraction = SystemClock.uptimeMillis()
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> endPet()
                }
            }
            if (e.actionMasked == MotionEvent.ACTION_UP || e.actionMasked == MotionEvent.ACTION_CANCEL) gesture = 0
            true
        }
    }

    private fun startPet() {
        lastInteraction = SystemClock.uptimeMillis()
        dismissBubble()
        setMode(Mode.PET)
    }

    private fun endPet() {
        lastInteraction = SystemClock.uptimeMillis()
        setMode(Mode.SIT)
    }

    private fun startDrag() {
        lastInteraction = SystemClock.uptimeMillis()
        dismissBubble()
        removeBall()
        // Calibrate screen (raw) coordinates against the overlay frame.
        val loc = IntArray(2)
        root.getLocationOnScreen(loc)
        frameOffX = loc[0] - petParams.x
        frameOffY = loc[1] - petParams.y
        setMode(Mode.DRAG)
        root.rotationDeg = 0f
        targetRotation = 0f
        setSprite(dangleFrames[0], flip = false)
        moveDrag(downX, downY)
    }

    private fun moveDrag(rawX: Float, rawY: Float) {
        val (aw, ah) = areaSize()
        dragX = (rawX - frameOffX).coerceIn(0f, aw.toFloat())
        dragY = (rawY - frameOffY).coerceIn(0f, ah.toFloat())
        petParams.width = winW
        petParams.height = winH
        petParams.x = (dragX - winW / 2f).roundToInt().coerceIn(0, (aw - winW).coerceAtLeast(0))
        petParams.y = (dragY - winH / 2f).roundToInt().coerceIn(0, (ah - winH).coerceAtLeast(0))
        if (attached) wm.updateViewLayout(root, petParams)
        root.invalidate()
    }

    private fun endDrag(rawX: Float, rawY: Float) {
        moveDrag(rawX, rawY)
        val path = path()
        pos = path.nearest(dragX, dragY)
        // Land and look around for a moment, then carry on walking.
        setMode(Mode.STAND)
        setSprite(idleFrames[0], dir < 0)
        applyPose(path.pose(pos), 0, 0)
    }

    /** Tap: say what's playing right now. */
    private fun onTap() {
        lastInteraction = SystemClock.uptimeMillis()
        if (mode == Mode.SLEEP) setMode(Mode.STAND)
        val local = NowPlaying.onThisPhone(ctx)
        if (local != null && local.playing) { showSong(local); return }
        if (!spotify.isConnected) {
            if (local != null) showSong(local) else nothingPlaying()
            return
        }
        spotify.currentlyPlaying { result ->
            main.post {
                val remote = result.getOrNull()
                when {
                    remote != null && remote.playing -> showSong(remote)
                    local != null -> showSong(local)
                    remote != null -> showSong(remote)
                    result.isFailure -> say("Ruh-roh 🐶", result.exceptionOrNull()?.message ?: "Couldn't reach Spotify.", autoHideMs = 6000)
                    else -> nothingPlaying()
                }
            }
        }
    }

    private fun showSong(song: NowPlaying.Song) {
        val body = buildString {
            append(song.title)
            song.artist?.let { append("\n").append(it) }
            song.app?.let { append("\n").append(if (song.playing) "on " else "paused · ").append(it) }
        }
        val going = song.artist?.let { goingLine?.invoke(it) }
        val genre = if (song.playing) musicGenre?.let { "🎶 $it" } else null
        val text = listOfNotNull(body, genre, going).joinToString("\n")
        say(if (song.playing) "🎵 Now playing" else "⏸ Paused", text, autoHideMs = 7000)
    }

    private fun nothingPlaying() {
        say("🤫 Nothing playing", "Double-tap me and I'll put on one of your favourites!", autoHideMs = 5000)
    }

    /** Double tap: jump and play a random favourite. */
    private fun onDoubleTap() {
        lastInteraction = SystemClock.uptimeMillis()
        jump()
        if (!spotify.isConnected) {
            say("Woof! 🎵", "Connect Spotify in the Yoda app and I'll play your favourite songs.",
                buttons = listOf("Connect" to { openApp() }, "Later" to {}), autoHideMs = 10_000)
            return
        }
        say("🎵 Fetching a song you love…", null, autoHideMs = 20_000)
        spotify.playRandomFavorite { result ->
            main.post {
                when (result) {
                    is SpotifyClient.PlayResult.Playing ->
                        say("🎵 Now playing", "${result.track.name}\n${result.track.artists}", autoHideMs = 7000)
                    is SpotifyClient.PlayResult.Opened ->
                        say("🎵 One of your favourites", "${result.track.name}\n${result.track.artists}\n(opened in Spotify — press play if it didn't start)", autoHideMs = 8000)
                    is SpotifyClient.PlayResult.Failed ->
                        say("Ruh-roh 🐶", result.message, autoHideMs = 7000)
                }
            }
        }
    }

    private fun onLongPress() {
        lastInteraction = SystemClock.uptimeMillis()
        if (mode == Mode.SLEEP) setMode(Mode.STAND)
        showMenu()
    }

    private fun showMenu() {
        val play = listOf<Pair<String, () -> Unit>>(
            "🎾 Throw the ball" to { throwBall() },
            "🦴 Give a treat" to { giveTreat() },
        )
        val settings = if (!primary) emptyList() else listOf<Pair<String, () -> Unit>>(
            (if (prefs.emailAlerts) "📧 Email alerts: ON" else "📧 Email alerts: OFF") to {
                prefs.emailAlerts = !prefs.emailAlerts
                say("📧", if (prefs.emailAlerts) "Email alerts are ON. I'll tell you when mail arrives." else "Email alerts are OFF. I'll keep quiet about email.", autoHideMs = 4000)
            },
            (if (prefs.wholeScreen) "🐾 Walk: whole screen" else "🐾 Walk: bottom only") to {
                prefs.wholeScreen = !prefs.wholeScreen
                say("🐾", if (prefs.wholeScreen) "I'll walk around the whole screen." else "I'll stay on the bottom.", autoHideMs = 3500)
            },
        )
        say("${skin.name} 🐾", null, buttons = play + settings + ("✕ Close" to {}), vertical = true, autoHideMs = 15_000)
    }

    private fun giveTreat() {
        lastInteraction = SystemClock.uptimeMillis()
        removeBall()
        if (eatFrames == null) say("🦴 Yum yum!", null, autoHideMs = 2500)
        setMode(Mode.EAT)
    }

    // ---------------------------------------------------------------- ball

    private val ballSize = dp(prefs.petSizeDp * 0.2f).coerceAtLeast(dp(14))
    private var ball: View? = null
    private var ballParams: WindowManager.LayoutParams? = null
    private var ballFrom = 0f
    private var ballTo = 0f
    private var ballStart = 0L
    private var fetchTarget = 0f

    private inner class BallView : View(ctx) {
        private val red = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#E53935") }
        private val shine = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(150, 255, 255, 255) }
        override fun onDraw(c: Canvas) {
            val r = width / 2f
            c.drawCircle(r, r, r * 0.95f, red)
            c.drawCircle(r * 0.7f, r * 0.65f, r * 0.25f, shine)
        }
    }

    /** Rolls a ball ahead of her; she runs after it and brings it back. */
    fun throwBall() {
        if (!attached || mode == Mode.DRAG) return
        lastInteraction = SystemClock.uptimeMillis()
        dismissBubble()
        removeBall()
        val path = path()
        val center = pos + winW / 2f
        val dist = areaWidth() * (0.45f + Random.nextFloat() * 0.25f)
        var target = center + dir * dist
        if (!path.wholeScreen) {
            val lo = winW / 2f; val hi = path.length + winW / 2f
            if (target !in lo..hi) target = (center - dir * dist).coerceIn(lo, hi)
        }
        ballFrom = center
        ballTo = target
        ballStart = SystemClock.uptimeMillis()
        val v = BallView()
        val lp = WindowManager.LayoutParams(
            ballSize, ballSize,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            setTitle("Yoda ball")
            if (Build.VERSION.SDK_INT >= 30) fitInsetsTypes = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
        }
        ball = v; ballParams = lp
        placeBall(path, ballStart)
        wm.addView(v, lp)
        fetchTarget = path.normalize(target - winW / 2f)
        setMode(Mode.FETCH)
    }

    /** Ball on the ground: rolling out at first, then in her mouth while she carries it back. */
    private fun placeBall(path: Perimeter, now: Long) {
        val v = ball ?: return
        val lp = ballParams ?: return
        val centerAlongPath = if (mode == Mode.CARRY) {
            pos + winW / 2f + dir * winW * 0.42f
        } else {
            val t = ((now - ballStart) / 900f).coerceIn(0f, 1f)
            val ease = 1f - (1f - t) * (1f - t)
            ballFrom + (ballTo - ballFrom) * ease
        }
        val p = path.pose(path.normalize(centerAlongPath - winW / 2f))
        val b = ballSize
        val lift = if (mode == Mode.CARRY) (winW * 0.28f).roundToInt() else 0
        val (x, y) = when (p.edge) {
            Perimeter.Edge.BOTTOM -> (p.x + winW / 2 - b / 2) to (p.y + winW - b - lift)
            Perimeter.Edge.RIGHT -> (p.x + winW - b - lift) to (p.y + winW / 2 - b / 2)
            Perimeter.Edge.TOP -> (p.x + winW / 2 - b / 2) to (p.y + lift)
            Perimeter.Edge.LEFT -> (p.x + lift) to (p.y + winW / 2 - b / 2)
        }
        if (lp.x != x || lp.y != y) {
            lp.x = x; lp.y = y
            if (v.isAttachedToWindow) wm.updateViewLayout(v, lp)
        }
    }

    private fun pickUpBall() {
        dir = -dir
        // With "running with the ball" art the ball is in the picture; otherwise keep drawing it at her mouth.
        if (runBallFrames != null) removeBall()
        setMode(Mode.CARRY)
    }

    private fun dropBall() {
        removeBall()
        setMode(Mode.SIT)
        say("🎾", "Again?", buttons = listOf("Throw again" to { throwBall() }, "Done" to {}), autoHideMs = 8000)
    }

    private fun removeBall() {
        ball?.let { runCatching { wm.removeView(it) } }
        ball = null
        ballParams = null
    }

    // ---------------------------------------------------------------- shake → dizzy

    private val sensors = ctx.getSystemService(SensorManager::class.java)
    private val shakes = ArrayDeque<Long>()
    private var dizzyUntil = 0L

    override fun onSensorChanged(e: SensorEvent) {
        val g = kotlin.math.sqrt(e.values[0] * e.values[0] + e.values[1] * e.values[1] + e.values[2] * e.values[2])
        if (g < 24f) return // about 2.5 g: a real shake, not walking
        val now = SystemClock.uptimeMillis()
        shakes.addLast(now)
        while (shakes.isNotEmpty() && now - shakes.first() > 1200) shakes.removeFirst()
        if (shakes.size >= 3 && now > dizzyUntil && mode != Mode.DRAG) {
            shakes.clear()
            dizzyUntil = now + 6000
            removeBall()
            if (bubble == null) setMode(Mode.DIZZY)
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

    // ---------------------------------------------------------------- used by the service

    /** Middle of the pet along the path, and the path's length (to see if two pets meet). */
    fun centerAlongPath(): Float = pos + winW / 2f
    fun pathLength(): Float = path().length
    val isFree: Boolean get() = attached && bubble == null && mode in setOf(Mode.WALK, Mode.STAND, Mode.SIT)

    fun faceToward(otherCenter: Float) {
        dir = if (shortest(path(), otherCenter - centerAlongPath()) >= 0) 1 else -1
    }

    fun startPlay() { if (attached) setMode(Mode.PLAY) }

    fun startRun(direction: Int, ms: Long) {
        if (!attached) return
        dir = if (direction >= 0) 1 else -1
        setMode(Mode.RUN)
        modeUntil = SystemClock.uptimeMillis() + ms
    }

    /** Hello after the phone was put away for a while. */
    fun greet(body: String?) {
        if (!attached) return
        jump()
        say("You're back! 🐾", body, autoHideMs = 6000)
    }

    /** A Listening Mirror reminder or "you're seeing them soon" note. */
    fun announceConcert(title: String, body: String, url: String?) {
        if (!attached) return
        val buttons = if (url != null) listOf("Open" to { openUrl(url) }, "Nice!" to {}) else emptyList()
        say(title, body, buttons = buttons, autoHideMs = 20_000, dismissOnOutside = buttons.isEmpty())
        playWhileTalking(headbangFrames, frameMs = 125, forMs = 3_000)
    }

    /** Once when the battery gets low. */
    fun lowBattery(level: Int) {
        if (!attached) return
        say("🔋 $level%", "I'm getting so tired… charge me?", autoHideMs = 6000)
        playWhileTalking(tiredFrames ?: sleepFrames, frameMs = 900, forMs = 6_000)
    }

    // ---------------------------------------------------------------- alerts

    fun announceMeeting(title: String, whenText: String, location: String?, open: () -> Unit) {
        val body = buildString {
            append(title)
            append("\n").append(whenText)
            if (!location.isNullOrBlank()) append("\n📍 ").append(location)
        }
        say("📅 Meeting soon!", body,
            buttons = listOf("Open" to open, "Got it" to {}),
            autoHideMs = 90_000, dismissOnOutside = false)
        playWhileTalking(barkFrames, frameMs = 180, forMs = 4_000)
    }

    fun announceEmail(
        sender: String,
        subject: String?,
        contentIntent: PendingIntent?,
        force: Boolean = false,
        account: String? = null,
        count: Int = 1,
        app: String = "com.google.android.gm",
    ) {
        if (!prefs.emailAlerts && !force) return
        val title = if (count > 1) "📧 $count new emails — latest from" else "📧 New email from"
        val body = buildString {
            append(sender)
            subject?.let { append("\n“").append(it).append("”") }
            account?.let { append("\n✉️ ").append(it) }
        }
        say(title, body,
            buttons = listOf("Open it" to { openEmail(contentIntent, app) }, "Later" to {}),
            autoHideMs = 30_000, dismissOnOutside = false)
        playWhileTalking(mailFrames, frameMs = 230, forMs = 30_000)
    }

    /** New concerts in the Listening Mirror deck. */
    fun announceConcerts(list: List<com.yoda.pet.logic.FeedConcert>) {
        if (list.isEmpty()) return
        val title = if (list.size == 1) "🎸 New concert for you!" else "🎸 ${list.size} new concerts for you!"
        val body = if (list.size == 1) "${list[0].artist}\n${com.yoda.pet.logic.ConcertFeed.where(list[0])}"
            else list.take(4).joinToString("\n") { "${it.artist} — ${com.yoda.pet.logic.ConcertFeed.where(it)}" } +
                (if (list.size > 4) "\n…and ${list.size - 4} more" else "")
        say(title, body,
            buttons = listOf("Open" to { openUrl(com.yoda.pet.logic.ConcertFeed.APP_URL) }, "Later" to {}),
            autoHideMs = 60_000, dismissOnOutside = false)
        playWhileTalking(headbangFrames, frameMs = 125, forMs = 3_000)
    }

    /** A notification from an app you picked (Listening Mirror Companion, Paper World, …). */
    fun announceApp(label: String, title: String, text: String, contentIntent: PendingIntent?, app: String) {
        val concerty = app == Prefs.LISTENING_MIRROR_COMPANION
        jump()
        val body = listOf(title, text).filter { it.isNotBlank() }.joinToString("\n").take(400)
        say((if (concerty) "🎟️ " else "🔔 ") + label, body,
            buttons = listOf("Open" to { openEmail(contentIntent, app) }, "Later" to {}),
            autoHideMs = 30_000, dismissOnOutside = false)
        if (concerty) playWhileTalking(headbangFrames, frameMs = 125, forMs = 2_500)
    }

    private fun openUrl(url: String) {
        runCatching {
            ctx.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    /** Show an animation beside the bubble that was just opened. */
    private fun playWhileTalking(frames: IntArray, frameMs: Long, forMs: Long) {
        if (bubble == null) return
        if (mode == Mode.JUMP) setMode(Mode.TALK)
        talkFrames = frames
        talkFrameMs = frameMs
        talkAnimUntil = SystemClock.uptimeMillis() + forMs
    }

    private fun openEmail(pi: PendingIntent?, app: String) {
        if (pi != null) {
            try {
                val opts = if (Build.VERSION.SDK_INT >= 34) {
                    @Suppress("DEPRECATION")
                    ActivityOptions.makeBasic()
                        .setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED)
                        .toBundle()
                } else null
                pi.send(ctx, 0, null, null, null, null, opts)
                return
            } catch (_: Exception) { /* fall through to opening Gmail */ }
        }
        ctx.packageManager.getLaunchIntentForPackage(app)?.let {
            ctx.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    private fun openApp() {
        ctx.startActivity(Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    // ---------------------------------------------------------------- speech bubble

    private val ink = Color.parseColor("#3B2416")
    private val cream = Color.parseColor("#FFF8EF")
    private val brown = Color.parseColor("#6B3A23")

    @SuppressLint("ClickableViewAccessibility")
    fun say(
        title: String,
        body: String?,
        buttons: List<Pair<String, () -> Unit>> = emptyList(),
        vertical: Boolean = false,
        autoHideMs: Long = 8000,
        dismissOnOutside: Boolean = true,
    ) {
        if (!attached) return
        dismissBubble()

        val pad = dp(14)
        val box = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, dp(12), pad, dp(12))
            background = GradientDrawable().apply {
                setColor(cream)
                cornerRadius = dp(18).toFloat()
                setStroke(dp(2), brown)
            }
            elevation = dp(6).toFloat()
        }
        box.addView(TextView(ctx).apply {
            text = title
            setTextColor(ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            typeface = Typeface.DEFAULT_BOLD
        })
        if (!body.isNullOrBlank()) {
            box.addView(TextView(ctx).apply {
                text = body
                setTextColor(ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setPadding(0, dp(4), 0, 0)
            })
        }
        if (buttons.isNotEmpty()) {
            val row = LinearLayout(ctx).apply {
                orientation = if (vertical) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
                setPadding(0, dp(8), 0, 0)
            }
            buttons.forEachIndexed { i, (label, action) ->
                row.addView(TextView(ctx).apply {
                    text = label
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                    typeface = Typeface.DEFAULT_BOLD
                    gravity = if (vertical) Gravity.START or Gravity.CENTER_VERTICAL else Gravity.CENTER
                    setPadding(dp(14), dp(9), dp(14), dp(9))
                    background = GradientDrawable().apply { setColor(brown); cornerRadius = dp(14).toFloat() }
                    setOnClickListener {
                        lastInteraction = SystemClock.uptimeMillis()
                        dismissBubble()
                        action()
                    }
                }, LinearLayout.LayoutParams(
                    if (vertical) LinearLayout.LayoutParams.MATCH_PARENT else LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply {
                    if (i > 0) { if (vertical) topMargin = dp(6) else marginStart = dp(8) }
                })
            }
            box.addView(row)
        }
        // Tapping the text (not a button) closes the bubble.
        box.setOnClickListener { dismissBubble() }

        val outer = FrameLayout(ctx).apply {
            setPadding(dp(6), dp(6), dp(6), dp(10))
            addView(box, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT))
            setOnTouchListener { _, e ->
                if (e.action == MotionEvent.ACTION_OUTSIDE && bubbleDismissOnOutside) dismissBubble()
                false
            }
        }

        val maxW = (screenWidth() - dp(16)).coerceAtMost(dp(300))
        outer.measure(
            View.MeasureSpec.makeMeasureSpec(maxW, View.MeasureSpec.AT_MOST),
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
        )
        val params = WindowManager.LayoutParams(
            outer.measuredWidth.coerceAtMost(maxW),
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            setTitle("Yoda bubble")
            if (Build.VERSION.SDK_INT >= 30) fitInsetsTypes = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
        }
        bubble = outer
        bubbleParams = params
        bubbleDismissOnOutside = dismissOnOutside
        positionBubble()
        wm.addView(outer, params)

        if (mode != Mode.JUMP) setMode(Mode.TALK)
        main.removeCallbacks(hideBubble)
        main.postDelayed(hideBubble, autoHideMs)
    }

    /** Puts the bubble beside Yoda, on the side facing the middle of the screen. */
    private fun positionBubble() {
        val p = bubbleParams ?: return
        val v = bubble ?: return
        val (aw, ah) = areaSize()
        val bw = if (p.width > 0) p.width else v.measuredWidth
        val bh = v.measuredHeight
        val px = petParams.x
        val py = petParams.y
        val pw = petParams.width
        val ph = petParams.height
        val cx = px + pw / 2
        val cy = py + ph / 2
        val gap = dp(2)
        when (pose?.edge ?: Perimeter.Edge.BOTTOM) {
            Perimeter.Edge.BOTTOM -> { p.x = cx - bw / 2; p.y = py - bh + gap }
            Perimeter.Edge.TOP -> { p.x = cx - bw / 2; p.y = py + ph - gap }
            Perimeter.Edge.RIGHT -> { p.x = px - bw + gap; p.y = cy - bh / 2 }
            Perimeter.Edge.LEFT -> { p.x = px + pw - gap; p.y = cy - bh / 2 }
        }
        p.x = p.x.coerceIn(dp(4), (aw - bw - dp(4)).coerceAtLeast(dp(4)))
        p.y = p.y.coerceIn(0, (ah - bh).coerceAtLeast(0))
        if (v.isAttachedToWindow) wm.updateViewLayout(v, p)
    }

    fun dismissBubble() {
        main.removeCallbacks(hideBubble)
        talkFrames = null
        bubble?.let { runCatching { wm.removeView(it) } }
        bubble = null
        bubbleParams = null
        if (mode == Mode.TALK) setMode(Mode.WALK)
    }
}
