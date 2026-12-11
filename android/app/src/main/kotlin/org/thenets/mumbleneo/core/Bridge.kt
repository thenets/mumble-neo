package org.thenets.mumbleneo.core

import org.json.JSONObject
import java.util.Base64

/** The session state the page reports (bridge.d.ts NeoDesktopStatus). */
data class Status(
    val connected: Boolean = false,
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val talking: Boolean = false,
)

/**
 * The native side of window.neoDesktop (web/src/desktop/bridge.ts), platform
 * 'android'. The page side is BridgeScript's shim; it posts one JSON message
 * per call over the origin-restricted web message channel, and this turns
 * each into a Command, rejecting anything malformed. Nothing here trusts the
 * page: every field is type-checked and bounded.
 */
object Bridge {
    /** The name of the injected channel object (window.neoAndroidBridge). */
    const val CHANNEL = "neoAndroidBridge"

    const val PTT_UNAVAILABLE = "Global push-to-talk keys are not available on Android"
    const val MAX_BADGE = 9999
    const val MAX_SAVE_BYTES = 64 * 1024 * 1024

    sealed interface Command {
        data class Badge(val count: Int) : Command
        data class SetStatus(val status: Status) : Command
        data object SwitchServer : Command

        /** Needs a reply: the result for the page's promise. */
        data class PushToTalkKey(val id: Long, val reply: String) : Command

        /** A file the page saves (<a download> on a blob:, data: or same-origin URL). */
        data class Save(val name: String, val mime: String, val bytes: ByteArray) : Command {
            override fun equals(other: Any?) = other is Save && other.name == name && other.mime == mime && other.bytes.contentEquals(bytes)
            override fun hashCode() = name.hashCode() * 31 + bytes.contentHashCode()
        }

        data class SaveFailed(val name: String) : Command
        data class Invalid(val why: String) : Command
    }

    fun parse(raw: String?): Command {
        if (raw == null || raw.length > MAX_SAVE_BYTES / 3 * 4 + 4096) return Command.Invalid("missing or too large")
        val o = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return Command.Invalid("not JSON")
        }
        return when (o.optString("m")) {
            "badge" -> {
                val n = o.opt("a") as? Number ?: return Command.Invalid("badge takes a number")
                val d = n.toDouble()
                if (d.isNaN()) return Command.Invalid("badge takes a number")
                Command.Badge(d.coerceIn(0.0, MAX_BADGE.toDouble()).toInt())
            }
            "status" -> {
                val s = o.optJSONObject("a") ?: return Command.Invalid("status takes an object")
                Command.SetStatus(
                    Status(
                        connected = s.opt("connected") == true,
                        muted = s.opt("muted") == true,
                        deafened = s.opt("deafened") == true,
                        talking = s.opt("talking") == true,
                    ),
                )
            }
            "switchServer" -> Command.SwitchServer
            "pttKey" -> {
                val id = (o.opt("id") as? Number)?.toLong() ?: return Command.Invalid("pttKey needs an id")
                Command.PushToTalkKey(id, pushToTalkReply(id, if (o.has("a")) o.opt("a") else Unit))
            }
            "save" -> parseSave(o.optJSONObject("a"))
            else -> Command.Invalid("unknown method")
        }
    }

    /**
     * setPushToTalkKey(a): { ok: a === null } — there are no global hotkeys
     * on Android, so turning the key off is the only thing that succeeds.
     * `arg` is Unit when the page sent none.
     */
    fun pushToTalkReply(id: Long, arg: Any?): String {
        val result = JSONObject()
        when {
            arg == null || arg == JSONObject.NULL -> result.put("ok", true)
            arg is String -> result.put("ok", false).put("error", PTT_UNAVAILABLE)
            else -> result.put("ok", false).put("error", "the key must be a string or null")
        }
        return JSONObject().put("id", id).put("result", result).toString()
    }

    private val mimeRe = Regex("^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$")

    private fun parseSave(a: JSONObject?): Command {
        if (a == null) return Command.Invalid("save takes an object")
        val name = safeFileName(a.optString("name", ""), a.optString("type", ""))
        if (a.optBoolean("error", false)) return Command.SaveFailed(name)
        val data = a.opt("data") as? String ?: return Command.Invalid("save needs data")
        val bytes = try {
            Base64.getDecoder().decode(data)
        } catch (_: IllegalArgumentException) {
            return Command.Invalid("save data is not base64")
        }
        if (bytes.size > MAX_SAVE_BYTES) return Command.Invalid("file too large")
        val type = a.optString("type", "").lowercase().substringBefore(';').trim()
        return Command.Save(name, if (mimeRe.matches(type)) type else "application/octet-stream", bytes)
    }

    private val unsafe = Regex("""[\u0000-\u001f\u007f/\\:*?"<>|]""")

    /** A file name a page cannot use to escape the Downloads folder or confuse the user. */
    fun safeFileName(raw: String, mime: String = ""): String {
        var n = raw.replace(unsafe, "_").trim().trim('.', ' ')
        if (n.length > 120) {
            val dot = n.lastIndexOf('.')
            val ext = if (dot > 0 && n.length - dot <= 10) n.substring(dot) else ""
            n = n.take(120 - ext.length) + ext
        }
        if (n.isEmpty()) {
            val ext = when (mime.lowercase().substringBefore(';')) {
                "image/png" -> ".png"
                "image/jpeg" -> ".jpg"
                "image/webp" -> ".webp"
                "image/gif" -> ".gif"
                "audio/webm" -> ".webm"
                "audio/ogg" -> ".ogg"
                else -> ""
            }
            n = "mumble-neo-download$ext"
        }
        return n
    }
}
