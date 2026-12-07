package com.listeningmirror.companion.logic.recorder

/**
 * The text the owner accepts before recording starts. Pure, so tests can
 * pin what it promises. Any material change must raise [VERSION]: settings
 * accepted under an older version no longer record until accepted again.
 */
object RecorderDisclosure {
    /** v2 adds the Spotify private-session limitation. */
    const val VERSION = 2

    const val TEXT =
        "When on, the Companion keeps a private log of what you play in Spotify, YouTube Music and YouTube on " +
            "this phone: artist, title, album, how long you actually listened, and when. It reads the same media " +
            "information it already shows on the Mirror; it does not listen to audio for this.\n\n" +
            "Spotify private sessions are NOT detected. Android does not tell apps whether a Spotify session is " +
            "private, so music you play in a private session is recorded like any other. To keep it out of the " +
            "log, turn the Spotify source (or recording) off before you start a private session.\n\n" +
            "The log stays on this phone, in storage that is excluded from Android backups. It is not uploaded to " +
            "Listening Mirror or anywhere else. Other media apps and ambient recognitions are not recorded. " +
            "Recording is off until you turn it on."

    const val CONSENT_FOOTER =
        "You can turn this off, switch Spotify off for private sessions, export or delete everything at any time."
}
