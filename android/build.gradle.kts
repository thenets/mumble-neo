// Versions are pinned exactly. AGP 9 compiles Kotlin itself (built-in
// Kotlin); the Kotlin Gradle plugin on the classpath picks the compiler
// version it uses.
buildscript {
    dependencies {
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

plugins {
    id("org.jetbrains.kotlin.plugin.compose") version "2.4.21" apply false
    id("com.android.application") version "9.5.0" apply false
}
