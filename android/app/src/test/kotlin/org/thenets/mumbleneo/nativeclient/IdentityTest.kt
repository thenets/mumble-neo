package org.thenets.mumbleneo.nativeclient

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

class IdentityTest {
    @Test
    fun temporaryIdentitySignsWithItsPublishedKey() {
        val identity = Identity.temporary()
        val publicKey = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(identity.spki))
        for (message in listOf("handshake transcript", "media agreement key")) {
            val bytes = message.toByteArray()
            val signature = identity.sign(bytes)
            assertEquals(64, signature.size)
            val verifier = Signature.getInstance("SHA256withECDSAinP1363Format")
            verifier.initVerify(publicKey)
            verifier.update(bytes)
            assertTrue(verifier.verify(signature))
        }
    }

    @Test
    fun signerCannotMutateIdentitySpkiOrReturnWrongSignatureSize() {
        val expected = Identity.temporary()
        val supplied = expected.spki
        val actual = Identity.fromSigner(supplied) { ByteArray(63) }
        supplied.fill(0)
        actual.spki.fill(0)
        assertArrayEquals(expected.spki, actual.spki)
        assertEquals(expected.fingerprint, actual.fingerprint)
        assertTrue(actual.fingerprint.matches(Regex("[0-9a-f]{64}")))
        assertThrows(IllegalArgumentException::class.java) { actual.sign(byteArrayOf()) }
    }

    @Test
    fun derParserRemovesSignPaddingAndPadsShortScalars() {
        val encoded = byteArrayOf(0x30, 0x26, 0x02, 0x21, 0, 0x80.toByte()) +
            ByteArray(31) { 0x42 } + byteArrayOf(0x02, 0x01, 0x03)
        val expected = byteArrayOf(0x80.toByte()) + ByteArray(31) { 0x42 } +
            ByteArray(31) + byteArrayOf(3)
        assertArrayEquals(expected, encoded.toP1363())
        assertThrows(IllegalArgumentException::class.java) { encoded.copyOf(8).toP1363() }
        assertThrows(IllegalArgumentException::class.java) {
            byteArrayOf(0x30, 6, 2, 1, 0xff.toByte(), 2, 1, 3).toP1363()
        }
    }
}
