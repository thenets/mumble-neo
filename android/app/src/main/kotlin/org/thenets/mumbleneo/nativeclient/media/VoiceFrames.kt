package org.thenets.mumbleneo.nativeclient.media

import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.tanh

internal const val VOICE_RATE = 48_000
internal const val VOICE_SAMPLES = 960
internal const val VOICE_FRAME_MS = 20
internal const val VOICE_TERMINATOR = 1

internal fun voiceDb(samples: FloatArray, floorDb: Float = -70f): Float {
    var power = 0.0
    for (sample in samples) power += sample * sample
    return max(floorDb.toDouble(), 10.0 * log10(power / samples.size)).toFloat()
}

internal fun voicePeak(samples: FloatArray): Float {
    var peak = 0f
    for (sample in samples) peak = max(peak, abs(sample))
    return peak
}

internal class VoiceGate {
    private val preRoll = ArrayDeque<FloatArray>(2)
    private var belowMs = -1
    var open = false
        private set

    fun reset() {
        open = false
        belowMs = -1
        preRoll.clear()
    }

    fun frame(samples: FloatArray, inputDb: Float, settings: VoiceSettings, voiced: Boolean = true): List<FloatArray> {
        val db = if (voiced) inputDb else Float.NEGATIVE_INFINITY
        val muted = settings.muted || settings.deafened || !settings.connected
        val held = settings.heldTarget
        val manual = settings.mode != "vad" || held != null && held != 0
        val shouldOpen = when {
            muted -> false
            manual -> held != null
            db >= settings.thresholdDb -> {
                belowMs = -1
                true
            }
            !open -> false
            db >= settings.thresholdDb - 4 && belowMs < 0 -> true
            else -> {
                belowMs = max(0, belowMs) + VOICE_FRAME_MS
                when {
                    belowMs <= settings.releaseMs -> true
                    db >= settings.thresholdDb - 4 -> {
                        belowMs = -1
                        true
                    }
                    else -> false
                }
            }
        }
        val keepPreRoll = !muted && settings.mode != "ptt-mute"
        if (!keepPreRoll) preRoll.clear()
        val result = if (shouldOpen) preRoll.toList() + listOf(samples) else emptyList()
        if (shouldOpen) preRoll.clear()
        if (!shouldOpen) {
            belowMs = -1
            if (keepPreRoll) {
                if (preRoll.size == 2) preRoll.removeFirst()
                preRoll.addLast(samples.copyOf())
            }
        }
        open = shouldOpen
        return result
    }
}

internal data class InputLevel(val gainDb: Float, val thresholdDb: Float, val voiced: Boolean)

internal class InputLeveler {
    private var lastApplied = 0f
    private var gain = 0f
    private var noise = -50f
    private var speech: Float? = null
    private var speechMs = 0
    private var clipCooldown = 0
    private val attempt = VoiceHistory(12)
    private val sustain = VoiceHistory(25)

    fun process(samples: FloatArray, settings: VoiceSettings, probability: Float?): InputLevel {
        if (!settings.audioAuto) {
            applyVoiceGain(samples, settings.gainDb, lastApplied)
            lastApplied = settings.gainDb
            return InputLevel(lastApplied, settings.thresholdDb, voiced = true)
        }
        val db = voiceDb(samples, -120f)
        val peakDb = max(-120f, 20f * log10(voicePeak(samples)))
        val voiced = if (probability != null) probability >= 0.6f && db >= noise + 6f
            else db >= noise + 10f && peakDb - db >= 6f
        attempt.push(voiced)
        sustain.push(voiced)
        val sustained = sustain.voiced >= 23
        val trying = attempt.voiced >= 8
        if (if (probability == null) !trying else probability < 0.3f) noise = min(db, noise + 0.02f)
        if (trying && voiced) {
            speechMs = min(speechMs + VOICE_FRAME_MS, 1_000)
            val previous = speech
            if (previous == null || sustained || db > previous) {
                speech = previous?.let { it + SPEECH_ALPHA * (db - it) } ?: db
            }
        }
        clipCooldown = max(0, clipCooldown - VOICE_FRAME_MS)
        if (gain > 0 && db + gain > -14f) gain = max(0f, -14f - db)
        val measured = speech
        if (peakDb + gain >= -1f && clipCooldown == 0) {
            gain = max(-12f, gain - 3f)
            clipCooldown = 100
        } else if (trying && voiced && measured != null) {
            val level = measured + gain
            val ceiling = min(12f, -50f - noise)
            if (level < -24f && sustained && speechMs >= 1_000 && gain < ceiling) {
                gain = minOf(ceiling, gain + 0.06f, -21f - measured)
            } else if (level > -16f) {
                gain = maxOf(-12f, gain - 0.12f, -19f - measured)
            }
        }
        val floor = noise + gain
        val threshold = if (measured == null) (floor + 12f).coerceIn(-60f, -40f) else {
            val speechLevel = measured + gain
            min(speechLevel - 6f, maxOf(floor + 8f, (floor + speechLevel) / 2, -60f))
        }
        applyVoiceGain(samples, gain, lastApplied)
        lastApplied = gain
        return InputLevel(gain, threshold, voiced)
    }
}

internal class PlaybackLeveler {
    private val sustain = VoiceHistory(25)
    private var gain = 0f
    private var noise = -90f
    private var speech: Float? = null
    private var voicedFrames = 0
    private var correcting = false

    fun process(samples: FloatArray, probability: Float?) {
        val previousGain = gain
        val db = voiceDb(samples, -120f)
        val voiced = probability?.let { it >= 0.6f } ?: (db >= -60f && db >= noise + 10f)
        val noisy = probability?.let { it < 0.3f } ?: !voiced
        if (noisy && db > -120f) noise = if (noise == -90f) db else min(db, noise + 0.02f)
        sustain.push(voiced)
        if (gain > 0 && db + gain > -14f) {
            gain = max(0f, -14f - db)
            correcting = false
        }
        val sustained = sustain.voiced >= 23
        val prior = speech
        if (voiced && (sustained || prior != null && db > prior)) {
            voicedFrames = min(voicedFrames + 1, 26)
            val level = if (prior == null) db else prior +
                (db - prior) * (if (voicedFrames <= 25) 1f / voicedFrames else SPEECH_ALPHA)
            speech = level
            if (voicedFrames >= 25) {
                val cap = (-50f - noise).coerceIn(-12f, 12f)
                val target = (-20f - level).coerceIn(-12f, cap)
                val difference = target - gain
                if (difference <= 0 || sustained) {
                    if (abs(difference) > 1f) correcting = true
                    if (correcting) {
                        gain = target.coerceIn(gain - 0.24f, gain + 0.16f)
                        correcting = gain != target
                    }
                }
            }
        }
        applyVoiceGain(samples, gain, previousGain)
    }
}

internal class NoiseCleaner : AutoCloseable {
    private var handle = 0L
    private var unavailable = false

    fun process(samples: FloatArray, enabled: Boolean): Float? {
        if (!enabled) {
            close()
            return null
        }
        if (!unavailable && handle == 0L) {
            handle = NativeMedia.denoiser()
            unavailable = handle == 0L
        }
        return if (handle == 0L) null else NativeMedia.denoise(handle, samples).takeIf { it >= 0f }
    }

    override fun close() {
        if (handle != 0L) {
            NativeMedia.freeDenoiser(handle)
            handle = 0
        }
    }
}

private class VoiceHistory(length: Int) {
    private val frames = BooleanArray(length)
    private var index = 0
    var voiced = 0
        private set

    fun push(value: Boolean) {
        if (frames[index] != value) voiced += if (value) 1 else -1
        frames[index] = value
        index = (index + 1) % frames.size
    }
}

private val SPEECH_ALPHA = 1f - exp(-VOICE_FRAME_MS / 1_500f)

private fun applyVoiceGain(samples: FloatArray, gain: Float, from: Float) {
    if (gain == 0f && from == 0f) return
    val first = 10f.pow(from / 20f)
    val stride = (10f.pow(gain / 20f) - first) / samples.size
    val knee = 0.7f
    val span = 0.891251f - knee
    for (i in samples.indices) {
        val value = samples[i] * (first + stride * (i + 1))
        val linear = abs(value)
        samples[i] = if (linear <= knee) value else {
            val limited = knee + span * tanh((linear - knee) / span)
            if (value < 0f) -limited else limited
        }
    }
}

internal fun sequenceDistance(seq: Int, base: Int): Int = (seq - base).toShort().toInt()
internal fun nextVoiceSequence(seq: Int): Int = (seq + 2) and 0xffff

internal data class IncomingVoice(val session: Int, val seq: Int, val flags: Int, val opus: ByteArray, val context: Int) {
    val terminator get() = flags and VOICE_TERMINATOR != 0
}

internal data class VoicePlayout(val opus: ByteArray?, val fec: Boolean = false)

/** A bounded packet buffer, with the Opus decoder consuming one decision per output frame. */
internal class VoiceJitter {
    private val packets = HashMap<Int, IncomingVoice>()
    private var expected: Int? = null
    private var firstArrivalMs = 0L
    private var lastArrivalMs = 0L
    private var lastArrivalSequence: Int? = null
    private var nextStartMs = 0L
    private var active = false
    private var jitterMs = 0.0
    private var lost = 0
    private var endSeq: Int? = null
    private var endMs = 0L
    private var context = 0

    fun push(packet: IncomingVoice, nowMs: Long, maxMs: Int) {
        val sequence = packet.seq and 0xffff
        val end = endSeq
        if (end != null && nowMs - endMs < 1_000 && sequenceDistance(sequence, end) <= 0) return
        val current = expected
        val newest = lastArrivalSequence
        if (newest != null && nowMs - lastArrivalMs > 250 && abs(sequenceDistance(sequence, newest)) > 20) {
            reset()
        }
        if (expected != null && current != null) {
            val distance = sequenceDistance(sequence, current)
            if (distance < 0 && (active || distance < -10)) return
            if (distance and 1 != 0) return
            if (distance < 0) expected = sequence
            if (distance > maxMs.coerceIn(60, 1_000) / 10) {
                if (packet.terminator) return
                reset()
            }
        }
        if (expected == null) {
            if (packet.terminator) return
            expected = sequence
            firstArrivalMs = nowMs
        }
        if (packets.putIfAbsent(sequence, packet) != null) return
        if (packet.terminator) {
            endSeq = sequence
            endMs = nowMs
        } else {
            if (newest != null && sequenceDistance(sequence, newest) > 0 && lastArrivalMs != 0L) {
                val difference = abs((nowMs - lastArrivalMs) - sequenceDistance(sequence, newest) * 10L)
                jitterMs += (difference.coerceAtMost(200) - jitterMs) / 16
            }
            context = packet.context
            lastArrivalMs = nowMs
            lastArrivalSequence = sequence
        }
        val limit = maxMs.coerceIn(60, 1_000) / VOICE_FRAME_MS + 2
        if (packets.size > limit) {
            val base = expected ?: sequence
            packets.remove(packets.keys.maxByOrNull { sequenceDistance(it, base) })
        }
    }

    fun talking(nowMs: Long): Int? =
        context.takeIf {
            val last = lastArrivalSequence
            val end = endSeq
            lastArrivalMs != 0L && nowMs - lastArrivalMs < 250 &&
                (end == null || last != null && sequenceDistance(last, end) > 0)
        }

    fun next(nowMs: Long, minMs: Int, maxMs: Int): VoicePlayout? {
        val seq = expected ?: return null
        if (!active) {
            val min = minMs.coerceIn(0, 1_000)
            val max = maxMs.coerceIn(min, 1_000)
            val delay = (min + jitterMs * 3).toLong().coerceIn(min.toLong(), max.toLong())
            if (nowMs < max(firstArrivalMs + delay, nextStartMs)) return null
            active = true
        }
        val current = packets.remove(seq)
        if (current?.terminator == true) {
            packets.keys.removeAll { sequenceDistance(it, seq) <= 0 }
            endSpurt(seq, nowMs)
            return null
        }
        if (current == null) {
            if (++lost > 5 && packets.isEmpty()) {
                endSpurt(seq, nowMs)
                return null
            }
        } else lost = 0
        val next = nextVoiceSequence(seq)
        expected = next
        if (current != null) return VoicePlayout(current.opus)
        val fecPacket = packets[next]?.takeUnless { it.terminator }
        return VoicePlayout(fecPacket?.opus, fec = fecPacket != null)
    }

    fun reset() {
        packets.clear()
        expected = null
        firstArrivalMs = 0
        lastArrivalMs = 0
        lastArrivalSequence = null
        nextStartMs = 0
        active = false
        jitterMs = 0.0
        lost = 0
        endSeq = null
    }

    private fun endSpurt(seq: Int, nowMs: Long) {
        expected = packets.keys.minByOrNull { sequenceDistance(it, seq) }
        firstArrivalMs = nowMs
        nextStartMs = nowMs + VOICE_FRAME_MS
        active = false
        lost = 0
        if (expected == null) lastArrivalMs = 0
    }
}

internal fun mixToShort(samples: FloatArray, output: ShortArray, volume: Float) {
    val gain = volume.coerceIn(0f, 2f) * 32767
    for (i in output.indices) output[i] = (samples[i] * gain).coerceIn(-32768f, 32767f).toInt().toShort()
}

internal fun resampleVoice(input: ShortArray, output: FloatArray) {
    val ratio = input.size.toFloat() / output.size
    for (i in output.indices) {
        val offset = i * ratio
        val base = offset.toInt()
        val next = min(base + 1, input.lastIndex)
        val mix = offset - base
        output[i] = (input[base] * (1 - mix) + input[next] * mix) / 32768f
    }
}

internal fun resampleOutput(input: ShortArray, output: ShortArray) {
    val ratio = input.size.toFloat() / output.size
    for (i in output.indices) {
        val offset = i * ratio
        val base = offset.toInt()
        val next = min(base + 1, input.lastIndex)
        val mix = offset - base
        output[i] = (input[base] * (1 - mix) + input[next] * mix).toInt().toShort()
    }
}
