// libopus (COpus) wrappers for the voice path: 48 kHz mono, 20 ms frames of
// 960 samples (docs/protocol.md section 5).
//
// Encoder: VOIP application, constant bitrate (with end-to-end encryption a
// variable bitrate's packet sizes would still say something about what is
// said), in-band FEC on with 10 % expected loss, DTX off (the gate decides
// when to send), bitrate settable (default 40 kbit/s, as the web client).
//
// Decoder: normal decode, FEC (recover a lost frame from the next packet's
// in-band redundancy) and PLC (opus_decode(NULL)).
//
// Neither is thread-safe: one instance belongs to one thread (the TX thread
// owns the encoder, the decode thread one decoder per speaker).

import COpus

public enum OpusError: Error, Equatable {
    case create(Int32)
    case encode(Int32)
    case decode(Int32)
}

public enum OpusVoice {
    public static let sampleRate: Int32 = 48_000
    public static let frameSamples = 960
    public static let defaultBitrate: Int32 = 40_000
    public static let minBitrate: Int32 = 6_000
    public static let maxBitrate: Int32 = 128_000
    /// The largest Opus packet (RFC 6716).
    public static let maxPacket = 1275
    public static let expectedLossPercent: Int32 = 10
}

public final class OpusVoiceEncoder {
    private let enc: OpaquePointer
    public private(set) var bitrate: Int32

    public init(bitrate: Int32 = OpusVoice.defaultBitrate) throws {
        var err: Int32 = 0
        guard let e = opus_encoder_create(OpusVoice.sampleRate, 1, OPUS_APPLICATION_VOIP, &err), err == OPUS_OK else {
            throw OpusError.create(err)
        }
        enc = e
        self.bitrate = 0
        neo_opus_encoder_set(enc, OPUS_SET_VBR_REQUEST, 0)
        neo_opus_encoder_set(enc, OPUS_SET_INBAND_FEC_REQUEST, 1)
        neo_opus_encoder_set(enc, OPUS_SET_PACKET_LOSS_PERC_REQUEST, OpusVoice.expectedLossPercent)
        neo_opus_encoder_set(enc, OPUS_SET_DTX_REQUEST, 0)
        neo_opus_encoder_set(enc, OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_VOICE)
        setBitrate(bitrate)
    }

    deinit { opus_encoder_destroy(enc) }

    /// Clamped to 6..128 kbit/s.
    public func setBitrate(_ bps: Int32) {
        let b = min(OpusVoice.maxBitrate, max(OpusVoice.minBitrate, bps))
        if b == bitrate { return }
        bitrate = b
        neo_opus_encoder_set(enc, OPUS_SET_BITRATE_REQUEST, b)
    }

    /// Read back an encoder setting (OPUS_GET_*_REQUEST), for tests.
    public func get(_ request: Int32) -> Int32 {
        var v: Int32 = 0
        neo_opus_encoder_get(enc, request, &v)
        return v
    }

    public func reset() { neo_opus_encoder_reset(enc) }

    /// Encode one 960-sample frame into `out` (at least maxPacket bytes);
    /// returns the packet length.
    public func encode(_ pcm: UnsafePointer<Float>, into out: UnsafeMutablePointer<UInt8>, capacity: Int) throws -> Int {
        let n = opus_encode_float(enc, pcm, Int32(OpusVoice.frameSamples), out, Int32(capacity))
        if n < 0 { throw OpusError.encode(n) }
        return Int(n)
    }

    public func encode(_ pcm: [Float]) throws -> [UInt8] {
        precondition(pcm.count == OpusVoice.frameSamples)
        var out = [UInt8](repeating: 0, count: OpusVoice.maxPacket)
        let n = try pcm.withUnsafeBufferPointer { p in
            try out.withUnsafeMutableBufferPointer { try encode(p.baseAddress!, into: $0.baseAddress!, capacity: $0.count) }
        }
        out.removeSubrange(n...)
        return out
    }
}

public final class OpusVoiceDecoder {
    private let dec: OpaquePointer

    public init() throws {
        var err: Int32 = 0
        guard let d = opus_decoder_create(OpusVoice.sampleRate, 1, &err), err == OPUS_OK else {
            throw OpusError.create(err)
        }
        dec = d
    }

    deinit { opus_decoder_destroy(dec) }

    public func reset() { neo_opus_decoder_reset(dec) }

    /// Samples per channel in a packet at 48 kHz, or a negative error.
    public static func samples(in packet: UnsafeBufferPointer<UInt8>) -> Int32 {
        guard let base = packet.baseAddress, !packet.isEmpty else { return -1 }
        return opus_packet_get_nb_samples(base, Int32(packet.count), OpusVoice.sampleRate)
    }

    /// Decode one packet into out[0..<960]; returns the sample count.
    public func decode(_ packet: UnsafeBufferPointer<UInt8>, into out: UnsafeMutablePointer<Float>) throws -> Int {
        let n = opus_decode_float(dec, packet.baseAddress, Int32(packet.count), out, Int32(OpusVoice.frameSamples), 0)
        if n < 0 { throw OpusError.decode(n) }
        return Int(n)
    }

    /// Recover the frame lost just before `next` from `next`'s in-band FEC
    /// (a packet without FEC gives Opus PLC instead). Then call decode(next).
    public func decodeFEC(from next: UnsafeBufferPointer<UInt8>, into out: UnsafeMutablePointer<Float>) throws -> Int {
        let n = opus_decode_float(dec, next.baseAddress, Int32(next.count), out, Int32(OpusVoice.frameSamples), 1)
        if n < 0 { throw OpusError.decode(n) }
        return Int(n)
    }

    /// Conceal one lost 20 ms frame (opus_decode(NULL)).
    public func conceal(into out: UnsafeMutablePointer<Float>) throws -> Int {
        let n = opus_decode_float(dec, nil, 0, out, Int32(OpusVoice.frameSamples), 0)
        if n < 0 { throw OpusError.decode(n) }
        return Int(n)
    }

    // Array conveniences (tests, loopback).
    public func decode(_ packet: [UInt8]) throws -> [Float] {
        var out = [Float](repeating: 0, count: OpusVoice.frameSamples)
        let n = try packet.withUnsafeBufferPointer { p in
            try out.withUnsafeMutableBufferPointer { try decode(p, into: $0.baseAddress!) }
        }
        return Array(out[..<n])
    }

    public func decodeFEC(from next: [UInt8]) throws -> [Float] {
        var out = [Float](repeating: 0, count: OpusVoice.frameSamples)
        let n = try next.withUnsafeBufferPointer { p in
            try out.withUnsafeMutableBufferPointer { try decodeFEC(from: p, into: $0.baseAddress!) }
        }
        return Array(out[..<n])
    }

    public func conceal() throws -> [Float] {
        var out = [Float](repeating: 0, count: OpusVoice.frameSamples)
        let n = try out.withUnsafeMutableBufferPointer { try conceal(into: $0.baseAddress!) }
        return Array(out[..<n])
    }
}
