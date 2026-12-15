package com.listeningmirror.companion.logic.sync

/**
 * LDE.4b: Companion listening-history synchronisation, the data model.
 *
 * Everything in logic/sync is pure Kotlin with no android.* imports, so the
 * whole upload protocol (acknowledgements, retries, scheduling decisions) is
 * unit-tested on the JVM. See docs/lde/HISTORY_SYNC.md.
 */

/**
 * The build-time switch. Synchronisation cannot run, pair or be turned on
 * while this is false, whatever the owner's settings say.
 *
 * It comes from BuildConfig.HISTORY_SYNC_ACTIVATION: false in the debug and
 * release builds (the published companion-latest APK), true only in the
 * `historySync` activation candidate, which CI builds as a separate artifact
 * and never publishes. Installing the candidate is the owner's activation
 * step, taken only once every gate in [GATES] is satisfied
 * (docs/lde/HISTORY_SYNC_ACTIVATION.md). Even in the candidate, nothing is
 * uploaded until the owner pairs the phone, accepts the notice and turns
 * uploads on, and the Vault refuses uploads until the owner enables ingestion.
 */
object HistorySyncActivation {
    val ACTIVATION_ALLOWED: Boolean = com.listeningmirror.companion.BuildConfig.HISTORY_SYNC_ACTIVATION

    /** What the owner confirms before installing the candidate (G1 to G7 in the runbook). */
    val GATES = listOf(
        "Real-device validation of the recorder and battery (COMPANION_BATTERY.md section 5, COMPANION_RECORDER.md section 8)",
        "A fresh, verified, encrypted backup of the database",
        "The production Listening Vault deployment, verified (lde-deploy-verify.sql all ok)",
        "The storage-provider review (HISTORY_SYNC.md section 7) confirmed by the owner",
        "The owner's explicit approval",
        "A safe install: the candidate updates the existing app, or the recorder was exported first",
        "A 7-day controlled soak before this becomes the default build",
    )

    /** Shown in builds where activation is off. */
    val BLOCKERS = GATES.take(5)
}

/** The text the owner accepts before uploads start. A material change must raise [VERSION]. */
object SyncDisclosure {
    const val VERSION = 1

    const val TEXT =
        "When on, the Companion uploads the plays it has recorded on this phone to your private Listening " +
            "Vault (the Listening Mirror database you own). Each play carries: the app (Spotify, YouTube Music " +
            "or YouTube), artist, title, album, the app's media id, the stated track length, how long you " +
            "listened, when it started and ended, your time-zone offset, how it ended, and its quality flags.\n\n" +
            "Not uploaded: your location, device identifiers, relay credentials, audio, or anything about other " +
            "apps. Spotify private sessions cannot be detected on Android, so they are uploaded like any other " +
            "play: switch the Spotify source off before a private session.\n\n" +
            "Only you, signed in, can read the Vault. Uploads happen in batches about every 6 hours, only when " +
            "the battery is not low. A play leaves this phone only after the Vault confirms it has it.\n\n" +
            "Turning this off stops uploads at once. Unpairing forgets this phone's upload key; you can also " +
            "revoke the phone from the Vault. Deleting on the phone does not delete what was already uploaded: " +
            "delete it in the Vault."

    const val CONSENT_FOOTER = "You can turn uploads off, unpair, or delete the uploaded history at any time."
}

/** The owner's upload settings. Off until the owner turns them on. */
data class SyncSettings(
    val enabled: Boolean = false,
    /** Version of [SyncDisclosure] the owner accepted; 0 = never. */
    val disclosureAccepted: Int = 0,
    /** Upload only on an unmetered network (usually Wi-Fi). */
    val unmeteredOnly: Boolean = false,
) {
    /** True only when on AND the current notice was accepted. */
    val consented: Boolean get() = enabled && disclosureAccepted >= SyncDisclosure.VERSION
}

/** This phone's history_write credential. Never logged, never shown. */
data class DeviceCredential(val deviceId: String, val tokenHex: String) {
    override fun toString() = "DeviceCredential(deviceId=$deviceId, token=<redacted>)"
}

/** Why synchronisation may not run now; null = it may. */
enum class SyncBlock { ACTIVATION_DISABLED, NOT_CONSENTED, NOT_PAIRED, CREDENTIAL_REJECTED, DELETE_PENDING }

object SyncGate {
    fun block(
        activationAllowed: Boolean,
        settings: SyncSettings,
        paired: Boolean,
        credentialRejected: Boolean,
        deletePending: Boolean,
    ): SyncBlock? = when {
        !activationAllowed -> SyncBlock.ACTIVATION_DISABLED
        !settings.consented -> SyncBlock.NOT_CONSENTED
        !paired -> SyncBlock.NOT_PAIRED
        credentialRejected -> SyncBlock.CREDENTIAL_REJECTED
        // A delete the owner asked for has not reached storage yet: never
        // upload plays that are about to be deleted.
        deletePending -> SyncBlock.DELETE_PENDING
        else -> null
    }
}

enum class AckStatus { ACCEPTED, DUPLICATE, REJECTED }

/** The server's acknowledgement of one item, by its position in the request. */
data class Ack(val index: Int, val id: String?, val status: AckStatus, val code: String?)

/** How one upload request ended. */
sealed class UploadResult {
    data class Acked(val acks: List<Ack>) : UploadResult()
    data class Failed(val kind: FailureKind, val code: String) : UploadResult()
}

enum class FailureKind {
    /** Network, timeout, server busy (capacity, rollback in progress), not deployed: retry with backoff. */
    TRANSIENT,
    /** The device token was refused (revoked, unknown): stop until the phone is paired again. */
    UNAUTHORIZED,
    /** The owner switched ingestion off in the Vault: try again at the next regular run, no backoff. */
    INGEST_DISABLED,
    /** The server said the request itself was malformed: a client bug; keep everything, retry later. */
    CLIENT_ERROR,
}

/** What one job run achieved. */
enum class RunOutcome {
    /** Nothing (left) to upload. */
    DONE,
    /** Progress made, more pending, the per-run budget is used up: run again soon. */
    MORE,
    /** A transient failure: let JobScheduler retry with exponential backoff. */
    RETRY,
    /** The owner paused ingestion in the Vault: next regular run. */
    PAUSED_BY_OWNER,
    /** The credential was refused: stop until re-paired. */
    UNAUTHORIZED,
    /** The system stopped the job (constraints no longer met, e.g. battery low). */
    STOPPED,
    /** Not allowed to run (see [SyncBlock]). */
    BLOCKED,
}

/** Persistent synchronisation status, shown on the screen. Counts and times only. */
data class SyncStatus(
    val lastAttemptWallMs: Long? = null,
    val lastSuccessWallMs: Long? = null,
    /** A short code (e.g. "ok", "network", "lde_capacity_stop"); never listening data. */
    val lastResult: String? = null,
    val consecutiveFailures: Int = 0,
    val uploadedTotal: Long = 0,
    val duplicateTotal: Long = 0,
    val rejectedTotal: Long = 0,
    val credentialRejected: Boolean = false,
)

/**
 * Cloud-storage policy per source, reviewed separately from local recording
 * (docs/lde/HISTORY_SYNC.md, "Provider policy review for cloud storage").
 * A source missing here is never uploaded, even if it was recorded: its
 * plays are set aside on the phone. The Vault enforces the same list.
 */
object CloudPolicy {
    val UPLOADABLE = setOf(
        com.listeningmirror.companion.logic.SourceMapper.SOURCE_SPOTIFY,
        com.listeningmirror.companion.logic.SourceMapper.SOURCE_YOUTUBE_MUSIC,
        com.listeningmirror.companion.logic.SourceMapper.SOURCE_YOUTUBE,
        com.listeningmirror.companion.logic.SourceMapper.SOURCE_AMBIENT,
    )
    const val NOT_REVIEWED = "not_reviewed_for_cloud"
}
