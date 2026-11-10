// The Opus wrappers: round trip quality, FEC recovery of one lost frame, and
// Opus PLC (decode(NULL)).
import COpus
import Foundation
@testable import NeoAudio
import Testing

/// A voice-like test signal: a 140 Hz glottal-ish harmonic series with a slow
/// pitch wobble and syllable-rate amplitude, so the encoder picks its speech
/// (SILK/hybrid) modes, where in-band FEC lives.
func voiceLike(frames: Int, rate: Double = 48_000) -> [Float] {
    let n = frames * 960
    var out = [Float](repeating: 0, count: n)
    var phase = 0.0
    for i in 0..<n {
        let t = Double(i) / rate
        let f0 = 140 + 15 * sin(2 * .pi * 3 * t)
        phase += 2 * .pi * f0 / rate
        var s = 0.0
        for h in 1...12 { s += sin(Double(h) * phase) / Double(h) }
        let env = 0.55 + 0.45 * sin(2 * .pi * 4 * t)
        out[i] = Float(0.18 * env * s)
    }
    return out
}

func frame(_ x: [Float], _ k: Int) -> [Float] { Array(x[(k * 960)..<((k + 1) * 960)]) }

/// SNR (dB) of `y` against `x`, at the best alignment lag in 0..<maxLag.
func snr(_ x: [Float], _ y: [Float], maxLag: Int, skip: Int) -> (db: Double, lag: Int) {
    var best = (db: -Double.infinity, lag: 0)
    for lag in 0..<maxLag {
        var sig = 0.0, err = 0.0
        var i = skip
        while i + lag < y.count && i < x.count {
            let a = Double(x[i]), b = Double(y[i + lag])
            sig += a * a
            err += (a - b) * (a - b)
            i += 1
        }
        let db = 10 * log10(sig / max(err, 1e-20))
        if db > best.db { best = (db, lag) }
    }
    return best
}

func rmsOf(_ a: [Float]) -> Double {
    (a.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, a.count))).squareRoot()
}

@Suite("Opus voice codec")
struct OpusCodecTests {
    @Test func encoderIsConfiguredForVoice() throws {
        let enc = try OpusVoiceEncoder()
        #expect(enc.get(OPUS_GET_BITRATE_REQUEST) == 40_000)
        #expect(enc.get(OPUS_GET_VBR_REQUEST) == 0)
        #expect(enc.get(OPUS_GET_INBAND_FEC_REQUEST) == 1)
        #expect(enc.get(OPUS_GET_PACKET_LOSS_PERC_REQUEST) == 10)
        #expect(enc.get(OPUS_GET_DTX_REQUEST) == 0)
        #expect(enc.get(OPUS_GET_APPLICATION_REQUEST) == OPUS_APPLICATION_VOIP)
        enc.setBitrate(24_000)
        #expect(enc.get(OPUS_GET_BITRATE_REQUEST) == 24_000)
        enc.setBitrate(1_000)
        #expect(enc.bitrate == OpusVoice.minBitrate)
    }

    @Test func constantBitrateGivesEqualPacketSizes() throws {
        let enc = try OpusVoiceEncoder()
        let x = voiceLike(frames: 50)
        let sizes = try (10..<50).map { try enc.encode(frame(x, $0)).count }
        // 40 kbit/s = 100 bytes per 20 ms frame.
        #expect(Set(sizes).count == 1, "sizes \(Set(sizes))")
        #expect(sizes[0] == 100)
    }

    /// A 440 Hz tone at 40 kbit/s keeps its waveform (SNR measured at the
    /// codec's own delay, the encoder lookahead).
    @Test func roundTripSNR() throws {
        let enc = try OpusVoiceEncoder()
        let dec = try OpusVoiceDecoder()
        var src = SineSource(freq: 440, amplitude: 0.3)
        let x = src.next(100 * 960)
        var y: [Float] = []
        for k in 0..<100 { y += try dec.decode(try enc.encode(frame(x, k))) }
        #expect(y.count == x.count)
        let lookahead = OpusVoiceEncoderLookahead()
        #expect(lookahead == 312) // 6.5 ms
        let r = snr(x, Array(y.dropFirst(lookahead - 48)), maxLag: 97, skip: 20 * 960)
        #expect(r.db > 20, "SNR \(r.db) dB at lag \(lookahead - 48 + r.lag)")
    }

    /// Speech goes through SILK, which keeps the spectrum rather than the
    /// waveform: the level survives (waveform SNR is only ~5 dB, by design).
    @Test func roundTripKeepsAVoiceLevel() throws {
        let enc = try OpusVoiceEncoder()
        let dec = try OpusVoiceDecoder()
        let x = voiceLike(frames: 100)
        var y: [Float] = []
        for k in 0..<100 { y += try dec.decode(try enc.encode(frame(x, k))) }
        let ratio = rmsOf(Array(y[(20 * 960)...])) / rmsOf(Array(x[(20 * 960)...]))
        #expect(ratio > 0.7 && ratio < 1.3, "level ratio \(ratio)")
    }

    @Test func fecRecoversOneLostFrame() throws {
        let enc = try OpusVoiceEncoder()
        let x = voiceLike(frames: 60)
        let packets = try (0..<60).map { try enc.encode(frame(x, $0)) }
        let lost = 40
        // The packet after the loss carries LBRR (in-band FEC) data.
        #expect(packets[lost + 1].withUnsafeBufferPointer { opus_packet_has_lbrr($0.baseAddress, Int32($0.count)) } == 1)

        // Reference: everything decoded.
        let ref = try OpusVoiceDecoder()
        var clean: [[Float]] = []
        for p in packets { clean.append(try ref.decode(p)) }

        // FEC: frame 40 lost, recovered from 41's redundancy.
        let a = try OpusVoiceDecoder()
        var fec: [Float] = []
        for k in 0..<lost { _ = try a.decode(packets[k]) }
        fec = try a.decodeFEC(from: packets[lost + 1])
        let after = try a.decode(packets[lost + 1])

        // PLC only, for comparison.
        let b = try OpusVoiceDecoder()
        for k in 0..<lost { _ = try b.decode(packets[k]) }
        let plc = try b.conceal()

        #expect(fec.count == 960)
        let fecSnr = snr(clean[lost], fec, maxLag: 1, skip: 0).db
        let plcSnr = snr(clean[lost], plc, maxLag: 1, skip: 0).db
        #expect(rmsOf(fec) > 0.5 * rmsOf(clean[lost]))
        #expect(fecSnr > plcSnr, "FEC \(fecSnr) dB vs PLC \(plcSnr) dB against the clean decode")
        #expect(fecSnr > 3, "FEC \(fecSnr) dB")
        // Decoding resumes normally after the recovered frame.
        #expect(snr(clean[lost + 1], after, maxLag: 1, skip: 0).db > 3)
    }

    @Test func plcIsNonSilentAndDecays() throws {
        let enc = try OpusVoiceEncoder()
        let dec = try OpusVoiceDecoder()
        let x = voiceLike(frames: 30)
        for k in 0..<30 { _ = try dec.decode(try enc.encode(frame(x, k))) }
        let concealed = try (0..<12).map { _ in try dec.conceal() }
        let levels = concealed.map(rmsOf)
        #expect(levels[0] > 0.03, "first concealed frame RMS \(levels[0])")
        #expect(levels[11] < 0.5 * levels[0], "levels \(levels)")
        #expect(levels.last! < levels.first!)
    }

    @Test func aPacketOfTheWrongDurationIsReported() throws {
        // A 10 ms packet: TOC config for CELT FB 10 ms (config 30 -> 0xF0 >> ... ) built by the encoder at 480 samples.
        var err: Int32 = 0
        let enc = try #require(opus_encoder_create(48_000, 1, OPUS_APPLICATION_VOIP, &err))
        defer { opus_encoder_destroy(enc) }
        let pcm = [Float](repeating: 0.1, count: 480)
        var out = [UInt8](repeating: 0, count: 1275)
        let n = opus_encode_float(enc, pcm, 480, &out, 1275)
        #expect(n > 0)
        let samples = Array(out[0..<Int(n)]).withUnsafeBufferPointer { OpusVoiceDecoder.samples(in: $0) }
        #expect(samples == 480)
    }
}

/// The encoder's lookahead in samples (the decoder output's delay).
func OpusVoiceEncoderLookahead() -> Int {
    (try? OpusVoiceEncoder()).map { Int($0.get(OPUS_GET_LOOKAHEAD_REQUEST)) } ?? 0
}
