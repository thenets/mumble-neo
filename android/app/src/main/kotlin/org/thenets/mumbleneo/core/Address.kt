package org.thenets.mumbleneo.core

import java.net.IDN
import java.net.URI

/**
 * Server addresses: what the picker or a mumble-neo:// link gives, normalised
 * to the URL host the app keys everything by. The same rules as the Tauri
 * desktop app (desktop-tauri/src/address.rs):
 *
 *   "voice.example.com:8443", "https://voice.example.com:8443/x",
 *   "mumble-neo://voice.example.com:8443"      -> "voice.example.com:8443"
 *   "voice.example.com", "…:443"               -> "voice.example.com" (443)
 *
 * No port means 443. Only https is ever loaded.
 */
object Address {
    const val SCHEME = "mumble-neo"

    private val schemePrefix = Regex("^${SCHEME}:(//)?", RegexOption.IGNORE_CASE)
    private val otherScheme = Regex("^[a-z][a-z0-9+.-]*://", RegexOption.IGNORE_CASE)
    private val https = Regex("^https://", RegexOption.IGNORE_CASE)
    private val hostChars = Regex("^[a-z0-9.-]+$")

    /** The normalised address ("host[:port]"), or null when it is not one. */
    fun normalize(input: String?): String? {
        var s = input?.trim() ?: return null
        if (s.isEmpty()) return null
        s = s.replace(schemePrefix, "")
        if (!https.containsMatchIn(s)) {
            if (otherScheme.containsMatchIn(s)) return null // http://, file://, …
            s = "https://$s"
        }
        // Only the authority matters; a path, query or fragment is dropped.
        val rest = s.substring("https://".length)
        val end = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val authority = if (end < 0) rest else rest.substring(0, end)
        if (authority.isEmpty() || authority.contains('@') || authority.any { it.isWhitespace() }) return null
        // java.net.URI takes ASCII hosts only: an international name goes
        // to punycode first, as a browser's URL parser does.
        val ascii = if (authority.startsWith("[") || authority.all { it.code < 128 }) {
            authority
        } else {
            val colon = authority.lastIndexOf(':')
            val h = if (colon < 0) authority else authority.substring(0, colon)
            val p = if (colon < 0) "" else authority.substring(colon)
            try {
                IDN.toASCII(h, IDN.ALLOW_UNASSIGNED) + p
            } catch (_: Exception) {
                return null
            }
        }
        val uri = try {
            URI("https://$ascii/")
        } catch (_: Exception) {
            return null
        }
        val rawHost = uri.host ?: return null
        val port = uri.port
        if (port == 0 || port > 65535) return null
        val host = if (rawHost.startsWith("[")) {
            rawHost.lowercase()
        } else {
            val ascii = try {
                IDN.toASCII(rawHost, IDN.ALLOW_UNASSIGNED).lowercase()
            } catch (_: Exception) {
                return null
            }
            if (ascii.isEmpty() || !hostChars.matches(ascii) || ascii.startsWith('.') || ascii.contains("..")) return null
            ascii.trimEnd('.').ifEmpty { return null }
        }
        return if (port == -1 || port == 443) host else "$host:$port"
    }

    /** https://<address> as an origin string (no trailing slash). */
    fun originOf(address: String): String = "https://$address"

    /** The page the WebView loads for a server. */
    fun pageOf(address: String): String = "${originOf(address)}/"

    /**
     * The address of a URL's origin, when it is https: ("host[:port]",
     * 443 dropped), else null. Used to compare origins.
     */
    fun addressOfUrl(url: String?): String? {
        if (url == null || !https.containsMatchIn(url)) return null
        return normalize(url)
    }

    /** Whether `url` is on the server at `address` (scheme, host and port). */
    fun sameOrigin(url: String?, address: String?): Boolean =
        address != null && addressOfUrl(url) == address

    /** The mumble-neo:// (or https://) server in a deep link, or null. */
    fun fromDeepLink(link: String?): String? {
        if (link == null) return null
        val t = link.trim()
        if (!t.lowercase().startsWith("$SCHEME:")) return null
        return normalize(t)
    }
}
