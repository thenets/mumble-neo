package org.thenets.mumbleneo.nativeclient.media

import org.junit.Assert.*
import org.junit.Test

class VoiceFramesTest {
    private val pcm = FloatArray(VOICE_SAMPLES) { 0.1f }
    private val config = VoiceSettings(connected = true, thresholdDb = -45f, releaseMs = 40)

    @Test fun vadPreRollHysteresisAndRelease() {
        val gate = VoiceGate()
        assertTrue(gate.frame(pcm, -60f, config).isEmpty())
        assertTrue(gate.frame(pcm, -58f, config).isEmpty())
        assertEquals(3, gate.frame(pcm, -40f, config).size)
        assertEquals(1, gate.frame(pcm, -48f, config).size)
        assertEquals(1, gate.frame(pcm, -60f, config).size)
        assertEquals(1, gate.frame(pcm, -60f, config).size)
        assertTrue(gate.frame(pcm, -60f, config).isEmpty())
        assertFalse(gate.open)
    }

    @Test fun pushToTalkMuteAndTargetHold() {
        val gate = VoiceGate()
        val pttMute = config.copy(mode = "ptt-mute")
        assertTrue(gate.frame(pcm, -12f, pttMute).isEmpty())
        assertEquals(1, gate.frame(pcm, -12f, pttMute.copy(heldTarget = 0)).size)
        assertTrue(gate.frame(pcm, -12f, pttMute.copy(heldTarget = 0, deafened = true)).isEmpty())
        assertEquals(1, gate.frame(pcm, -65f, config.copy(heldTarget = 1)).size)
        assertTrue(gate.frame(pcm, -25f, config.copy(muted = true)).isEmpty())
        assertEquals(1, gate.frame(pcm, -25f, config).size)
    }

    @Test fun jitterReordersAcrossWrapAndUsesFec() {
        val jitter = VoiceJitter()
        val second = packet(0, 2)
        val first = packet(65_534, 1)
        jitter.push(second, 100, 300)
        jitter.push(first, 120, 300)
        assertNull(jitter.next(130, 40, 300))
        assertSame(first.opus, jitter.next(140, 40, 300)?.opus)
        assertSame(second.opus, jitter.next(160, 40, 300)?.opus)
        val later = packet(4, 4)
        jitter.push(later, 170, 300)
        val missing = jitter.next(180, 40, 300)
        assertTrue(missing?.fec == true)
        assertSame(later.opus, missing?.opus)
        val original = jitter.next(200, 40, 300)
        assertTrue(original?.fec == false)
        assertSame(later.opus, original?.opus)
    }

    @Test fun terminatorAndStragglersDoNotRelightTalking() {
        val jitter = VoiceJitter()
        jitter.push(packet(10, 1), 100, 300)
        assertEquals(2, jitter.talking(105))
        jitter.push(IncomingVoice(1, 12, VOICE_TERMINATOR, byteArrayOf(), 2), 110, 300)
        assertNull(jitter.talking(115))
        assertNotNull(jitter.next(140, 40, 300))
        assertNull(jitter.next(160, 40, 300))
        jitter.push(packet(10, 1), 165, 300)
        assertNull(jitter.talking(170))
        jitter.push(packet(14, 3), 175, 300)
        assertEquals(2, jitter.talking(180))
        assertNull(jitter.talking(430))
    }

    @Test fun routeResamplingKeepsFrameDurationAndSilence() {
        val capture = ShortArray(882) { 16_384 }
        val resampled = FloatArray(VOICE_SAMPLES)
        resampleVoice(capture, resampled)
        assertTrue(resampled.all { it == 0.5f })
        val mixed = ShortArray(VOICE_SAMPLES)
        mixToShort(resampled, mixed, 2f)
        val device = ShortArray(320)
        resampleOutput(mixed, device)
        assertTrue(device.all { it == Short.MAX_VALUE })
        mixToShort(resampled, mixed, 0f)
        assertTrue(mixed.all { it == 0.toShort() })
    }

    private fun packet(seq: Int, data: Int) = IncomingVoice(1, seq, 0, byteArrayOf(data.toByte()), 2)
}
