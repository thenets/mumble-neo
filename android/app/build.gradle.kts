// The app module. docs/android.md has the why; the build in short:
//
//   version      neoVersion (../gradle.properties, or -PneoVersion=1.2.3 from
//                the release tag); versionCode = major*1000000 + minor*1000 + patch
//   signing      release: the keystore in ANDROID_KEYSTORE (+ _PASSWORD,
//                ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD); without it the
//                debug key, and the build says so
//   SDK          compileSdk / buildTools must match android/scripts/sdk.sh
import org.gradle.api.artifacts.component.ModuleComponentIdentifier
import java.util.zip.ZipFile

plugins {
    id("org.jetbrains.kotlin.plugin.serialization") version "2.4.21"
    id("org.jetbrains.kotlin.plugin.compose")
    id("com.android.application")
}

abstract class AndroidNotices : DefaultTask() {
    @get:Input
    abstract val coordinates: MapProperty<String, String>

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val archives: ConfigurableFileCollection

    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val fallbackDirectory: DirectoryProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val projectLicense: RegularFileProperty

    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val nativeLicenses: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val destination: DirectoryProperty

    @TaskAction
    fun writeNotices() {
        val directory = fallbackDirectory.get().asFile
        val fallbacks = directory.resolve("fallbacks.tsv").readLines().associate { row ->
            val fields = row.split('\t')
            fields.first() to fields.drop(1)
        }
        val files = archives.files.groupBy { it.name }
        val legalName = Regex("(?i)^(licen[cs]e|notice|copyright|copying)([-._].*)?$")
        val licenseName = Regex("(?i)^(licen[cs]e|copying)([-._].*)?$")
        val report = buildString {
            appendLine("Third-party notices for Mumble Neo for Android")
            appendLine()
            appendLine(projectLicense.get().asFile.readText().trimEnd())
            nativeLicenses.files.sortedBy { it.name }.forEach { file ->
                appendLine()
                appendLine("==== " + when {
                    file.parentFile.name == "rnnoise" -> "RNNoise"
                    file.name == "COPYING" -> "Opus"
                    else -> file.name
                })
                appendLine(file.readText().trimEnd())
            }
            coordinates.get().toSortedMap().forEach { (coordinate, archive) ->
                appendLine()
                appendLine("==== $coordinate ====")
                val localFiles = fallbacks[coordinate].orEmpty()
                val artifact = files.getValue(archive).single()
                val embedded = ZipFile(artifact).use { zip ->
                    zip.entries().asSequence().filter { entry ->
                        !entry.isDirectory && (entry.name.startsWith("META-INF/") || '/' !in entry.name) &&
                            legalName.matches(entry.name.substringAfterLast('/'))
                    }.sortedBy { it.name }.map { entry ->
                        entry.name to zip.getInputStream(entry).bufferedReader().use { it.readText() }
                    }.toList()
                }
                check(localFiles.isNotEmpty() || embedded.any { (name, _) ->
                    licenseName.matches(name.substringAfterLast('/'))
                }) {
                    "$coordinate has no license file. Add the upstream license to licenses/android/fallbacks.tsv."
                }
                localFiles.forEach { file -> appendLine(directory.resolve(file).readText().trimEnd()) }
                embedded.forEach { (name, text) ->
                    appendLine("--- $name ---")
                    appendLine(text.trimEnd())
                }
            }
        }
        destination.get().asFile.apply { mkdirs() }.resolve("THIRD_PARTY_NOTICES.txt").writeText(report)
    }
}

androidComponents.onVariants { variant ->
    val runtime = configurations.getByName("${variant.name}RuntimeClasspath").incoming.artifacts
    val notices = tasks.register<AndroidNotices>("generate${variant.name.replaceFirstChar { it.uppercaseChar() }}Notices") {
        archives.from(runtime.artifactFiles)
        nativeLicenses.from("../../web/vendor/rnnoise/COPYING",
            "../../licenses/core/RUST_NOTICES.txt", "../../macos/Sources/COpus/COPYING",
            "../../licenses/texts/libvpx-1.17.0-LICENSE", "../../licenses/texts/libvpx-1.17.0-PATENTS")
        coordinates.set(runtime.resolvedArtifacts.map { artifacts ->
            artifacts.associate { artifact ->
                val id = artifact.id.componentIdentifier as? ModuleComponentIdentifier
                    ?: return@associate "rustls-platform-verifier-android" to artifact.file.name
                "${id.group}:${id.module}:${id.version}" to artifact.file.name
            }
        })
        fallbackDirectory.set(rootProject.layout.projectDirectory.dir("../licenses/android"))
        projectLicense.set(rootProject.layout.projectDirectory.file("../LICENSE"))
        destination.set(layout.buildDirectory.dir("generated/notices/${variant.name}"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(notices, AndroidNotices::destination)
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
        // Some AARs also ship 32-bit helpers. Only advertise ABIs with a complete client.
        ndk { abiFilters += setOf("arm64-v8a", "x86_64") }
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
        compose = true
    }

    sourceSets.named("main") {
        jniLibs.srcDirs("../build/native/jniLibs", "../build/media/jniLibs")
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

abstract class GenerateNeoProto : Exec() {
    @get:OutputDirectory
    abstract val destination: DirectoryProperty
}

val generateNeoProto = tasks.register<GenerateNeoProto>("generateNeoProto") {
    workingDir(rootProject.file(".."))
    inputs.files(fileTree("../../proto") { include("neo/v1/*.proto", "libneo/v1/*.proto") })
    inputs.file("../../scripts/tools/protoc.sh")
    inputs.file("../scripts/proto.sh")
    destination.set(layout.buildDirectory.dir("generated/neoProto"))
    commandLine("bash", "android/scripts/proto.sh")
}

val nativeCore = tasks.register<Exec>("nativeCore") {
    commandLine("bash", "../scripts/native.sh")
    inputs.files(fileTree("../../core") { include("**/src/**", "**/*.toml", "**/build.rs", "Cargo.lock"); exclude("target/**") },
        fileTree("../../proto"), file("../scripts/native.sh"), file("../../core/neo-ffi/include/libneo.h"))
    outputs.dirs("../build/native/jniLibs")
    outputs.file("../build/native/verifier.aar")
}

val nativeMedia = tasks.register<Exec>("nativeMedia") {
    commandLine("bash", "../scripts/media.sh")
    inputs.files(fileTree("../media"), fileTree("../../web/vendor/rnnoise"), file("../scripts/media.sh"), fileTree("../../macos/Sources/COpus"),
        fileTree("../../dotnet/scripts") { include("*vpx*") })
    outputs.dir("../build/media/jniLibs")
}

androidComponents.onVariants { variant ->
    variant.sources.java?.addGeneratedSourceDirectory(generateNeoProto, GenerateNeoProto::destination)
}
tasks.matching { it.name.endsWith("JniLibFolders") }.configureEach { dependsOn(nativeCore, nativeMedia) }

dependencies {
    implementation(files("../build/native/verifier.aar").builtBy(nativeCore))
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.compose.material3:material3:1.5.0")
    implementation("androidx.compose.material:material-icons-extended:1.7.8")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("com.google.protobuf:protobuf-javalite:3.25.5")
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
