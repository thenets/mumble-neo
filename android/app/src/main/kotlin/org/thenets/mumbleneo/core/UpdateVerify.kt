package org.thenets.mumbleneo.core

import org.bouncycastle.math.ec.rfc8032.Ed25519
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64

/**
 * The checks of the dist repo's docs/manifest.md "Verifying": plain ed25519
 * (RFC 8032, pure, no context) over the manifest's exact bytes and over each
 * file, with the site's public key; SHA-256 and the byte count of the file.
 *
 * Ed25519 is BouncyCastle's low-level RFC 8032 implementation
 * (org.bouncycastle.math.ec.rfc8032.Ed25519): the platform has Ed25519 only
 * from API 33 and the app runs from 29. That class rejects a non-canonical
 * S (S >= L) and a malformed point, as Go's crypto/ed25519 (dist's own
 * verifier) does; R8 keeps only it and what it uses.
 */
object UpdateVerify {
    /** dist.thenets.org's public key (the dist repo's keys/dist.pub). */
    const val SITE_KEY = "FG5kMIDC+tiXCxkFTXstDAQJ3dPLgtPej5C5drvM7z8="

    /** A base64 ed25519 public key: exactly 32 bytes, else null. */
    fun decodeKey(base64: String?): ByteArray? = decode(base64, Ed25519.PUBLIC_KEY_SIZE)

    /** A base64 ed25519 signature (a .sig file may end with a newline): exactly 64 bytes, else null. */
    fun decodeSignature(base64: String?): ByteArray? = decode(base64, Ed25519.SIGNATURE_SIZE)

    private fun decode(base64: String?, size: Int): ByteArray? {
        val s = base64?.trim() ?: return null
        if (s.isEmpty() || s.length > 128) return null
        return try {
            Base64.getDecoder().decode(s).takeIf { it.size == size }
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    /** Whether `signature` is key's signature of message. Never throws. */
    fun signed(message: ByteArray, signature: ByteArray, key: ByteArray): Boolean {
        if (signature.size != Ed25519.SIGNATURE_SIZE || key.size != Ed25519.PUBLIC_KEY_SIZE) return false
        return try {
            Ed25519.verify(signature, 0, key, 0, message, 0, message.size)
        } catch (_: RuntimeException) {
            false
        }
    }

    /** Steps 2-3: the .sig file's text verifies over the manifest bytes as received. */
    fun manifest(bytes: ByteArray, sigText: String, key: ByteArray): Boolean {
        val sig = decodeSignature(sigText) ?: return false
        return signed(bytes, sig, key)
    }

    /** Why a downloaded file is refused, or null when it is the artifact. */
    fun fileProblem(file: File, artifact: UpdateManifest.Artifact, key: ByteArray): String? {
        if (!file.isFile) return "the download is missing"
        val length = file.length()
        if (length != artifact.size) return "the download is $length bytes, the manifest says ${artifact.size}"
        // ed25519 signs the whole message (it is hashed twice inside), so the
        // file is read into memory: the APK is a few hundred KB, and
        // MAX_APK_BYTES bounds it.
        val bytes = file.readBytes()
        val sha = sha256Hex(bytes)
        if (sha != artifact.sha256) return "the download's SHA-256 is $sha, the manifest says ${artifact.sha256}"
        if (!signed(bytes, artifact.signature, key)) return "the download's signature does not verify"
        return null
    }

    fun sha256Hex(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    /** SHA-256 of a stream, read to its end. */
    fun sha256Hex(input: InputStream): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
        }
        return hex(md.digest())
    }

    private fun hex(b: ByteArray): String {
        val out = StringBuilder(b.size * 2)
        for (x in b) {
            val v = x.toInt() and 0xff
            out.append(HEX[v ushr 4]).append(HEX[v and 0xf])
        }
        return out.toString()
    }

    private const val HEX = "0123456789abcdef"
}
