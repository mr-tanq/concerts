# Yoda — a desktop pet for Android

A small chocolate French bulldog who walks around the edges of the phone
screen (or just along the bottom), on top of other apps.

| You do | Yoda does |
|---|---|
| Tap her | Speech bubble with the song playing now — from any music app on the phone, or your Spotify account on any device |
| Double-tap her | Jumps and plays a random song from your Spotify Liked Songs (top tracks if you have none) |
| Hold her | Menu: **Email alerts on/off**, **Walk: whole screen / bottom only** |
| Drag her | Pick her up and drop her anywhere; she lands on the nearest edge and walks on |
| — | 5 minutes before a Google Calendar meeting: speech bubble with the meeting, time and place (**Open** / **Got it**) |
| — | New Gmail: "New email from …" with the subject and an **Open it** button |
| Nothing for a while | Stands, sits, and eventually naps |
| Rub her back and forth | Gets petted (happy face) |
| Shake the phone | Gets dizzy |
| Hold → 🎾 / 🦴 | Throw a ball (she fetches it) / give a treat |
| A song by a band on your Going list | "You're seeing them in 12 days!" |
| Concert with a ticket | Reminder the evening before and 2 h before doors |
| Unlock after 20+ min | "You're back!" with your next meeting |
| Night, meetings, charging, low battery | Sleepier at night, quiet in meetings, naps while charging, tired below 15 % |
| Both pets on | Yoda and Koton walk together, play-bow and chase when they meet |

Skins: Yoda and Koton (`<skin>_<pose>_N` images). Extras (`play`, `run`, `runball`, `pet`, `eat`, `dizzy`, `tired`, `peek`, `sock`, `tail`, `guitar`) are used once a pet has its own pictures for them, with a fallback until then; `<skin>_xmas_<pose>` (Santa hat) is preferred 1 Dec – 6 Jan.

## Install

1. Download `yoda.apk` from the
   [yoda-latest release](https://github.com/mr-tanq/concerts/releases/tag/yoda-latest)
   on the phone and open it (allow installing from your browser if asked).
2. Open **Yoda** and tap **Allow** on each step:
   - *Display over other apps* — required.
   - *Calendar* — meeting reminders (reads the calendars synced to the phone, so Google Calendar works without a Google sign-in).
   - *Gmail alerts* — notification access. On Android 13+ a sideloaded app first shows
     "Restricted setting": go to **Settings → Apps → Yoda → ⋮ → Allow restricted settings**, then try again.
     Gmail's own notifications must be on.
   - *Notifications* and *Run in background* — keep Yoda alive.
3. **Spotify** (one time): on <https://developer.spotify.com/dashboard>, open your app → Settings →
   add the Redirect URI `yoda-pet://spotify-callback` → Save. Then tap **Connect Spotify** in Yoda.
   - Playing a chosen song needs Spotify **Premium**. On Free, Yoda opens the song in Spotify instead.
   - If the app is in Development mode, your Spotify account must be listed under *User Management*.
4. Tap **Show Yoda 🐾**.

## Giving it to a friend

Send the same APK. Everything personal is read from their own phone (email, calendar, notifications, music).
- **Listening Mirror** options (new concerts, Going list) only appear and switch on when the Listening Mirror
  Companion is installed, so a friend doesn't get your concerts.
- **Spotify**: add their Spotify email under developer.spotify.com → your app → User Management, or they create
  their own app there (Redirect URI `yoda-pet://spotify-callback`) and paste its Client ID in the app.

## How it works

- `PetOverlay` — two `TYPE_APPLICATION_OVERLAY` windows (the dog, the speech bubble); walk cycle at ~7 fps, movement at 30 fps, paused while the screen is off.
- `logic/Perimeter` — the path around the screen edges: position, window size and rotation per edge, and where a dropped Yoda lands.
- `YodaService` — foreground service that keeps her on screen and checks `CalendarContract.Instances` every 30 s.
- `GmailListener` — `NotificationListenerService` that reads only Gmail's notifications (sender = title, subject = text). Nothing is stored or sent anywhere.
- `SpotifyClient` — Spotify Web API with PKCE sign-in (Client ID only, no secret, no Spotify SDK).
- No third-party libraries.

Build locally: `./gradlew :app:testDebugUnitTest :app:assembleDebug` (needs the Android SDK; set `sdk.dir` in `local.properties`).
Sprites were cut out of the supplied artwork into `app/src/main/res/drawable-nodpi/`.
