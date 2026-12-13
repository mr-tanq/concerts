# Concert Day — 15:00 Amsterdam

The Companion schedules an independent, persisted Android JobScheduler job
when the app is opened or playback service first starts. It targets 15:00
Europe/Amsterdam (including daylight saving), reads the Going feed and posts
one notification per ticketed concert per day. The job survives ordinary
reboots and no longer requires playback observation. Success schedules the
next day; a failed fetch or blocked notification is retried in 30-minute
steps until the 23:00 cutoff. It does not mark unsuccessful notifications
sent or reuse unvalidated stale feed content. Test notifications use a
separate notification tag. The notification layout and source are unchanged.

Android JobScheduler is best-effort, not an exact alarm. Doze, network loss,
battery restrictions, force-stop and notification settings can delay or prevent
delivery. There is no new exact-alarm permission, foreground service, paid
request or dependency. A successful daily check does not poll again for
last-minute changes or tickets added later that day. Schedule-change alerts
and deep links to a specific night are outside this patch.

Verification: unit tests cover 15:00 and 23:00 boundaries, daylight saving,
deduplication and ticket eligibility. The Android build tests both variants.
Real-device acceptance: install a compatible APK as an update, open Companion,
confirm notification access and test reminder, then verify the actual automatic
notification with playback stopped and after a reboot. Android delivery remains
unverified until that test.

**Do not install the public debug APK over an active History Sync candidate.**
The historySync variant must remain enabled for an owner using uploads. The
existing CI uses ephemeral debug signing keys; a new run may not be compatible
with the installed APK. See [HISTORY_SYNC_ACTIVATION.md](lde/HISTORY_SYNC_ACTIVATION.md).
Never uninstall to work around an incompatible signature. Safe upgrade and
stable signing require a separate reviewed migration preserving recorder data,
unsent outbox, relay pairing and history credentials. This PR changes no
signing configuration or History Sync activation flags.

## 1.8.1 — open the night

A reminder (including the existing test reminder) now opens the matching saved concert via an encoded fragment ID. The website waits for Going records and consumes the link once; missing or removed IDs fall back to Going with a short notice. No secret, new permission or paid request is added. Normal navigation and the 15:00 schedule are unchanged. Test cold launch, warm app navigation, the missing-record fallback and the first in-place upgrade on the owner's phone. The stable-signed main History Sync candidate is required; do not uninstall or install the public non-sync APK. Schedule-change alerts remain out of scope.
