package com.listeningmirror.companion.logic.recorder

/**
 * The text the owner accepts before recording starts. Pure, so tests can
 * pin what it promises. Any material change must raise [VERSION]: settings
 * accepted under an older version no longer record until accepted again.
 */
object RecorderDisclosure {
    /** v2 adds the Spotify private-session limitation. v3 adds songs recognized by Ambient mode. */
    const val VERSION = 3

    const val TEXT =
        "When on, the Companion keeps a private log of what you play in Spotify, YouTube Music and YouTube on " +
            "this phone: artist, title, album, how long you actually listened, and when. It reads the same media " +
            "information it already shows on the Mirror; it does not listen to audio for this.\n\n" +
            "It also logs the songs Ambient mode recognizes around you (radio, TV, a room), while Ambient is on: " +
            "artist, title, album, when, and for how long the song kept being recognized. These count like any " +
            "other listening. Ambient only listens while this phone plays nothing itself, so a song is not logged " +
            "twice; it does not keep any audio. Turn the Ambient source off to leave them out.\n\n" +
            "Spotify private sessions are NOT detected. Android does not tell apps whether a Spotify session is " +
            "private, so music you play in a private session is recorded like any other. To keep it out of the " +
            "log, turn the Spotify source (or recording) off before you start a private session.\n\n" +
            "The log stays on this phone, in storage that is excluded from Android backups. It is not uploaded to " +
            "Listening Mirror or anywhere else. Other media apps are not recorded. " +
            "Recording is off until you turn it on."

    const val CONSENT_FOOTER =
        "You can turn this off, switch Spotify off for private sessions, export or delete everything at any time."
}
