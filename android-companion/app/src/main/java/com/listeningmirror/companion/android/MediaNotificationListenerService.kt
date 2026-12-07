package com.listeningmirror.companion.android

import android.service.notification.NotificationListenerService
import com.listeningmirror.companion.transport.RelayPublisher

/**
 * Notification Access gate and long-lived owner of MediaSession observation.
 * It never reads notification content.
 */
class MediaNotificationListenerService : NotificationListenerService() {

    private var provider: AndroidMediaSessionProvider? = null
    private var publisher: RelayPublisher? = null
    private var recorder: ListeningRecorder? = null

    override fun onListenerConnected() {
        super.onListenerConnected()

        // A reconnect must replace provider/publisher exactly once, but MUST
        // NOT tear down an already-working foreground keepalive first. Doing
        // so would immediately force a background restart that Android 12+
        // may reject, recreating the real Samsung startup failure.
        teardownObservation(stopKeepalive = false)

        // Best-effort background attempt. If Android rejects it, the visible
        // DebugActivity has a race-free ObservationHub lifecycle subscription
        // and retries as soon as this provider attaches.
        PlaybackRelayForegroundService.ensureRunning(applicationContext)

        val p = AndroidMediaSessionProvider(applicationContext)
        provider = p
        val pub = RelayPublisher(applicationContext)
        publisher = pub
        RelayPublisherHolder.set(pub)
        ObservationHub.attachProvider(p)
        pub.start()
        // LDE.4a local recorder: a passive, local-only reader of the same
        // snapshots. Off until the owner turns it on; never affects the relay.
        val rec = ListeningRecorder(applicationContext)
        recorder = rec
        rec.start()
        p.start { snapshot ->
            ObservationHub.publish(snapshot)
            pub.onSnapshot(snapshot)
            rec.onSessions(snapshot.allSessions)
        }
    }

    override fun onListenerDisconnected() {
        teardownObservation(stopKeepalive = true)
        super.onListenerDisconnected()
    }

    private fun teardownObservation(stopKeepalive: Boolean) {
        provider?.stop()
        provider = null
        publisher?.stop()
        publisher = null
        recorder?.stop()
        recorder = null
        RelayPublisherHolder.set(null)
        ObservationHub.detachProvider()
        if (stopKeepalive) {
            PlaybackRelayForegroundService.stop(applicationContext)
        }
    }

    override fun onDestroy() {
        teardownObservation(stopKeepalive = true)
        super.onDestroy()
    }
}
