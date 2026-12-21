import Foundation

enum WatchAudioError: Error {
    case opus(Int32)
    case inputUnavailable
    case outputUnavailable
    case invalidTestTone
    case offlineRenderFailed
}

enum WatchOpus {
    static let rate: Int32 = 48_000
    static let samples = 960
    static let maxPacket = 1_275
    static let frameInterval = Duration.milliseconds(20)

    static func isVoicePacket(_ data: Data) -> Bool {
        guard !data.isEmpty, data.count <= maxPacket else { return false }
        return data.withUnsafeBytes { bytes in
            opus_packet_get_nb_samples(bytes.bindMemory(to: UInt8.self).baseAddress!,
                                       Int32(bytes.count), rate) == samples
        }
    }
}

final class WatchOpusEncoder {
    private let encoder: OpaquePointer
    private var packet = [UInt8](repeating: 0, count: WatchOpus.maxPacket)

    init() throws {
        var status: Int32 = 0
        guard let encoder = opus_encoder_create(WatchOpus.rate, 1, OPUS_APPLICATION_VOIP, &status) else {
            throw WatchAudioError.opus(status)
        }
        self.encoder = encoder
        neo_opus_encoder_set(encoder, OPUS_SET_COMPLEXITY_REQUEST, 3)
        neo_opus_encoder_set(encoder, OPUS_SET_BITRATE_REQUEST, 40_000)
        neo_opus_encoder_set(encoder, OPUS_SET_VBR_REQUEST, 0)
        neo_opus_encoder_set(encoder, OPUS_SET_INBAND_FEC_REQUEST, 1)
        neo_opus_encoder_set(encoder, OPUS_SET_PACKET_LOSS_PERC_REQUEST, 10)
        neo_opus_encoder_set(encoder, OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_VOICE)
    }

    deinit { opus_encoder_destroy(encoder) }

    func reset() { neo_opus_encoder_reset(encoder) }

    func encode(_ samples: [Float]) throws -> Data {
        precondition(samples.count == WatchOpus.samples)
        let count = samples.withUnsafeBufferPointer { pcm in
            packet.withUnsafeMutableBufferPointer { bytes in
                opus_encode_float(encoder, pcm.baseAddress!, Int32(WatchOpus.samples),
                                  bytes.baseAddress!, Int32(bytes.count))
            }
        }
        guard count > 0 else { throw WatchAudioError.opus(count) }
        return Data(packet.prefix(Int(count)))
    }
}

final class WatchOpusDecoder {
    private let decoder: OpaquePointer

    init() throws {
        var status: Int32 = 0
        guard let decoder = opus_decoder_create(WatchOpus.rate, 1, &status) else {
            throw WatchAudioError.opus(status)
        }
        self.decoder = decoder
    }

    deinit { opus_decoder_destroy(decoder) }

    func reset() { neo_opus_decoder_reset(decoder) }

    func decode(_ packet: Data?, fec: Bool = false, into pcm: inout [Float]) -> Bool {
        pcm.withUnsafeMutableBufferPointer { samples in
            if let packet {
                return packet.withUnsafeBytes { bytes in
                    opus_decode_float(decoder, bytes.bindMemory(to: UInt8.self).baseAddress,
                                      Int32(bytes.count), samples.baseAddress!,
                                      Int32(samples.count), fec ? 1 : 0) == WatchOpus.samples
                }
            }
            return opus_decode_float(decoder, nil, 0, samples.baseAddress!,
                                     Int32(samples.count), 0) == WatchOpus.samples
        }
    }
}
