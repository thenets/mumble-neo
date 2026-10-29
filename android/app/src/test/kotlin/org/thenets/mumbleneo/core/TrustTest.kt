package org.thenets.mumbleneo.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest
import java.util.Base64

class TrustTest {
    private val fpA = Trust.fingerprint("certificate A".toByteArray())
    private val fpB = Trust.fingerprint("certificate B".toByteArray())

    @Test
    fun fingerprintIsOpensslsSha256() {
        // printf abc | openssl dgst -sha256 -c
        assertEquals(
            "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD",
            Trust.fingerprint("abc".toByteArray()),
        )
        assertTrue(Trust.isFingerprint(fpA))
        assertFalse(Trust.isFingerprint("AA:BB"))
        assertFalse(Trust.isFingerprint(null))
    }

    @Test
    fun firstUseAsksThePinIsAcceptedAChangeIsRefused() {
        assertEquals(Trust.Decision.ASK, Trust.decide(null, fpA))
        assertEquals(Trust.Decision.ACCEPT, Trust.decide(fpA, fpA))
        assertEquals(Trust.Decision.ACCEPT, Trust.decide(fpA.lowercase(), fpA))
        assertEquals(Trust.Decision.CHANGED, Trust.decide(fpA, fpB))
    }

    @Test
    fun pinStoreLifecycle() {
        var c = Config()
        assertEquals(Trust.Decision.ASK, Trust.decide(c.pins["s:8443"], fpA))
        c = c.pin("s:8443", fpA)
        assertEquals(Trust.Decision.ACCEPT, Trust.decide(c.pins["s:8443"], fpA))
        assertEquals(Trust.Decision.CHANGED, Trust.decide(c.pins["s:8443"], fpB))
        // Pins are per address: another port of the same host is asked again.
        assertEquals(Trust.Decision.ASK, Trust.decide(c.pins["s:8444"], fpA))
        // Survives a round trip through storage.
        c = Config.fromJson(c.toJson())
        assertEquals(fpA, c.pins["s:8443"])
        // Forget drops the pin: the next certificate is asked about.
        c = c.forget("s:8443")
        assertEquals(Trust.Decision.ASK, Trust.decide(c.pins["s:8443"], fpB))
    }

    @Test
    fun onlyTheChosenServerIsDecided() {
        assertTrue(Trust.concerns("https://s.example:8443/api/v1/info", "s.example:8443"))
        assertFalse(Trust.concerns("https://s.example:8444/", "s.example:8443"))
        assertFalse(Trust.concerns("https://other.example:8443/", "s.example:8443"))
        assertFalse(Trust.concerns("https://s.example:8443/", null))
    }

    @Test
    fun quicCertificateVouchedByInfo() {
        val der = "quic cert".toByteArray()
        val fp = Trust.fingerprint(der)
        val b64 = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(der))
        val info = """{"name":"x","webtransport":{"url":"https://s:8443/wt","certHashes":["AAAA","$b64"]}}"""
        val hashes = Trust.certHashes(info)
        assertEquals(listOf("AAAA", b64), hashes)
        assertTrue(Trust.vouched(hashes, fp))
        assertFalse(Trust.vouched(hashes, fpA))
        assertFalse(Trust.vouched(hashes, "nonsense"))
        assertEquals(emptyList<String>(), Trust.certHashes("not json"))
        assertEquals(emptyList<String>(), Trust.certHashes("""{"webtransport":{"certHashes":"x"}}"""))
        assertEquals(listOf("a"), Trust.certHashes("""{"webtransport":{"certHashes":["a",1,null]}}"""))
    }

    @Test
    fun changedNoticeNamesBothFingerprints() {
        val n = Trust.changedNotice("s:8443", fpA, fpB)
        assertTrue(n.contains(fpA) && n.contains(fpB) && n.contains("s:8443"))
    }
}
