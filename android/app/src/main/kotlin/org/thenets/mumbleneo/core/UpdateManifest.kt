package org.thenets.mumbleneo.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * dist.thenets.org's channel manifest, schema 1 (the dist repo's
 * docs/manifest.md), as far as the Android updater reads it. Parse only bytes
 * whose signature UpdateVerify.manifest accepted: nothing in here is trusted
 * before that.
 *
 * Unknown fields are ignored at every level; an artifact this client cannot
 * use (another platform, kind, arch, or one with a malformed field) is
 * skipped, not an error.
 */
data class UpdateManifest(
    val app: String,
    val channel: String,
    val version: String,
    val build: Long,
    val notes: String,
    val artifacts: List<Artifact>,
) {
    data class Artifact(
        val platform: String,
        val arch: String,
        val kind: String,
        val name: String,
        val url: String,
        val size: Long,
        /** 64 lower-case hex digits. */
        val sha256: String,
        /** The ed25519 signature of the whole file, 64 bytes. */
        val signature: ByteArray,
        /** Android only: the application id and versionCode the APK carries. */
        val androidPackage: String?,
        val versionCode: Long?,
    ) {
        override fun equals(other: Any?): Boolean =
            other is Artifact && platform == other.platform && arch == other.arch && kind == other.kind &&
                name == other.name && url == other.url && size == other.size && sha256 == other.sha256 &&
                signature.contentEquals(other.signature) && androidPackage == other.androidPackage &&
                versionCode == other.versionCode

        override fun hashCode(): Int = url.hashCode() * 31 + sha256.hashCode()
    }

    /** Why a (verified) manifest was refused. */
    class Invalid(message: String) : Exception(message)

    companion object {
        const val SCHEMA = 1

        /** The largest APK the updater downloads (the app is well under 1 MB). */
        const val MAX_APK_BYTES = 256L * 1024 * 1024

        private val HEX64 = Regex("^[0-9a-f]{64}$")
        private val APP_ID = Regex("^[a-z0-9][a-z0-9-]*$")

        /**
         * Parse a manifest (already verified). Throws Invalid for anything that
         * is not schema 1, is not for `app` / `channel`, or is malformed at
         * the top level.
         */
        fun parse(bytes: ByteArray, app: String, channel: String): UpdateManifest {
            val o = try {
                JSONObject(String(bytes, Charsets.UTF_8))
            } catch (e: Exception) {
                throw Invalid("the manifest is not JSON")
            }
            val schema = o.opt("schema")
            if (schema !is Number || schema.toDouble() != SCHEMA.toDouble()) throw Invalid("unsupported manifest schema ${o.opt("schema")}")
            val gotApp = o.optString("app", "")
            if (!APP_ID.matches(gotApp) || gotApp != app) throw Invalid("the manifest is for app '$gotApp', not '$app'")
            val gotChannel = o.optString("channel", "")
            if (gotChannel != channel) throw Invalid("the manifest is for channel '$gotChannel', not '$channel'")
            val version = o.optString("version", "").trim()
            if (version.isEmpty() || version.length > 64) throw Invalid("the manifest has no version")
            val build = (o.opt("build") as? Number)?.toLong() ?: throw Invalid("the manifest has no build number")
            val list = o.opt("artifacts") as? JSONArray ?: throw Invalid("the manifest has no artifacts list")
            val artifacts = (0 until list.length()).mapNotNull { artifact(list.optJSONObject(it)) }
            return UpdateManifest(gotApp, gotChannel, version, build, o.optString("notes", "").take(4000), artifacts)
        }

        /** One artifact, or null when it is malformed (skipped, as an unknown one would be). */
        private fun artifact(a: JSONObject?): Artifact? {
            if (a == null) return null
            val size = (a.opt("size") as? Number)?.toLong() ?: return null
            val sha = a.optString("sha256", "")
            val sig = UpdateVerify.decodeSignature(a.optString("signature", "")) ?: return null
            val url = a.optString("url", "")
            if (size <= 0 || !HEX64.matches(sha) || url.isEmpty()) return null
            val platform = a.optString("platform", "")
            val android = a.optJSONObject("android")
            val pkg = android?.optString("package", "")?.takeIf { it.isNotEmpty() }
            val code = (android?.opt("version_code") as? Number)?.toLong()
            // The spec says android is always present for an Android artifact.
            if (platform == "android" && (pkg == null || code == null || code <= 0)) return null
            return Artifact(
                platform = platform,
                arch = a.optString("arch", ""),
                kind = a.optString("kind", "").lowercase(),
                name = a.optString("name", ""),
                url = url,
                size = size,
                sha256 = sha,
                signature = sig,
                androidPackage = pkg,
                versionCode = code,
            )
        }

        /** The manifest's arch name for an Android ABI (Build.SUPPORTED_ABIS[0]). */
        fun archOf(abi: String?): String = when (abi) {
            "arm64-v8a" -> "arm64"
            "x86_64" -> "x86_64"
            else -> "universal"
        }

        /**
         * The APK for this device: platform android, kind apk, the exact arch
         * first, else universal; the first in the array on a tie.
         */
        fun pick(artifacts: List<Artifact>, arch: String): Artifact? {
            val apks = artifacts.filter { it.platform == "android" && it.kind == "apk" }
            return apks.firstOrNull { it.arch == arch && arch != "universal" } ?: apks.firstOrNull { it.arch == "universal" }
        }
    }
}

/** What the installed app is, for UpdateCheck. */
data class Installed(val packageName: String, val versionCode: Long, val versionName: String)

/** A verified manifest, held against the installed app. */
object UpdateCheck {
    sealed interface Outcome {
        /** Nothing newer (or the newest is the installed one). */
        data class UpToDate(val version: String) : Outcome

        /** This release has no APK. */
        data class NoAndroid(val version: String) : Outcome

        /** A newer APK. */
        data class Available(val version: String, val notes: String, val apk: UpdateManifest.Artifact) : Outcome {
            val versionCode: Long get() = apk.versionCode!!
        }
    }

    /**
     * Decide on a parsed manifest. Throws UpdateManifest.Invalid when the
     * APK is for another package (never offered, whatever its version) or
     * its URL is not one the updater fetches (`https`; `http` only when the
     * feed itself is a debug override over http).
     */
    fun evaluate(m: UpdateManifest, installed: Installed, arch: String, allowHttp: Boolean = false): Outcome {
        val apk = UpdateManifest.pick(m.artifacts, arch) ?: return Outcome.NoAndroid(m.version)
        if (apk.androidPackage != installed.packageName) {
            throw UpdateManifest.Invalid("the manifest's APK is for ${apk.androidPackage}, not ${installed.packageName}")
        }
        val scheme = apk.url.substringBefore("://", "").lowercase()
        if (scheme != "https" && !(allowHttp && scheme == "http")) throw UpdateManifest.Invalid("the APK's URL is not https: ${apk.url}")
        if (apk.size > UpdateManifest.MAX_APK_BYTES) throw UpdateManifest.Invalid("the APK is too large (${apk.size} bytes)")
        return if (apk.versionCode!! > installed.versionCode) {
            Outcome.Available(m.version, m.notes, apk)
        } else {
            Outcome.UpToDate(m.version)
        }
    }
}
