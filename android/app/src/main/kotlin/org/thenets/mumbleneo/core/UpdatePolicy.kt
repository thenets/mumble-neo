package org.thenets.mumbleneo.core

import org.json.JSONObject

/**
 * The self-updater's decisions, as plain values (Updater.kt runs them against
 * the network, PackageInstaller and the activity; docs/android.md "Updates").
 * The macOS app's NeoKit/Updates/Updates.swift is the model.
 *
 * When the updater runs at all (UpdaterSwitch.decide):
 *
 *   release build             on
 *   debug build               off, unless launched with the extra
 *                             neo.updater=true (adb shell am start … --ez neo.updater true)
 *
 * Only a debug build reads the overrides (UpdateFeed): neo.update_base, a
 * feed base URL (http allowed, for a local site), and neo.update_key, the
 * public key to trust (a throwaway dist key). JVM tests never reach any of
 * it: nothing here touches the network.
 */
enum class UpdateChannel(val id: String, val label: String) {
    STABLE("stable", "Stable"),
    BETA("beta", "Beta"),
    ;

    companion object {
        /** A new install follows stable, as on macOS. */
        val DEFAULT = STABLE

        fun of(id: String?): UpdateChannel = when (id) {
            BETA.id -> BETA
            STABLE.id -> STABLE
            else -> DEFAULT
        }
    }
}

/** The updater's stored state: the user's choices and the last check. */
data class UpdateSettings(
    val channel: UpdateChannel = UpdateChannel.DEFAULT,
    /** Check by itself, at most daily. */
    val automatic: Boolean = true,
    /** When the last check ran (ms since epoch); 0 = never. */
    val lastCheck: Long = 0,
    /** What it found, for the settings dialog ("Up to date", "No releases on Stable yet", …). */
    val lastResult: String = "",
    /** A versionCode the user chose to skip: the automatic check does not offer it again. */
    val skipped: Long = 0,
    /** The installed versionCode the last check was made for. */
    val checkedWith: Long = 0,
    val stableBuild: Long = 0,
    val betaBuild: Long = 0,
) {
    fun latestBuild(channel: UpdateChannel): Long = when (channel) {
        UpdateChannel.STABLE -> stableBuild
        UpdateChannel.BETA -> betaBuild
    }

    fun rememberBuild(channel: UpdateChannel, build: Long): UpdateSettings = when (channel) {
        UpdateChannel.STABLE -> copy(stableBuild = maxOf(stableBuild, build))
        UpdateChannel.BETA -> copy(betaBuild = maxOf(betaBuild, build))
    }

    /**
     * After the app changed version (an update installed, or a downgrade),
     * the last check's verdict ("Version 0.2.0 is available") is about
     * another build: forget it, and check again soon.
     */
    fun forInstalled(versionCode: Long): UpdateSettings =
        if (checkedWith == 0L || checkedWith == versionCode) this else copy(lastCheck = 0, lastResult = "", checkedWith = 0)

    fun toJson(): String = JSONObject()
        .put("version", 1)
        .put("channel", channel.id)
        .put("automatic", automatic)
        .put("lastCheck", lastCheck)
        .put("lastResult", lastResult)
        .put("skipped", skipped)
        .put("checkedWith", checkedWith)
        .put("stableBuild", stableBuild)
        .put("betaBuild", betaBuild)
        .toString()

    companion object {
        /** Read leniently: anything broken is the default. */
        fun fromJson(raw: String?): UpdateSettings {
            if (raw.isNullOrBlank()) return UpdateSettings()
            return try {
                val o = JSONObject(raw)
                UpdateSettings(
                    channel = UpdateChannel.of(o.optString("channel", "")),
                    automatic = o.optBoolean("automatic", true),
                    lastCheck = o.optLong("lastCheck", 0).coerceAtLeast(0),
                    lastResult = o.optString("lastResult", "").take(300),
                    skipped = o.optLong("skipped", 0).coerceAtLeast(0),
                    checkedWith = o.optLong("checkedWith", 0).coerceAtLeast(0),
                    stableBuild = o.optLong("stableBuild", 0).coerceAtLeast(0),
                    betaBuild = o.optLong("betaBuild", 0).coerceAtLeast(0),
                )
            } catch (_: Exception) {
                UpdateSettings()
            }
        }
    }
}

/** Whether this process runs the updater, and why not. */
sealed interface UpdaterSwitch {
    data object On : UpdaterSwitch

    data object OffDebug : UpdaterSwitch

    val isOn: Boolean get() = this == On

    companion object {
        /** `flag`: the launch's neo.updater extra (null when absent); a release build ignores it. */
        fun decide(debugBuild: Boolean, flag: Boolean?): UpdaterSwitch = when {
            !debugBuild -> On
            flag == true -> On
            else -> OffDebug
        }
    }
}

/** Where the updater looks, and with which key. */
data class UpdateFeed(val base: String, val key: ByteArray, val overridden: Boolean) {
    fun manifestUrl(channel: UpdateChannel): String = "$base/${channel.id}/manifest.json"

    fun signatureUrl(channel: UpdateChannel): String = manifestUrl(channel) + ".sig"

    /** A plain-http APK URL is acceptable only from a debug override that is itself http. */
    val allowHttp: Boolean get() = overridden && base.startsWith("http://", ignoreCase = true)

    override fun equals(other: Any?): Boolean =
        other is UpdateFeed && base == other.base && key.contentEquals(other.key) && overridden == other.overridden

    override fun hashCode(): Int = base.hashCode()

    companion object {
        const val BASE = "https://dist.thenets.org"
        const val APP = "mumble-neo"

        /**
         * The site and its key, or a debug build's overrides: a base URL that
         * is http(s) with a host (a trailing slash dropped), and a 32-byte
         * base64 key. A release build never reads them; an unusable override
         * is ignored.
         */
        fun resolve(debugBuild: Boolean, baseOverride: String?, keyOverride: String?): UpdateFeed {
            val site = UpdateVerify.decodeKey(UpdateVerify.SITE_KEY)!!
            if (!debugBuild) return UpdateFeed("$BASE/$APP", site, false)
            val base = baseOverride?.trim()?.trimEnd('/')?.takeIf { validBase(it) }
            val key = UpdateVerify.decodeKey(keyOverride)
            if (base == null && key == null) return UpdateFeed("$BASE/$APP", site, false)
            return UpdateFeed(if (base != null) "$base/$APP" else "$BASE/$APP", key ?: site, true)
        }

        private fun validBase(s: String): Boolean {
            val rest = when {
                s.startsWith("https://", ignoreCase = true) -> s.substring(8)
                s.startsWith("http://", ignoreCase = true) -> s.substring(7)
                else -> return false
            }
            val host = rest.substringBefore('/')
            return host.isNotEmpty() && rest.none { it.isWhitespace() || it == '?' || it == '#' } && '@' !in host
        }

        /** A channel nothing was published on answers 404 (or 410): "no releases yet", quietly. */
        fun isUnpublished(httpStatus: Int): Boolean = httpStatus == 404 || httpStatus == 410
    }
}

/** When the automatic check runs: while the app is in use, at most once a day. */
object UpdateSchedule {
    const val INTERVAL_MS = 24L * 60 * 60 * 1000

    /** How often the activity asks due() while it stays in the foreground. */
    const val TICK_MS = 60L * 60 * 1000

    fun due(s: UpdateSettings, now: Long): Boolean {
        if (!s.automatic) return false
        if (s.lastCheck <= 0) return true
        // A clock set back (or a last check stored in the future) must not
        // stop checks for good.
        if (s.lastCheck > now + 60 * 60 * 1000) return true
        return now - s.lastCheck >= INTERVAL_MS
    }
}

/**
 * When an update may take the user's attention: never cut a live call (the
 * spirit of the web client's web/src/update/decide.ts). Installing replaces
 * the running app and cannot resume the session, so a session that is
 * connected or within its reconnect grace (VoiceSession.isRunning) is busy.
 *
 *   manual check ("Check now")      offer at once; while busy the offer says
 *                                   that installing disconnects
 *   automatic check, not busy       offer at once, unless the user skipped
 *                                   this versionCode
 *   automatic check, busy           hold it; offer when the session ends
 *
 * Holds at most one update (the newest found).
 */
class UpdateOffers {
    enum class Trigger { AUTOMATIC, MANUAL }

    var held: UpdateCheck.Outcome.Available? = null
        private set

    /** An update was found: the one to offer now, or null (held, or skipped). */
    fun found(
        update: UpdateCheck.Outcome.Available,
        trigger: Trigger,
        busy: Boolean,
        skipped: Long,
    ): UpdateCheck.Outcome.Available? {
        if (trigger == Trigger.MANUAL) {
            held = null
            return update
        }
        if (update.versionCode == skipped) return null
        if (busy) {
            if ((held?.versionCode ?: Long.MIN_VALUE) <= update.versionCode) held = update
            return null
        }
        held = null
        return update
    }

    /** The session ended (or the app came back without one): the held update, once. */
    fun idle(): UpdateCheck.Outcome.Available? {
        val h = held
        held = null
        return h
    }

    /** The installed app changed under us (an update installed): nothing held is still news. */
    fun clear() {
        held = null
    }

    companion object {
        /** Whether the offer must warn that installing ends the call. */
        fun warnsOfDisconnect(busy: Boolean): Boolean = busy
    }
}
