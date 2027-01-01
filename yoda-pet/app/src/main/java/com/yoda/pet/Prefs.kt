package com.yoda.pet

import android.content.Context

class Prefs(context: Context) {
    companion object {
        const val LISTENING_MIRROR_COMPANION = "com.listeningmirror.companion"
    }

    private val app = context.applicationContext

    /**
     * Listening Mirror features read the owner's own concert lists, so they're
     * only on by default on a phone that has the Listening Mirror Companion.
     * On a friend's phone they stay off (and hidden) unless switched on.
     */
    val hasListeningMirror: Boolean
        get() = runCatching { app.packageManager.getApplicationInfo(LISTENING_MIRROR_COMPANION, 0); true }.getOrDefault(false)

    private val sp = context.applicationContext.getSharedPreferences("yoda", Context.MODE_PRIVATE)

    var yodaEnabled: Boolean
        get() = sp.getBoolean("enabled", false)
        set(v) = sp.edit().putBoolean("enabled", v).apply()

    var emailAlerts: Boolean
        get() = sp.getBoolean("email_alerts", true)
        set(v) = sp.edit().putBoolean("email_alerts", v).apply()

    var meetingAlerts: Boolean
        get() = sp.getBoolean("meeting_alerts", true)
        set(v) = sp.edit().putBoolean("meeting_alerts", v).apply()

    /** Walk around all four edges of the screen (false = only along the bottom). */
    var wholeScreen: Boolean
        get() = sp.getBoolean("whole_screen", true)
        set(v) = sp.edit().putBoolean("whole_screen", v).apply()

    var danceToMusic: Boolean
        get() = sp.getBoolean("dance_music", true)
        set(v) = sp.edit().putBoolean("dance_music", v).apply()

    /** Christmas hat in December (when the art exists). */
    var seasonal: Boolean
        get() = sp.getBoolean("seasonal", true)
        set(v) = sp.edit().putBoolean("seasonal", v).apply()

    /** Both pets on screen at once. */
    var friendsMode: Boolean
        get() = sp.getBoolean("friends", false)
        set(v) = sp.edit().putBoolean("friends", v).apply()

    /** Say hello when the phone is unlocked after a while. */
    var greetOnUnlock: Boolean
        get() = sp.getBoolean("greet_unlock", true)
        set(v) = sp.edit().putBoolean("greet_unlock", v).apply()

    /** Listening Mirror Going list: song-by-a-band-you'll-see and concert-day reminders. */
    var goingAlerts: Boolean
        get() = sp.getBoolean("going_alerts", hasListeningMirror)
        set(v) = sp.edit().putBoolean("going_alerts", v).apply()
    var goingJson: String?
        get() = sp.getString("going_json", null)
        set(v) = sp.edit().putString("going_json", v).apply()
    var goingEtag: String?
        get() = sp.getString("going_etag", null)
        set(v) = sp.edit().putString("going_etag", v).apply()
    var goingSent: Set<String>
        get() = sp.getStringSet("going_sent", emptySet())?.toSet() ?: emptySet()
        set(v) = sp.edit().putStringSet("going_sent", v).apply()

    /** Optional: someone else's Spotify app Client ID (e.g. a friend using this app). */
    var spotifyClientId: String?
        get() = sp.getString("sp_client_id", null)?.takeIf { it.isNotBlank() }
        set(v) = sp.edit().putString("sp_client_id", v?.trim()).apply()

    /** Which pet is on screen: "yoda" or "koton". */
    var skin: String
        get() = sp.getString("skin", "yoda") ?: "yoda"
        set(v) = sp.edit().putString("skin", v).apply()

    /** Yoda's height on screen, in dp. */
    var petSizeDp: Int
        get() = sp.getInt("pet_size_dp", 96)
        set(v) = sp.edit().putInt("pet_size_dp", v).apply()

    /** Calendar ids Yoda reads; null = not chosen yet (use the visible ones). */
    var calendarIds: Set<String>?
        get() = sp.getStringSet("calendar_ids", null)?.toSet()
        set(v) = sp.edit().apply { if (v == null) remove("calendar_ids") else putStringSet("calendar_ids", v) }.apply()

    var announcedMeetings: Set<String>
        get() = sp.getStringSet("announced", emptySet()) ?: emptySet()
        set(v) = sp.edit().putStringSet("announced", v).apply()

    var calendarStatus: String?
        get() = sp.getString("cal_status", null)
        set(v) = sp.edit().putString("cal_status", v).apply()

    // Listening Mirror
    var concertAlerts: Boolean
        get() = sp.getBoolean("concert_alerts", hasListeningMirror)
        set(v) = sp.edit().putBoolean("concert_alerts", v).apply()
    var seenConcertIds: Set<String>
        get() = sp.getStringSet("concert_seen", emptySet())?.toSet() ?: emptySet()
        set(v) = sp.edit().putStringSet("concert_seen", v).apply()
    var concertFeedReady: Boolean
        get() = sp.getBoolean("concert_ready", false)
        set(v) = sp.edit().putBoolean("concert_ready", v).apply()
    var concertEtag: String?
        get() = sp.getString("concert_etag", null)
        set(v) = sp.edit().putString("concert_etag", v).apply()

    /** Apps (package, or "package|site" for browsers) whose notifications Yoda reads out. */
    var forwardApps: Set<String>
        get() = sp.getStringSet("forward_apps", null)?.toSet() ?: setOf(LISTENING_MIRROR_COMPANION)
        set(v) = sp.edit().putStringSet("forward_apps", v).apply()
    /** JSON object: key -> {label, last, at} for apps that have sent notifications. */
    var seenApps: String
        get() = sp.getString("seen_apps", "{}") ?: "{}"
        set(v) = sp.edit().putString("seen_apps", v).apply()

    // Email alert diagnostics (shown in the app)
    var lastMailSeen: String?
        get() = sp.getString("mail_last", null)
        set(v) = sp.edit().putString("mail_last", v).apply()
    var lastMailSeenAt: Long
        get() = sp.getLong("mail_last_at", 0)
        set(v) = sp.edit().putLong("mail_last_at", v).apply()
    var mailListenerConnectedAt: Long
        get() = sp.getLong("mail_conn_at", 0)
        set(v) = sp.edit().putLong("mail_conn_at", v).apply()

    // Spotify session
    var spotifyAccess: String?
        get() = sp.getString("sp_access", null)
        set(v) = sp.edit().putString("sp_access", v).apply()
    var spotifyRefresh: String?
        get() = sp.getString("sp_refresh", null)
        set(v) = sp.edit().putString("sp_refresh", v).apply()
    var spotifyExpiresAt: Long
        get() = sp.getLong("sp_expires", 0)
        set(v) = sp.edit().putLong("sp_expires", v).apply()
    var spotifyVerifier: String?
        get() = sp.getString("sp_verifier", null)
        set(v) = sp.edit().putString("sp_verifier", v).apply()
    var spotifyState: String?
        get() = sp.getString("sp_state", null)
        set(v) = sp.edit().putString("sp_state", v).apply()
    var spotifyUser: String?
        get() = sp.getString("sp_user", null)
        set(v) = sp.edit().putString("sp_user", v).apply()

    /** Why the last Spotify sign-in failed, in plain words (shown under the Connect button). */
    var spotifyProblem: String?
        get() = sp.getString("sp_problem", null)
        set(v) = sp.edit().putString("sp_problem", v).apply()

    /** Which Spotify app (Client ID) the saved sign-in belongs to. */
    var spotifyClientUsed: String?
        get() = sp.getString("sp_client_used", null)
        set(v) = sp.edit().putString("sp_client_used", v).apply()

    fun clearSpotify() {
        sp.edit().remove("sp_access").remove("sp_refresh").remove("sp_expires")
            .remove("sp_verifier").remove("sp_state").remove("sp_user").remove("sp_client_used").apply()
    }
}
