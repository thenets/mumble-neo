package org.thenets.mumbleneo.core

import org.json.JSONObject
import java.security.MessageDigest
import java.util.Base64

/**
 * Trust on first use for the chosen server's page certificate, as in the
 * Tauri desktop app (desktop-tauri/src/trust.rs): a certificate no authority vouches for
 * is shown by its SHA-256 fingerprint and, once trusted, pinned to the
 * address; the same one is accepted silently later, a different one refused.
 *
 * The one exception is the server's short-lived QUIC certificate (rotated
 * daily, so it cannot be pinned): it is accepted when the server, reached
 * over TLS with the pinned certificate, lists its SHA-256 among
 * /api/v1/info's webtransport.certHashes.
 */
object Trust {
    enum class Decision {
        /** The pinned certificate: proceed without asking. */
        ACCEPT,

        /** No pin for this address yet: ask the user. */
        ASK,

        /** A pin exists and this is another certificate: refuse (unless the server vouches for it as its QUIC one). */
        CHANGED,
    }

    private val fpRe = Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$")

    /** SHA-256 of the DER certificate, as openssl prints it (AA:BB:…). */
    fun fingerprint(der: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(der).joinToString(":") { "%02X".format(it) }

    fun isFingerprint(s: String?): Boolean = s != null && fpRe.matches(s)

    fun decide(pinned: String?, seen: String): Decision = when {
        pinned == null -> Decision.ASK
        pinned.equals(seen, ignoreCase = true) -> Decision.ACCEPT
        else -> Decision.CHANGED
    }

    /**
     * Whether an error on `url` is the chosen server's to decide. Any other
     * host (or a port other than the chosen one) gets the WebView's default:
     * refused.
     */
    fun concerns(url: String?, chosen: String?): Boolean = chosen != null && Address.addressOfUrl(url) == chosen

    /** /api/v1/info's webtransport.certHashes (base64 SHA-256), or empty. */
    fun certHashes(infoJson: String?): List<String> {
        if (infoJson.isNullOrBlank()) return emptyList()
        return try {
            val a = JSONObject(infoJson).optJSONObject("webtransport")?.optJSONArray("certHashes") ?: return emptyList()
            (0 until a.length()).mapNotNull { a.opt(it) as? String }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /** Whether `fingerprint` (AA:BB:…) is one of the base64 hashes. */
    fun vouched(hashes: List<String>, fingerprint: String): Boolean {
        if (!isFingerprint(fingerprint.uppercase())) return false
        val bytes = fingerprint.split(':').map { it.toInt(16).toByte() }.toByteArray()
        val b64 = Base64.getEncoder().encodeToString(bytes)
        return hashes.any { it == b64 }
    }

    /** The picker's notice after a refusal. */
    fun changedNotice(address: String, pinned: String, seen: String): String =
        "$address presented a different certificate from the one you trusted. " +
            "Someone may be intercepting the connection, or the server's certificate was replaced. " +
            "Trusted: $pinned. Presented: $seen. " +
            "If the administrator confirms the new one, forget the server here and connect again."
}
