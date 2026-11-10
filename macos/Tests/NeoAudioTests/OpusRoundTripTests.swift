import COpus
import Foundation
import NeoAudio
import Testing

@Suite("libopus (vendored)")
struct OpusRoundTripTests {
    @Test func versionIsTheVendoredRelease() {
        #expect(OpusInfo.version.hasPrefix("libopus 1.5.2"))
    }

    /// One 20 ms, 48 kHz mono frame of a 440 Hz tone through
    /// opus_encode_float and opus_decode_float, as the voice path will use them.
    @Test func twentyMillisecondFrameRoundTrips() throws {
        let rate = OpusInfo.sampleRate
        let n = OpusInfo.frameSamples
        var err: Int32 = 0

        let enc = try #require(opus_encoder_create(rate, 1, OPUS_APPLICATION_VOIP, &err))
        defer { opus_encoder_destroy(enc) }
        #expect(err == OPUS_OK)
        let dec = try #require(opus_decoder_create(rate, 1, &err))
        defer { opus_decoder_destroy(dec) }
        #expect(err == OPUS_OK)

        // A few frames, so the encoder settles past its first-frame ramp.
        var out = [Float](repeating: 0, count: n)
        var lastPacket = 0
        var phase = 0.0
        for _ in 0..<10 {
            let pcm = (0..<n).map { _ -> Float in
                defer { phase += 2 * .pi * 440 / Double(rate) }
                return Float(sin(phase) * 0.5)
            }
            var packet = [UInt8](repeating: 0, count: 1275)
            let bytes = opus_encode_float(enc, pcm, Int32(n), &packet, Int32(packet.count))
            #expect(bytes > 0)
            lastPacket = Int(bytes)
            // The packet's TOC says 20 ms, which the protocol requires.
            #expect(opus_packet_get_samples_per_frame(packet, rate) * opus_packet_get_nb_frames(packet, bytes) == Int32(n))
            let samples = opus_decode_float(dec, packet, bytes, &out, Int32(n), 0)
            #expect(samples == Int32(n))
        }
        #expect(lastPacket > 10)
        // The decoded tone has about the energy of the input (RMS 0.354).
        let rms = sqrt(out.reduce(0) { $0 + Double($1 * $1) } / Double(n))
        #expect(rms > 0.2 && rms < 0.5, "decoded RMS \(rms)")
    }

    @Test func packetLossConcealmentFillsAFrame() throws {
        var err: Int32 = 0
        let dec = try #require(opus_decoder_create(OpusInfo.sampleRate, 1, &err))
        defer { opus_decoder_destroy(dec) }
        var out = [Float](repeating: 1, count: OpusInfo.frameSamples)
        // A NULL packet asks for concealment of one lost frame.
        let samples = opus_decode_float(dec, nil, 0, &out, Int32(OpusInfo.frameSamples), 0)
        #expect(samples == Int32(OpusInfo.frameSamples))
    }
}
