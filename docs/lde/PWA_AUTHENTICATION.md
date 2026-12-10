# Listening Vault sign-in in the installed PWA

Open Listening Mirror from its Chrome home-screen icon. In Settings → Listening Vault, request a sign-in link using the existing owner email. Open the email link in Chrome on the same device, then return to Listening Mirror. Select **Remember me on this device** before requesting the link if this is a trusted personal device and you want to stay signed in after restarting the app. The option starts unchecked.

## Session behavior

- A normal browser request keeps its PKCE verifier in the requesting tab. An installed PWA request keeps a short-lived verifier in the Chrome profile's site storage so a new standalone window can finish after the old process has closed. The verifier expires after one hour and is removed when claimed, replaced, cancelled or next checked after expiry. The email callback is stripped from the address and parks only the request ID and one-time code for up to five minutes. It reports success after the app completes the exchange.
- The email tab and installed app must share the same origin and Chrome profile. A separate browser, private session, work profile or isolated mail WebView cannot deliver the handoff. Use the same Chrome profile as the installation. If the link expires or is consumed while the app loses its connection, request a fresh link.
- The access token stays in memory. An unchecked session uses tab-scoped storage for its refresh token. With Remember me, the refresh token and owner/session identifiers survive normal browser and PWA restarts in that profile until sign-out, server rejection or site-data removal. An offline refresh failure keeps the remembered credential for retry when online.
- The app exchanges the latest refresh token on demand when its access token is missing or near expiry. The Web Locks API serializes exchanges across Chrome and the PWA. Each exchange reads storage again after acquiring the lock and stores the rotated credential before another context can use it. If Chrome terminates a process after the server rotates the token but before it writes the reply, recovery depends on Supabase accepting the previous token under its refresh-token reuse rules. If the server refuses it, sign in again.
- Sign-out publishes a revision that immediately invalidates saved credentials, pending requests and stale in-flight work across the profile. It clears the stored credential and attempts to revoke the session with Supabase. Server revocation requires connectivity. Vault response caches remain in memory and are invalidated with the session epoch. Authenticated API responses bypass HTTP and service-worker caches.

## Storage decision

GitHub Pages serves static files. A first-party auth service could keep a session handle in an HttpOnly cookie and hold the refresh token server-side. The current site has no service that can issue such a cookie. A Chrome-installed PWA also has no access to Android Keystore.

IndexedDB stores the refresh credential and temporary verifier. Its transactions let another context read the committed token as soon as it acquires the Web Lock. Testing in Chromium showed that `localStorage` alone can still return a previous value in another window after the lock changes hands. `localStorage` carries session and request identifiers, expiry metadata and the sign-out revision for synchronous UI updates. Both stores are accessible to JavaScript on the origin. Encrypting a token with a key stored alongside it would still let code running on the origin decrypt it. Browser-accessible storage is **not equivalent to HttpOnly cookies or Android Keystore**. An XSS flaw, a trusted script that is compromised, or sufficiently privileged access to the browser profile could expose the refresh token or the short-lived PKCE material. Use Remember me only on a trusted personal device. Disabling storage or Web Locks leaves ordinary tab-scoped authentication available where tab storage works.

The remembered record contains no access token, email address, listening history or authenticated response. The temporary PKCE recovery state contains only auth material and expiry metadata. The URL carries the short-lived authorization code during the redirect. Neither access nor refresh tokens are put into URLs or logs.

## Samsung Galaxy S26 verification

Run this checklist on a build containing the PR. Automated tests do not establish device behavior.

1. Open the installed Listening Mirror from its home-screen icon. In Listening Vault settings, leave Remember me unchecked. Request a link, open it in Chrome and return to the app through Recents. Confirm that the Vault signs in and the email tab reports success.
2. Sign out. Select Remember me, request a fresh link and remove Listening Mirror from Recents before opening the email. Open the link in Chrome, then launch Listening Mirror from its home-screen icon. Confirm the app signs in.
3. Close and reopen the app, then restart the phone and open the app again. Confirm the Vault opens without another email. Repeat while offline, then reconnect and confirm a Vault read succeeds.
4. Open Listening Mirror in regular Chrome under the same profile. After the access token has expired, refresh Vault views in Chrome and in the installed app. Confirm both can read the Vault without requesting another link.
5. Sign out in one context. Return to the other, reopen the PWA and try the old email link. Confirm the Vault stays signed out. Start a fresh request, turn the Vault preview off before tapping the email, and confirm the abandoned request cannot sign the app in when the preview is re-enabled.
