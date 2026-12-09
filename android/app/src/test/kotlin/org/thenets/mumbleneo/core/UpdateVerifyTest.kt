package org.thenets.mumbleneo.core

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.math.BigInteger
import java.nio.file.Files

/** Test resources under src/test/resources/update/ (UpdateVectors says where each comes from). */
object UpdateVectors {
    /**
     * A throwaway key's public half. sample-manifest.json(.sig) and
     * sample-artifact.zip were made with the real `dist` tool and that key:
     * `dist keygen`, then `dist publish --remote <local dir> --base-url
     * https://dist.example.test --version 0.2.0 --build 42 --channel beta`
     * with a 0.2.0 release APK (versionCode 2000) and a 44-byte zip. The
     * private key was never kept.
     */
    const val SAMPLE_KEY = "4OJEYmrW+R2Vf8mMwyZsJZgB84Am+2gVuKnHan43Pq4="

    /** beta-manifest.json(.sig): dist.thenets.org's real beta channel when 0.1.0 was published, signed with the site key. */
    fun bytes(name: String): ByteArray =
        UpdateVectors::class.java.getResourceAsStream("/update/$name")!!.use { it.readBytes() }

    fun text(name: String): String = String(bytes(name), Charsets.UTF_8)

    val sampleKey: ByteArray get() = UpdateVerify.decodeKey(SAMPLE_KEY)!!
    val siteKey: ByteArray get() = UpdateVerify.decodeKey(UpdateVerify.SITE_KEY)!!

    fun hex(s: String): ByteArray = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
}

class UpdateVerifyTest {
    private val v = UpdateVectors

    @Test
    fun rfc8032Vectors() {
        // RFC 8032 section 7.1, TEST 1 (empty message) and TEST 2 (one byte).
        val pk1 = v.hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
        val sig1 = v.hex(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )
        assertTrue(UpdateVerify.signed(ByteArray(0), sig1, pk1))
        assertFalse(UpdateVerify.signed(byteArrayOf(0), sig1, pk1))

        val pk2 = v.hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
        val sig2 = v.hex(
            "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
        )
        assertTrue(UpdateVerify.signed(byteArrayOf(0x72), sig2, pk2))
        assertFalse(UpdateVerify.signed(byteArrayOf(0x72), sig2, pk1))
    }

    @Test
    fun theDistToolsManifestVerifiesWithItsKeyOnly() {
        val m = v.bytes("sample-manifest.json")
        val sig = v.text("sample-manifest.json.sig")
        assertTrue(sig.endsWith("\n") || sig.length == 88)
        assertTrue(UpdateVerify.manifest(m, sig, v.sampleKey))
        // Not with the site's key: a manifest signed by anyone else is refused.
        assertFalse(UpdateVerify.manifest(m, sig, v.siteKey))
        // One byte changed anywhere: refused.
        for (i in listOf(0, m.size / 2, m.size - 1)) {
            val bad = m.copyOf()
            bad[i] = (bad[i].toInt() xor 1).toByte()
            assertFalse("byte $i", UpdateVerify.manifest(bad, sig, v.sampleKey))
        }
        // Pretty-printing or re-encoding is a different message.
        assertFalse(UpdateVerify.manifest(m + '\n'.code.toByte(), sig, v.sampleKey))
    }

    @Test
    fun theRealBetaManifestVerifiesWithTheSiteKey() {
        assertTrue(UpdateVerify.manifest(v.bytes("beta-manifest.json"), v.text("beta-manifest.json.sig"), v.siteKey))
        assertFalse(UpdateVerify.manifest(v.bytes("beta-manifest.json"), v.text("beta-manifest.json.sig"), v.sampleKey))
    }

    @Test
    fun signatureAndKeyEncodings() {
        val sig = v.text("sample-manifest.json.sig").trim()
        assertNotNull(UpdateVerify.decodeSignature("  $sig\r\n"))
        assertNull(UpdateVerify.decodeSignature(""))
        assertNull(UpdateVerify.decodeSignature(null))
        assertNull(UpdateVerify.decodeSignature("not base64 at all!"))
        // 63 and 65 bytes.
        assertNull(UpdateVerify.decodeSignature(java.util.Base64.getEncoder().encodeToString(ByteArray(63))))
        assertNull(UpdateVerify.decodeSignature(java.util.Base64.getEncoder().encodeToString(ByteArray(65))))
        assertEquals(32, UpdateVerify.decodeKey(UpdateVerify.SITE_KEY)!!.size)
        assertNull(UpdateVerify.decodeKey(sig))
        assertFalse(UpdateVerify.manifest(v.bytes("sample-manifest.json"), "garbage", v.sampleKey))
        assertFalse(UpdateVerify.signed(ByteArray(1), ByteArray(64), ByteArray(31)))
        assertFalse(UpdateVerify.signed(ByteArray(1), ByteArray(64), ByteArray(32)))
    }

    @Test
    fun aNonCanonicalSIsRefused() {
        // S + L verifies under a lax implementation (the same point
        // equation); RFC 8032 and Go's crypto/ed25519 require S < L.
        val m = v.bytes("sample-manifest.json")
        val sig = UpdateVerify.decodeSignature(v.text("sample-manifest.json.sig"))!!
        val l = BigInteger.ONE.shiftLeft(252).add(BigInteger("27742317777372353535851937790883648493"))
        val s = BigInteger(1, sig.copyOfRange(32, 64).reversedArray())
        val bumped = s.add(l).toByteArray().reversedArray().copyOf(32)
        val malleated = sig.copyOfRange(0, 32) + bumped
        assertFalse(UpdateVerify.signed(m, malleated, v.sampleKey))
    }

    @Test
    fun aDownloadIsCheckedForSizeHashAndSignature() {
        val m = UpdateManifest.parse(v.bytes("sample-manifest.json"), "mumble-neo", "beta")
        val zip = m.artifacts.first { it.platform == "windows" }
        val dir = Files.createTempDirectory("upd").toFile()
        try {
            val f = File(dir, "a")
            f.writeBytes(v.bytes("sample-artifact.zip"))
            assertEquals(zip.sha256, UpdateVerify.sha256Hex(f.readBytes()))
            assertEquals(zip.sha256, f.inputStream().use { UpdateVerify.sha256Hex(it) })
            assertNull(UpdateVerify.fileProblem(f, zip, v.sampleKey))
            // The site's key did not sign it.
            assertEquals("the download's signature does not verify", UpdateVerify.fileProblem(f, zip, v.siteKey))
            // Same size, other bytes.
            val bytes = f.readBytes()
            bytes[3] = (bytes[3] + 1).toByte()
            f.writeBytes(bytes)
            assertTrue(UpdateVerify.fileProblem(f, zip, v.sampleKey)!!.contains("SHA-256"))
            // Right bytes, wrong hash claimed (a manifest whose sha256 and signature disagree).
            f.writeBytes(v.bytes("sample-artifact.zip"))
            assertTrue(UpdateVerify.fileProblem(f, zip.copy(sha256 = "0".repeat(64)), v.sampleKey)!!.contains("SHA-256"))
            // Hash and size right, signature of something else.
            assertEquals(
                "the download's signature does not verify",
                UpdateVerify.fileProblem(f, zip.copy(signature = m.artifacts.first { it.platform == "android" }.signature), v.sampleKey),
            )
            f.appendBytes(byteArrayOf(1))
            assertTrue(UpdateVerify.fileProblem(f, zip, v.sampleKey)!!.contains("45 bytes"))
            f.delete()
            assertEquals("the download is missing", UpdateVerify.fileProblem(f, zip, v.sampleKey))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun hexIsLowerCase() {
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", UpdateVerify.sha256Hex(ByteArray(0)))
        assertArrayEquals(byteArrayOf(0x0a, 0xff.toByte()), v.hex("0aff"))
    }
}
