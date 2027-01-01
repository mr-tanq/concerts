package com.yoda.pet

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt

/** Setup screen: permissions, Spotify, and the big Start/Hide button. */
class MainActivity : Activity() {

    private lateinit var prefs: Prefs
    private lateinit var spotify: SpotifyClient
    private lateinit var list: LinearLayout
    private var spotifyAdvanced = false

    private val ink = Color.parseColor("#3B2416")
    private val muted = Color.parseColor("#7A5A48")
    private val brown = Color.parseColor("#6B3A23")
    private val cream = Color.parseColor("#FFF4E6")
    private val green = Color.parseColor("#2E7D32")

    private fun dp(v: Int) = (v * resources.displayMetrics.density).roundToInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        spotify = SpotifyClient(this)
        window.statusBarColor = cream
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(40))
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(cream)
            fitsSystemWindows = true
            addView(list)
        })
    }

    private var emailStatusView: TextView? = null
    private var calendarStatusView: TextView? = null
    private var logView: TextView? = null
    private val ticker = android.os.Handler(android.os.Looper.getMainLooper())
    private val refresher = object : Runnable {
        override fun run() { refreshLive(); ticker.postDelayed(this, 2000) }
    }

    private fun refreshLive() {
        emailStatusView?.text = emailStatus()
        calendarStatusView?.text = calendarStatus()
        logView?.text = logText()
    }

    private fun logText(): String = YodaLog.lines(this).joinToString("\n").ifEmpty { "Nothing yet." }

    override fun onPause() {
        super.onPause()
        ticker.removeCallbacks(refresher)
    }

    override fun onResume() {
        super.onResume()
        if (hasGmailAccess && !GmailListener.connected) GmailListener.rebind(this)
        render()
        ticker.postDelayed(refresher, 2000)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        render()
    }

    // ---------------------------------------------------------------- state

    private val canOverlay get() = Settings.canDrawOverlays(this)
    private val hasCalendar get() = checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED
    private val hasNotifications get() = Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    private val hasGmailAccess: Boolean
        get() {
            val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners") ?: return false
            val me = ComponentName(this, GmailListener::class.java)
            return flat.split(':').mapNotNull { ComponentName.unflattenFromString(it) }.any { it == me }
        }
    private val unrestrictedBattery get() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    // ---------------------------------------------------------------- UI

    private fun render() {
        list.removeAllViews()

        list.addView(ImageView(this).apply {
            setImageResource(Skins.drawable(this@MainActivity, Skins.current(this@MainActivity), "sit"))
            adjustViewBounds = true
        }, LinearLayout.LayoutParams(dp(110), dp(190)).apply { gravity = Gravity.CENTER_HORIZONTAL })
        list.addView(text("Yoda", 30f, ink, bold = true, center = true))
        list.addView(text("Your little French bulldog who lives at the bottom of your screen.", 15f, muted, center = true).apply {
            setPadding(0, dp(4), 0, dp(20))
        })

        val running = YodaService.isRunning
        list.addView(bigButton(if (running) "Hide ${Skins.current(this).name}" else "Show ${Skins.current(this).name} 🐾", enabled = canOverlay || running) {
            if (running) YodaService.stop(this) else {
                if (!hasNotifications && Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2)
                YodaService.start(this)
            }
            list.postDelayed({ render() }, 400)
        })
        if (!canOverlay) list.addView(text("First allow “Display over other apps” below.", 13f, muted, center = true).apply { setPadding(0, dp(6), 0, 0) })

        section("Permissions")
        step("Display over other apps", "So Yoda can walk on top of your other apps.", canOverlay) {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        }
        step("Calendar", "Meeting reminders 5 minutes before, from Google Calendar on this phone.", hasCalendar) {
            requestPermissions(arrayOf(Manifest.permission.READ_CALENDAR), 1)
        }
        step("Gmail alerts (notification access)",
            "Lets Yoda see new-mail notifications (Gmail, Outlook, Samsung Email…) to tell you who wrote. " +
                "If Android says “Restricted setting”: open App info for Yoda → ⋮ → Allow restricted settings, then try again.",
            hasGmailAccess) {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
        if (Build.VERSION.SDK_INT >= 33) {
            step("Notifications", "Needed for the small “Yoda is on your screen” notification.", hasNotifications) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2)
            }
        }
        step("Run in background", "Stops the battery saver from sending Yoda home.", unrestrictedBattery) {
            @Suppress("BatteryLife")
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }

        section("Spotify")
        if (spotify.isConnected) {
            list.addView(text("✓ Connected${prefs.spotifyUser?.let { " as $it" } ?: ""}. Double-tap ${Skins.current(this).name} to hear a random song from your Liked Songs.", 14f, green))
            list.addView(smallButton("Disconnect Spotify") { spotify.disconnect(); render() })
        } else {
            list.addView(text("Double-tap ${Skins.current(this).name} and ${Skins.current(this).he} plays a random song from your Liked Songs.", 14f, ink).apply { setPadding(0, 0, 0, dp(10)) })
            list.addView(bigButton("Connect Spotify 🎵", enabled = true) {
                prefs.spotifyProblem = null
                startActivity(Intent(Intent.ACTION_VIEW, spotify.authorizeUri()))
            })
            list.addView(text("Opens Spotify's page — log in and tap Agree. That's it.", 13f, muted, center = true).apply { setPadding(0, dp(6), 0, 0) })
            prefs.spotifyProblem?.let {
                list.addView(text("⚠️ $it", 13f, Color.parseColor("#B3261E")).apply { setPadding(0, dp(8), 0, 0) })
            }
        }
        // Technical options, folded away so a friend only ever sees the one button.
        list.addView(text(if (spotifyAdvanced) "Advanced ▴" else "Advanced ▾", 12f, muted).apply {
            setPadding(0, dp(12), 0, dp(4))
            setOnClickListener { spotifyAdvanced = !spotifyAdvanced; render() }
        })
        if (spotifyAdvanced) {
            list.addView(text("Use a different Spotify app (developer.spotify.com, Redirect URI ${SpotifyClient.REDIRECT_URI}): paste its Client ID. Leave empty for the built-in Yoda app.", 12f, muted))
            list.addView(android.widget.EditText(this).apply {
                hint = "Spotify Client ID"
                setText(prefs.spotifyClientId.orEmpty())
                setSingleLine()
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setOnFocusChangeListener { _, has ->
                    if (!has) {
                        val v = text.toString().trim()
                        if (v != prefs.spotifyClientId.orEmpty()) {
                            prefs.spotifyClientId = v
                            spotify.disconnect() // a different app needs a fresh sign-in
                            Toast.makeText(this@MainActivity, if (v.isEmpty()) "Using the built-in Spotify app." else "Saved — now tap Connect Spotify.", Toast.LENGTH_SHORT).show()
                            render()
                        }
                    }
                }
            })
        }

        section("Alerts")
        toggle("Email alerts", "Tell me who new Gmail is from.", prefs.emailAlerts) { prefs.emailAlerts = it }
        emailStatusView = text(emailStatus(), 13f, muted).apply { setPadding(dp(4), 0, dp(4), dp(4)) }
        list.addView(emailStatusView)
        list.addView(smallButton("Test email bubble") {
            if (!YodaService.isRunning) {
                Toast.makeText(this, "Show ${Skins.current(this).name} first.", Toast.LENGTH_SHORT).show()
            } else {
                PetBus.post { it.announceEmail("${Skins.current(this).name} (test)", "This is how a new email will look", null, force = true) }
                Toast.makeText(this, "Look at ${Skins.current(this).name} 🐾", Toast.LENGTH_SHORT).show()
            }
        })
        toggle("Meeting reminders", "Speech bubble 5 minutes before a meeting.", prefs.meetingAlerts) { prefs.meetingAlerts = it }
        calendarStatusView = text(calendarStatus(), 13f, muted).apply { setPadding(dp(4), 0, dp(4), dp(4)) }
        list.addView(calendarStatusView)
        list.addView(smallButton("Test meeting bubble") { testMeeting() })

        // Only for phones with Listening Mirror (the owner's concert lists); hidden on a friend's phone.
        if (prefs.hasListeningMirror || prefs.concertAlerts || prefs.goingAlerts) {
            section("Listening Mirror")
            toggle("New concerts 🎸", "When a new concert lands in your Deciding deck, Yoda tells you (checks every 15 min).", prefs.concertAlerts) { prefs.concertAlerts = it }
            toggle("Going list 🎟️", "“You're seeing them in 12 days!” when a song by a band you'll see plays, the evening before, and 2 hours before doors.", prefs.goingAlerts) { prefs.goingAlerts = it }
        }

        section("Other notifications")
        list.addView(text("Pick apps whose notifications ${Skins.current(this).name} reads out — WhatsApp, Messenger, Instagram… An app shows up here after it has sent at least one notification. Websites in Chrome appear by their address.", 13f, muted).apply { setPadding(0, 0, 0, dp(6)) })
        val apps = OtherApps.seen(this)
        if (apps.isEmpty()) {
            list.addView(text(if (hasGmailAccess) "No app notifications seen yet." else "Needs notification access (see Permissions above).", 13f, muted))
        }
        apps.forEach { app ->
            toggle(app.label, app.lastTitle?.let { "Last: $it" } ?: app.key, app.key in prefs.forwardApps) { on ->
                val now = prefs.forwardApps.toMutableSet()
                if (on) now += app.key else now -= app.key
                prefs.forwardApps = now
            }
        }

        // Avoid getting the same alert twice: the app's own pop-up and Yoda's bubble.
        val doubled = buildList {
            if (prefs.emailAlerts) add("Gmail" to "com.google.android.gm")
            apps.filter { it.key in prefs.forwardApps }.forEach { add(it.label to it.key.substringBefore('|')) }
        }.distinctBy { it.second }.filter { isInstalled(it.second) }
        if (doubled.isNotEmpty()) {
            section("Only Yoda's alerts")
            list.addView(text(
                "To stop getting each alert twice, turn OFF “Notification pop-up” (Samsung) or “Pop on screen” for these apps. " +
                    "Keep Lock screen and the notification list ON — then when the screen is off nothing is lost, and when you're using the phone you only see Yoda.",
                13f, muted).apply { setPadding(0, 0, 0, dp(6)) })
            doubled.forEach { (label, pkg) ->
                list.addView(smallButton("$label: pop-up settings") { openAppNotificationSettings(pkg) })
            }
        }

        if (hasCalendar) {
            section("Calendars for meeting reminders")
            list.addView(text("Only meetings from the calendars switched on here. Turn off old accounts you don't use.", 13f, muted).apply { setPadding(0, 0, 0, dp(6)) })
            val cals = runCatching { CalendarReader.calendars(this) }.getOrDefault(emptyList())
            if (cals.isEmpty()) list.addView(text("No calendars found on this phone.", 13f, muted))
            val selected = CalendarReader.selectedIds(this)
            cals.forEach { cal ->
                toggle(cal.name, cal.account, cal.id in selected) { on ->
                    val now = CalendarReader.selectedIds(this).toMutableSet()
                    if (on) now += cal.id else now -= cal.id
                    prefs.calendarIds = now.map { it.toString() }.toSet()
                }
            }
        }

        section("Walking")
        toggle("Walk around the whole screen", "Bottom, up the side, across the top and back down. Off = only along the bottom.", prefs.wholeScreen) { prefs.wholeScreen = it }
        toggle("Dance to the music 🎶", "Moves to the genre: headbang for metal, air guitar for rock, dance for pop/electronic/hip-hop, tango for latin, chill for jazz & mellow songs.", prefs.danceToMusic) { prefs.danceToMusic = it }

        section("Fun")
        toggle("Both pets on screen 🐶🐶", "Yoda and Koton walk together — when they meet they play and chase each other.", prefs.friendsMode) {
            prefs.friendsMode = it
            if (YodaService.isRunning) { YodaService.stop(this); YodaService.start(this) }
        }
        toggle("Say hello when I unlock", "After the phone was put away for 20+ minutes (at most once an hour), with your next meeting.", prefs.greetOnUnlock) { prefs.greetOnUnlock = it }
        toggle("Christmas hat 🎄", "1 December – 6 January, once the Santa-hat pictures are in the app.", prefs.seasonal) {
            prefs.seasonal = it
            if (YodaService.isRunning) { YodaService.stop(this); YodaService.start(this) }
        }

        section("Pet")
        list.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            Skins.ALL.forEach { sk ->
                val ready = Skins.isReady(this@MainActivity, sk)
                val selected = Skins.current(this@MainActivity).id == sk.id
                addView(pill(if (ready) sk.name else "${sk.name} (soon)", selected) {
                    if (!ready) {
                        Toast.makeText(this@MainActivity, "${sk.name}'s pictures aren't in the app yet.", Toast.LENGTH_SHORT).show()
                        return@pill
                    }
                    prefs.skin = sk.id
                    if (YodaService.isRunning) { YodaService.stop(this@MainActivity); YodaService.start(this@MainActivity) }
                    render()
                }.apply { alpha = if (ready) 1f else 0.5f },
                    LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(8) })
            }
        })

        section("Size")
        val sizes = listOf("Small" to 72, "Medium" to 96, "Large" to 128)
        list.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            sizes.forEach { (label, size) ->
                val selected = prefs.petSizeDp == size
                addView(pill(label, selected) {
                    prefs.petSizeDp = size
                    if (YodaService.isRunning) { YodaService.stop(this@MainActivity); YodaService.start(this@MainActivity) }
                    render()
                }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(8) })
            }
        })

        section("What Yoda noticed")
        list.addView(text("Newest first. If an alert didn't show up, this says why.", 13f, muted).apply { setPadding(0, 0, 0, dp(6)) })
        logView = text(logText(), 12f, ink).apply {
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            background = card()
        }
        list.addView(logView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        list.addView(smallButton("Clear") { YodaLog.clear(this); refreshLive() })

        section("How to use")
        val pet = Skins.current(this)
        list.addView(text(
            "• Tap ${pet.name}: ${pet.he} tells you which song is playing.\n" +
                "• Double-tap ${pet.name}: ${pet.he} jumps and plays one of your favourite songs.\n" +
                "• Hold ${pet.name}: email alerts on/off and where ${pet.he} walks.\n" +
                "• Hold ${pet.name}, then move your finger to carry ${pet.him} anywhere — ${pet.he} lands on the nearest edge.\n" +
                "• Stroke ${pet.name} with your finger to pet ${pet.him}. Shake the phone and ${pet.he} gets dizzy.\n" +
                "• Hold ${pet.name} and let go for the menu: throw the ball 🎾, give a treat 🦴.\n" +
                "• When music plays ${pet.he} moves to the genre: headbang, air guitar, dance, tango or chill 🎶\n" +
                "• 5 minutes before a meeting ${pet.he} barks and tells you what it is.\n" +
                "• When new email arrives ${pet.he} brings you an envelope and tells you who it's from, with an Open it button.\n" +
                "• To hide ${pet.him}: the “Hide ${pet.name}” button above or in ${pet.his} notification.",
            14f, ink))
    }

    private fun calendarStatus(): String = when {
        !hasCalendar -> "✗ Calendar permission is off (see Permissions above)"
        !YodaService.isRunning -> "Yoda checks your calendar while she's on screen."
        else -> prefs.calendarStatus ?: "Checking…"
    }

    /** Shows the next meeting today as a reminder bubble, right now. */
    private fun testMeeting() {
        if (!YodaService.isRunning) { Toast.makeText(this, "Show ${Skins.current(this).name} first.", Toast.LENGTH_SHORT).show(); return }
        if (!hasCalendar) { Toast.makeText(this, "Allow Calendar first.", Toast.LENGTH_SHORT).show(); return }
        val now = System.currentTimeMillis()
        val next = try {
            CalendarReader.read(this, now, now + 24 * 3600_000L).firstOrNull { !it.allDay && !it.canceled && !it.declined && it.begin > now }
        } catch (e: Exception) {
            Toast.makeText(this, "Couldn't read the calendar: ${e.message}", Toast.LENGTH_LONG).show(); return
        }
        val clock = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(next?.begin ?: now))
        PetBus.post { pet ->
            if (next == null) {
                pet.announceMeeting("No meetings in the next 24 hours", "(this is a test)", null) {}
            } else {
                pet.announceMeeting(com.yoda.pet.logic.Meetings.displayTitle(next.title),
                    com.yoda.pet.logic.Meetings.whenText(next.begin, now, clock) + " (test)", next.location) {
                    val i = Intent(Intent.ACTION_VIEW, android.content.ContentUris.withAppendedId(android.provider.CalendarContract.Events.CONTENT_URI, next.eventId))
                        .putExtra(android.provider.CalendarContract.EXTRA_EVENT_BEGIN_TIME, next.begin)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    runCatching { startActivity(i) }
                }
            }
        }
        Toast.makeText(this, "Look at ${Skins.current(this).name} 🐾", Toast.LENGTH_SHORT).show()
    }

    private fun emailStatus(): String {
        val fmt = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT)
        val listener = when {
            !hasGmailAccess -> "✗ Notification access is off (see Permissions above)"
            GmailListener.connected -> "✓ Listening for Gmail"
            else -> "… Access is on but Android hasn't connected Yoda yet. Turn the access off and on again, or restart the phone."
        }
        val last = prefs.lastMailSeen?.let { "Last Gmail notification: $it (${fmt.format(java.util.Date(prefs.lastMailSeenAt))})" }
            ?: "No Gmail notification seen yet. Check that Gmail notifications are on (Gmail → Settings → your account → Notifications: All)."
        return "$listener\n$last"
    }

    private fun isInstalled(pkg: String) = runCatching { packageManager.getApplicationInfo(pkg, 0); true }.getOrDefault(false)

    /** Opens Android's notification settings page for one app. */
    private fun openAppNotificationSettings(pkg: String) {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, pkg)
        runCatching { startActivity(intent) }.onFailure {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$pkg")))
        }
    }

    private fun section(title: String) {
        list.addView(text(title.uppercase(), 12f, muted, bold = true).apply {
            letterSpacing = 0.08f
            setPadding(0, dp(28), 0, dp(8))
        })
    }

    private fun step(title: String, detail: String, done: Boolean, action: () -> Unit) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = card()
        }
        val texts = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(text((if (done) "✓ " else "") + title, 15f, if (done) green else ink, bold = true))
            addView(text(detail, 13f, muted))
        }
        row.addView(texts, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        if (!done) row.addView(pill("Allow", true, action), LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { marginStart = dp(10) })
        list.addView(row, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(8) })
    }

    private fun toggle(title: String, detail: String, on: Boolean, onChange: (Boolean) -> Unit) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(14), dp(10), dp(8), dp(10))
            background = card()
        }
        row.addView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(text(title, 15f, ink, bold = true))
            addView(text(detail, 13f, muted))
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(Switch(this).apply {
            isChecked = on
            setOnCheckedChangeListener { _, v -> onChange(v) }
        })
        list.addView(row, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(8) })
    }

    private fun card() = GradientDrawable().apply {
        setColor(Color.WHITE)
        cornerRadius = dp(14).toFloat()
        setStroke(dp(1), Color.parseColor("#EAD9C6"))
    }

    private fun text(s: String, sp: Float, color: Int, bold: Boolean = false, center: Boolean = false) = TextView(this).apply {
        text = s
        setTextColor(color)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        if (center) gravity = Gravity.CENTER_HORIZONTAL
    }

    private fun bigButton(label: String, enabled: Boolean, onClick: () -> Unit) = TextView(this).apply {
        text = label
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        typeface = Typeface.DEFAULT_BOLD
        setPadding(dp(16), dp(16), dp(16), dp(16))
        background = GradientDrawable().apply { setColor(brown); cornerRadius = dp(28).toFloat() }
        alpha = if (enabled) 1f else 0.4f
        setOnClickListener {
            if (enabled) onClick()
            else Toast.makeText(this@MainActivity, "Allow “Display over other apps” first.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun smallButton(label: String, onClick: () -> Unit) = pill(label, true, onClick).apply {
        (layoutParams as? LinearLayout.LayoutParams)?.topMargin = dp(10)
    }.let { v ->
        LinearLayout(this).apply {
            setPadding(0, dp(10), 0, 0)
            addView(v)
        }
    }

    private fun pill(label: String, filled: Boolean, onClick: () -> Unit) = TextView(this).apply {
        text = label
        gravity = Gravity.CENTER
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        typeface = Typeface.DEFAULT_BOLD
        setPadding(dp(16), dp(10), dp(16), dp(10))
        setTextColor(if (filled) Color.WHITE else brown)
        background = GradientDrawable().apply {
            setColor(if (filled) brown else Color.WHITE)
            cornerRadius = dp(20).toFloat()
            setStroke(dp(1), brown)
        }
        setOnClickListener { onClick() }
    }
}
