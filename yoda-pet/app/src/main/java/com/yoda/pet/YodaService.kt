package com.yoda.pet

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.database.ContentObserver
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.CalendarContract
import android.provider.Settings
import android.view.Display
import android.view.WindowManager
import com.yoda.pet.logic.CalendarEvent
import com.yoda.pet.logic.ConcertFeed
import com.yoda.pet.logic.Meetings
import java.text.DateFormat
import java.util.Date

/** Keeps Yoda on screen while you use other apps, and watches the calendar. */
class YodaService : Service() {

    companion object {
        private const val CHANNEL = "yoda"
        private const val NOTIF_ID = 1
        private const val ACTION_STOP = "com.yoda.pet.STOP"

        fun start(ctx: Context) {
            Prefs(ctx).yodaEnabled = true
            ctx.startForegroundService(Intent(ctx, YodaService::class.java))
        }

        fun stop(ctx: Context) {
            Prefs(ctx).yodaEnabled = false
            ctx.stopService(Intent(ctx, YodaService::class.java))
        }

        @Volatile
        var isRunning = false
            private set
    }

    private val main = Handler(Looper.getMainLooper())
    private lateinit var prefs: Prefs
    private var overlay: PetOverlay? = null
    /** The other pet, when "both pets on screen" is on. */
    private var friend: PetOverlay? = null
    private fun pets() = listOfNotNull(overlay, friend)

    private var screenOffAt = 0L
    private var lastGreet = 0L
    /** For the unlock hello: the next meeting today, e.g. "Next: Standup at 14:00". */
    private var nextMeetingToday: String? = null
    private var inMeeting = false
    private var lowBatteryWarned = false
    private var goingWatcher: GoingWatcher? = null

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            when (i.action) {
                Intent.ACTION_SCREEN_OFF -> { pets().forEach { it.pause() }; screenOffAt = System.currentTimeMillis() }
                Intent.ACTION_SCREEN_ON -> { pets().forEach { it.resume() }; checkMeetings() }
                Intent.ACTION_USER_PRESENT -> { pets().forEach { it.resume() }; checkMeetings(); maybeGreet() }
            }
        }
    }

    private val checkNow = Runnable { checkMeetings() }
    private var lastCalendarSummary: String? = null

    /** Re-check right away whenever any calendar changes (e.g. you just added an event). */
    private val calendarObserver = object : ContentObserver(main) {
        override fun onChange(selfChange: Boolean) {
            main.removeCallbacks(checkNow)
            main.postDelayed(checkNow, 1500)
        }
    }

    private var concertWatcher: ConcertWatcher? = null
    private val concertLoop = object : Runnable {
        override fun run() {
            checkConcerts()
            main.postDelayed(this, 15 * 60_000L)
        }
    }

    private fun checkConcerts() {
        concertWatcher?.check { fresh -> main.post { overlay?.announceConcerts(fresh) } }
    }

    // ---------------------------------------------------------------- battery

    private val batteryReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            val level = i.getIntExtra(android.os.BatteryManager.EXTRA_LEVEL, -1)
            val scale = i.getIntExtra(android.os.BatteryManager.EXTRA_SCALE, 100)
            val pct = if (level >= 0 && scale > 0) level * 100 / scale else 100
            val charging = i.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0) != 0
            val low = !charging && pct <= 15
            pets().forEach { it.charging = charging; it.batteryLow = low }
            if (low && !lowBatteryWarned) { lowBatteryWarned = true; overlay?.lowBattery(pct) }
            if (charging || pct > 20) lowBatteryWarned = false
        }
    }

    // ---------------------------------------------------------------- night, both pets

    /** Once a second: night time, and whether the two pets bump into each other. */
    private var nextPlayAt = 0L
    private val stateLoop = object : Runnable {
        override fun run() {
            val hour = java.time.LocalTime.now().hour
            pets().forEach { it.night = hour < 7; it.calm = inMeeting }
            maybePlayTogether()
            main.postDelayed(this, 1000)
        }
    }

    private fun maybePlayTogether() {
        val a = overlay ?: return
        val b = friend ?: return
        val now = System.currentTimeMillis()
        if (now < nextPlayAt || !a.isFree || !b.isFree || inMeeting) return
        val len = a.pathLength()
        var d = kotlin.math.abs(a.centerAlongPath() - b.centerAlongPath())
        if (prefs.wholeScreen && len > 0) d = minOf(d, len - d)
        if (d > resources.displayMetrics.density * prefs.petSizeDp * 1.1f) return
        nextPlayAt = now + 90_000
        // Play bow at each other, then one runs off and the other chases.
        a.faceToward(b.centerAlongPath()); b.faceToward(a.centerAlongPath())
        a.startPlay(); b.startPlay()
        main.postDelayed({
            val away = if (kotlin.random.Random.nextBoolean()) 1 else -1
            a.startRun(away, 4_000)
            main.postDelayed({ b.startRun(away, 3_800) }, 350)
        }, 2_700)
    }

    private fun startFriend() {
        if (friend != null || !prefs.friendsMode) return
        friend = PetOverlay(overlayContext(), Skins.other(this), primary = false).also { it.show() }
    }

    // ---------------------------------------------------------------- hello after unlock

    private fun maybeGreet() {
        val now = System.currentTimeMillis()
        if (!prefs.greetOnUnlock || screenOffAt == 0L) return
        if (now - screenOffAt < 20 * 60_000L || now - lastGreet < 60 * 60_000L) return
        lastGreet = now
        val tonight = goingWatcher?.concerts?.firstOrNull { it.date == java.time.LocalDate.now() && it.ticket }
        val body = listOfNotNull(tonight?.let { "🤘 Tonight: ${it.artist}!" }, nextMeetingToday).joinToString("\n").ifEmpty { null }
        main.postDelayed({ overlay?.greet(body) }, 600)
    }

    // ---------------------------------------------------------------- Listening Mirror: Going list

    private val goingLoop = object : Runnable {
        override fun run() {
            goingWatcher?.refresh { main.post { checkGoingReminders() } }
            main.postDelayed(this, 30 * 60_000L)
        }
    }
    private val reminderLoop = object : Runnable {
        override fun run() {
            checkGoingReminders()
            main.postDelayed(this, 5 * 60_000L)
        }
    }

    private fun checkGoingReminders() {
        val w = goingWatcher ?: return
        if (!prefs.goingAlerts) return
        val due = com.yoda.pet.logic.Going.reminders(w.concerts, System.currentTimeMillis(), java.time.ZoneId.systemDefault(), prefs.goingSent)
        val r = due.firstOrNull() ?: return
        prefs.goingSent = (prefs.goingSent.toList().takeLast(100) + due.map { it.key }).toSet()
        YodaLog.add(this, "🎟️ ${r.title}")
        overlay?.announceConcert(r.title, r.body, ConcertFeed.APP_URL)
    }

    private var genreLookup: GenreLookup? = null

    /** New song: find its genre (for the dance style), then check the Going list. */
    private fun onSong(song: NowPlaying.Song) {
        val artist = song.artist
        if (artist != null) {
            genreLookup?.lookup(artist, song.title) { r ->
                main.post {
                    pets().forEach { it.setMusicStyle(r.style, r.genre) }
                    YodaLog.add(this, "🎶 ${song.title} — ${r.genre ?: "genre unknown"}${r.style?.let { " → ${it.name.lowercase()}" } ?: ""}")
                }
            }
        } else {
            pets().forEach { it.setMusicStyle(null, null) }
        }
        goingSong(song)
    }

    /** A song is playing by a band on the Going list → "You're seeing them in 12 days!" (once a day per concert). */
    private fun goingSong(song: NowPlaying.Song) {
        val w = goingWatcher ?: return
        if (!prefs.goingAlerts) return
        val artist = song.artist ?: return
        val today = java.time.LocalDate.now()
        val c = com.yoda.pet.logic.Going.match(artist, w.concerts, today) ?: return
        val key = "song:${c.id}:$today"
        if (key in prefs.goingSent) return
        prefs.goingSent = (prefs.goingSent.toList().takeLast(100) + key).toSet()
        val title = if (c.date == today) "🤘 You're seeing ${c.artist} TONIGHT!" else "🎟️ You're seeing ${c.artist} ${com.yoda.pet.logic.Going.whenText(c, today)}!"
        YodaLog.add(this, "🎟️ ${song.title} → ${c.artist} ${com.yoda.pet.logic.Going.whenText(c, today)}")
        overlay?.announceConcert(title, "🎵 ${song.title}\n${com.yoda.pet.logic.Going.where(c)}", ConcertFeed.APP_URL)
    }

    private fun goingLine(artist: String): String? {
        val w = goingWatcher ?: return null
        if (!prefs.goingAlerts) return null
        val today = java.time.LocalDate.now()
        val c = com.yoda.pet.logic.Going.match(artist, w.concerts, today) ?: return null
        return "🎟️ You're seeing them ${com.yoda.pet.logic.Going.whenText(c, today)} — ${com.yoda.pet.logic.Going.where(c)}"
    }

    private val meetingLoop = object : Runnable {
        override fun run() {
            checkMeetings()
            main.postDelayed(this, 30_000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        startInForeground()
        if (!Settings.canDrawOverlays(this)) {
            prefs.yodaEnabled = false
            stopSelf()
            return
        }
        isRunning = true
        goingWatcher = GoingWatcher(this)
        genreLookup = GenreLookup(this)
        overlay = PetOverlay(overlayContext()).also {
            it.onSong = { song -> main.post { onSong(song) } }
            it.goingLine = { artist -> goingLine(artist) }
            it.show()
        }
        startFriend()
        registerReceiver(batteryReceiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        main.post(stateLoop)
        main.postDelayed(goingLoop, 10_000)
        main.postDelayed(reminderLoop, 60_000)
        registerReceiver(screenReceiver, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        })
        runCatching { contentResolver.registerContentObserver(CalendarContract.CONTENT_URI, true, calendarObserver) }
        YodaLog.add(this, "🐾 Yoda started")
        main.post(meetingLoop)
        concertWatcher = ConcertWatcher(this)
        main.postDelayed(concertLoop, 20_000)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stop(this)
            return START_NOT_STICKY
        }
        return START_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        pets().forEach { it.onScreenSizeChanged() }
    }

    override fun onDestroy() {
        isRunning = false
        main.removeCallbacks(meetingLoop)
        main.removeCallbacks(concertLoop)
        main.removeCallbacks(checkNow)
        main.removeCallbacks(stateLoop)
        main.removeCallbacks(goingLoop)
        main.removeCallbacks(reminderLoop)
        runCatching { unregisterReceiver(batteryReceiver) }
        friend?.hide()
        friend = null
        runCatching { contentResolver.unregisterContentObserver(calendarObserver) }
        YodaLog.add(this, "🐾 Yoda stopped")
        runCatching { unregisterReceiver(screenReceiver) }
        overlay?.hide()
        overlay = null
        super.onDestroy()
    }

    /** Android 11+ wants overlay windows created from a window context, not a bare service. */
    private fun overlayContext(): Context {
        if (Build.VERSION.SDK_INT < 30) return this
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY) ?: return this
        return createDisplayContext(display).createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
    }

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Yoda on screen", NotificationManager.IMPORTANCE_MIN).apply {
            description = "Shown while Yoda is walking around your screen."
            setShowBadge(false)
        })
        val openApp = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stopIntent = PendingIntent.getService(this, 1, Intent(this, YodaService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_paw)
            .setContentTitle("${Skins.current(this).name} is on your screen 🐾")
            .setContentText("Tap to open settings")
            .setContentIntent(openApp)
            .addAction(Notification.Action.Builder(null, "Hide ${Skins.current(this).name}", stopIntent).build())
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, n)
        }
    }

    // ---------------------------------------------------------------- calendar

    private fun checkMeetings() {
        val pet = overlay ?: return
        if (!prefs.meetingAlerts) return
        if (!CalendarReader.hasPermission(this)) {
            prefs.calendarStatus = "✗ No calendar permission"
            return
        }
        val now = System.currentTimeMillis()
        val events = try {
            CalendarReader.read(this, now - 10 * 60_000, now + 24 * 3600_000L)
        } catch (e: Exception) {
            prefs.calendarStatus = "✗ Couldn't read the calendar: ${e.message}"
            logCalendar("📅 Couldn't read the calendar: ${e.message}")
            return
        }
        val upcoming = events.filter { !it.allDay && !it.canceled && !it.declined && it.begin > now }
        val fmt = DateFormat.getTimeInstance(DateFormat.SHORT)
        inMeeting = events.any { !it.allDay && !it.canceled && !it.declined && it.begin <= now && now < it.end }
        nextMeetingToday = upcoming.firstOrNull { java.time.Instant.ofEpochMilli(it.begin).atZone(java.time.ZoneId.systemDefault()).toLocalDate() == java.time.LocalDate.now() }
            ?.let { "📅 Next: ${Meetings.displayTitle(it.title)} at ${fmt.format(Date(it.begin))}" }
        prefs.calendarStatus = "✓ Checked at ${fmt.format(Date(now))}. " + (upcoming.firstOrNull()
            ?.let { "Next meeting: ${Meetings.displayTitle(it.title)} at ${fmt.format(Date(it.begin))}" }
            ?: "No meetings in the next 24 hours.")
        val next = upcoming.firstOrNull()
        logCalendar(next?.let {
            "📅 Next meeting: ${Meetings.displayTitle(it.title)} at ${fmt.format(Date(it.begin))} — I'll speak 5 min before"
        } ?: "📅 No meetings in the next 24 hours")
        // Wake up exactly at the 5-minute mark instead of waiting for the next 30 s tick.
        main.removeCallbacks(checkNow)
        if (next != null) {
            val wait = next.begin - Meetings.LEAD_MS - now + 1000
            if (wait in 1..(30 * 60_000L)) main.postDelayed(checkNow, wait)
        }
        val announced = prefs.announcedMeetings
        val due = Meetings.due(events, now, announced)
        if (due.isEmpty()) return
        prefs.announcedMeetings = (announced.toList().takeLast(50) + due.map { it.key }).toSet()
        val e = due.first()
        YodaLog.add(this, "📅 Announced: ${Meetings.displayTitle(e.title)}")
        pet.announceMeeting(Meetings.displayTitle(e.title), Meetings.whenText(e.begin, now, fmt.format(Date(e.begin))), e.location) { openEvent(e) }
    }

    private fun logCalendar(line: String) {
        if (line == lastCalendarSummary) return
        lastCalendarSummary = line
        YodaLog.add(this, line)
    }

    private fun openEvent(e: CalendarEvent) {
        val intent = Intent(Intent.ACTION_VIEW, ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, e.eventId))
            .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, e.begin)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { startActivity(intent) }
    }
}
