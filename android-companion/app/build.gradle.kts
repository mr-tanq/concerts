plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.listeningmirror.companion"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.listeningmirror.companion"
        // MediaSessionManager.getActiveSessions() + the
        // NotificationListenerService access route both date to API 21;
        // 26 is a comfortable modern floor with no feature cost here.
        minSdk = 26
        targetSdk = 35
        versionCode = 19
        versionName = "1.9.0-ambient-history"
        // History sync activation is a build-time switch (see
        // HistorySyncActivation and docs/lde/HISTORY_SYNC_ACTIVATION.md). It is
        // false in every published build; only the historySync candidate
        // below sets it, and that APK is never published to companion-latest.
        buildConfigField("boolean", "HISTORY_SYNC_ACTIVATION", "false")
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
        // The single-owner activation candidate: identical to debug (same
        // applicationId, so it installs over the existing app when signed with
        // the same key) except that history sync may be activated.
        create("historySync") {
            initWith(getByName("debug"))
            versionNameSuffix = "-history-sync"
            buildConfigField("boolean", "HISTORY_SYNC_ACTIVATION", "true")
            matchingFallbacks += listOf("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    // Deliberately minimal. appcompat only for AppCompatActivity + the
    // DayNight theme; no Compose, no DI framework, no architecture
    // libraries — the prototype is one screen reading platform APIs.
    implementation("androidx.appcompat:appcompat:1.7.0")

    testImplementation(kotlin("test"))
}
