package org.thenets.mumbleneo.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * The app's own settings, the same shape as the Tauri desktop app's
 * (desktop-tauri/src/store.rs): the servers used before, the one to reopen on
 * launch, and the trust-on-first-use pins. The web client keeps its state
 * (identity key, preferences) in the page's own storage; nothing of it is here.
 *
 * Immutable; every change returns a new Config. ConfigStore persists it.
 */
data class Config(
    /** Servers opened before, most recent first. */
    val servers: List<Server> = emptyList(),
    /** The server to open on launch; null after "Switch server" (the picker shows). */
    val last: String? = null,
    /** address -> SHA-256 fingerprint of the page certificate (AA:BB:…). */
    val pins: Map<String, String> = emptyMap(),
) {
    data class Server(val address: String, val lastUsed: Long)

    /** Remember `address` as used `now`, most recent first, at most MAX_SERVERS. */
    fun touch(address: String, now: Long): Config = copy(
        servers = (listOf(Server(address, now)) + servers.filter { it.address != address }).take(MAX_SERVERS),
        last = address,
    )

    /** Drop the server, its pin, and "last" when it was this one. The identity key stays (it is in the WebView). */
    fun forget(address: String): Config = copy(
        servers = servers.filter { it.address != address },
        pins = pins - address,
        last = if (last == address) null else last,
    )

    fun pin(address: String, fingerprint: String): Config = copy(pins = pins + (address to fingerprint))

    fun clearLast(): Config = copy(last = null)

    fun toJson(): String = JSONObject().apply {
        put("version", 1)
        put("servers", JSONArray().apply {
            servers.forEach { put(JSONObject().put("address", it.address).put("lastUsed", it.lastUsed)) }
        })
        put("last", last ?: JSONObject.NULL)
        put("pins", JSONObject().apply { pins.forEach { (k, v) -> put(k, v) } })
    }.toString()

    companion object {
        const val MAX_SERVERS = 30

        /** Whatever is stored, read leniently: a broken file is an empty config, a bad entry is skipped. */
        fun fromJson(raw: String?): Config {
            if (raw.isNullOrBlank()) return Config()
            return try {
                val o = JSONObject(raw)
                val servers = mutableListOf<Server>()
                o.optJSONArray("servers")?.let { a ->
                    for (i in 0 until a.length()) {
                        val s = a.optJSONObject(i) ?: continue
                        val addr = Address.normalize(s.optString("address", "")) ?: continue
                        if (servers.none { it.address == addr }) servers += Server(addr, s.optLong("lastUsed", 0))
                    }
                }
                val pins = mutableMapOf<String, String>()
                o.optJSONObject("pins")?.let { p ->
                    for (k in p.keys()) {
                        val v = p.optString(k, "")
                        if (Trust.isFingerprint(v)) pins[k] = v
                    }
                }
                val last = if (o.isNull("last")) null else Address.normalize(o.optString("last", ""))
                Config(servers.take(MAX_SERVERS), last, pins)
            } catch (_: Exception) {
                Config()
            }
        }
    }
}
