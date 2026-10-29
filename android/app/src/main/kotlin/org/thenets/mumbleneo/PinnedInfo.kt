package org.thenets.mumbleneo

import android.annotation.SuppressLint
import org.thenets.mumbleneo.core.Address
import org.thenets.mumbleneo.core.Trust
import java.net.URL
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * /api/v1/info's QUIC certificate hashes, fetched over TLS that must present
 * the pinned page certificate (desktop/src/certs.ts fetchCertHashes). Blocking:
 * call it off the main thread.
 */
object PinnedInfo {
    /** A trust manager whose only check is the pin: the certificate is self-signed, no CA can vouch for it. */
    @SuppressLint("CustomX509TrustManager")
    private class PinTrust(private val pinned: String) : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
            throw CertificateException("no client certificates")

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            val leaf = chain?.firstOrNull() ?: throw CertificateException("no certificate")
            if (!pinned.equals(Trust.fingerprint(leaf.encoded), ignoreCase = true)) throw CertificateException("not the pinned certificate")
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    // The host name is not what is checked here: the pinned fingerprint is
    // (a self-signed certificate often names no host, or another one).
    @SuppressLint("BadHostnameVerifier")
    fun certHashes(address: String, pinned: String): List<String> = try {
        val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(PinTrust(pinned)), null) }
        val c = URL("${Address.originOf(address)}/api/v1/info").openConnection() as HttpsURLConnection
        c.sslSocketFactory = ctx.socketFactory
        c.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true }
        c.connectTimeout = 5000
        c.readTimeout = 5000
        c.instanceFollowRedirects = false
        try {
            if (c.responseCode != 200) {
                emptyList()
            } else {
                // At most 64 KiB: the answer is a few hundred bytes.
                val body = c.inputStream.use { input ->
                    val buf = ByteArray(1 shl 16)
                    var n = 0
                    while (n < buf.size) {
                        val r = input.read(buf, n, buf.size - n)
                        if (r < 0) break
                        n += r
                    }
                    String(buf, 0, n, Charsets.UTF_8)
                }
                Trust.certHashes(body)
            }
        } finally {
            c.disconnect()
        }
    } catch (_: Exception) {
        emptyList()
    }
}
