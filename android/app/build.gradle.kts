// The app module. docs/android.md has the why; the build in short:
//
//   version      neoVersion (../gradle.properties, or -PneoVersion=1.2.3 from
//                the release tag); versionCode = major*1000000 + minor*1000 + patch
//   signing      release: the keystore in ANDROID_KEYSTORE (+ _PASSWORD,
//                ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD); without it the
//                debug key, and the build says so
//   SDK          compileSdk / buildTools must match android/scripts/sdk.sh
plugins {
    id("com.android.application")
}

val neoVersion: String = (findProperty("neoVersion") as String?)?.trim().orEmpty().ifEmpty { "0.0.0" }
val semver = Regex("""^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$""").matchEntire(neoVersion)
    ?: throw GradleException("neoVersion '$neoVersion' is not a version like 1.2.3 or 1.2.3-rc.1")
val (vMajor, vMinor, vPatch) = semver.destructured
val neoVersionCode = vMajor.toInt() * 1_000_000 + vMinor.toInt() * 1_000 + vPatch.toInt()

val keystorePath: String? = System.getenv("ANDROID_KEYSTORE")?.takeIf { it.isNotBlank() }
val releaseKeyMissing = keystorePath == null

android {
    namespace = "org.thenets.mumbleneo"
    compileSdk = 37
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "org.thenets.mumbleneo"
        minSdk = 29
        targetSdk = 37
        versionCode = neoVersionCode.coerceAtLeast(1)
        versionName = neoVersion
    }

    signingConfigs {
        if (!releaseKeyMissing) {
            create("release") {
                storeFile = file(keystorePath!!)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = if (releaseKeyMissing) signingConfigs.getByName("debug") else signingConfigs.getByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        warningsAsErrors = false
        checkReleaseBuilds = true
        // The SDK and library versions are pinned on purpose (and bumped by
        // hand, with android/scripts/sdk.sh); a newer one existing is not a defect.
        disable += setOf("GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable", "OldTargetApi")
    }

    testOptions {
        unitTests.isReturnDefaultValues = false
    }

    packaging {
        resources {
            // BouncyCastle's jar carries Java resources (certificate-path
            // messages, PQC tables) that Ed25519 never reads.
            excludes += setOf("org/bouncycastle/**", "META-INF/versions/9/OSGI-INF/**")
        }
    }
}

kotlin {
    jvmToolchain(21)
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    // WebViewCompat.addDocumentStartJavaScript / addWebMessageListener.
    implementation("androidx.webkit:webkit:1.18.0")
    // Ed25519 for the self-updater (core/UpdateVerify.kt): the platform has it
    // only from API 33. Only org.bouncycastle.math.ec.rfc8032.Ed25519 is used;
    // R8 drops the rest of the provider from the release APK.
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")

    testImplementation("junit:junit:4.13.2")
    // The real org.json for JVM tests (android.jar only has stubs).
    testImplementation("org.json:json:20260814")
}

if (releaseKeyMissing && gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }) {
    logger.warn(
        "mumble-neo: ANDROID_KEYSTORE is not set: the release APK is signed with the DEBUG key " +
            "(fine for sideloading and testing; it cannot update an APK signed with another key). " +
            "docs/android.md \"Signing\".",
    )
}
