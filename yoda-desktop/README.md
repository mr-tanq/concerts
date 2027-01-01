# Yoda for Windows

Yoda (or Koton) lives on the Windows desktop, on top of your windows — same art and
behaviour as the Android app: walks along the bottom (or around the whole screen),
click / double-click / stroke / hold / carry, ball, treats, naps, mischief, dances to
the genre of what's playing on Spotify, and barks 5 minutes before a meeting.

## Install
1. Download `Yoda-Windows.zip`, right-click → **Extract All**.
2. Open the folder and double-click **Yoda.exe**. Windows may say "Windows protected your PC"
   (the app isn't signed): **More info → Run anyway**.
3. Settings open the first time:
   - **Connect Spotify** → log in → Agree.
   - **Calendar**: Google Calendar → ⚙️ Settings → your calendar → "Secret address in iCal format" → paste.
4. The paw icon by the clock: show/hide, switch Yoda/Koton, settings, start with Windows, quit.

## Spotify app (owner, one time)
In developer.spotify.com → **Yoda** → Settings → Redirect URIs, add `http://127.0.0.1:43021/callback`
(next to `yoda-pet://spotify-callback` for the phone). Friends are added under User Management.

## Develop
`npm install`, `npm test` (logic), `npm start` (run), `npm run package:win` (→ `dist/Yoda-Windows.zip`).
Email isn't included: reading Gmail on a PC needs a Google-verified app or weekly re-login.
