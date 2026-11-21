// The codec seam: what the camera pipeline needs of a VP9 encoder and
// decoder (docs/libneo.md, "What the host must implement", items 2-10), as
// the .NET clients' Neo.Video/Codec.cs. VideoToolbox has no VP9 encoder, so
// the implementation is libvpx through neo_vpx (NeoVpx.xcframework, built by
// macos/scripts/vpx.sh from dotnet/scripts/neo_vpx.c): VP9 profile 0,
// realtime, L1T3 with error resilience so the base layer decodes alone.

import Foundation
import NeoKit
import NeoVpx

/// What an encoder is created with (one per simulcast layer).
public struct VideoEncoderConfig: Equatable, Sendable {
    public var width: Int
    public var height: Int
    public var fps: Int
    public var bitrateBps: UInt32
    public var temporalLayers: Int
    public init(width: Int, height: Int, fps: Int, bitrateBps: UInt32, temporalLayers: Int) {
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrateBps = bitrateBps
        self.temporalLayers = temporalLayers
    }
}

/// One encode's result. `data` is the encoder's buffer: valid until the next call on that encoder.
public enum EncodeResult {
    case encoded(data: UnsafeRawBufferPointer, keyframe: Bool, temporal: Int)
    /// The encoder produced nothing (its rate control dropped the frame); its bitstream is intact.
    case skipped
    /// The encoder failed: recreate it (the next frame of the layer is ordered as a keyframe).
    case failed
}

/// A VP9 real-time encoder of one size. Used from one thread at a time.
public protocol VideoEncoder: AnyObject {
    var config: VideoEncoderConfig { get }
    func reconfigure(bitrateBps: UInt32, fps: Int)
    func encode(_ frame: VideoFrame, ptsUs: Int64, keyframe: Bool) -> EncodeResult
}

public enum DecodeResult {
    case picture(VideoFrame)
    /// The frame decoded to nothing visible.
    case noPicture
    /// The frame did not decode: reset the decoder and tell libneo (neo_camera_decoder_reset).
    case failed
}

/// A VP9 decoder for one sender; follows size changes at keyframes. Used from one thread at a time.
public protocol VideoDecoder: AnyObject {
    func decode(_ data: UnsafeBufferPointer<UInt8>) -> DecodeResult
    func reset()
}

/// Makes encoders and decoders.
public protocol VideoCodecFactory: Sendable {
    var available: Bool { get }
    var reason: String? { get }
    /// The temporal layers its encoders do (3 for L1T3, 1).
    var temporalLayers: Int { get }
    func makeEncoder(_ config: VideoEncoderConfig) throws -> VideoEncoder
    func makeDecoder() throws -> VideoDecoder
}

public struct VpxError: Error, CustomStringConvertible {
    public let code: Int32
    public var description: String { String(cString: neo_vpx_strerror(code)) }
}

/// libvpx through neo_vpx.
public struct VpxCodecFactory: VideoCodecFactory {
    public init() {}
    public var available: Bool { true }
    public var reason: String? { nil }
    public var temporalLayers: Int { 3 }
    public static var version: String { String(cString: neo_vpx_version()) }
    public func makeEncoder(_ config: VideoEncoderConfig) throws -> VideoEncoder { try VpxEncoder(config) }
    public func makeDecoder() throws -> VideoDecoder { try VpxDecoder() }
}

public final class VpxEncoder: VideoEncoder {
    public private(set) var config: VideoEncoderConfig
    private let enc: OpaquePointer

    public init(_ config: VideoEncoderConfig) throws {
        var c = neo_vpx_enc_config()
        c.size = UInt32(MemoryLayout<neo_vpx_enc_config>.size)
        c.width = UInt32(config.width)
        c.height = UInt32(config.height)
        c.fps = UInt32(max(1, config.fps))
        c.bitrate_bps = max(1, config.bitrateBps)
        c.temporal_layers = UInt32(min(3, max(1, config.temporalLayers)))
        var err: Int32 = 0
        guard let e = neo_vpx_enc_new(&c, &err) else { throw VpxError(code: err) }
        enc = e
        self.config = config
    }

    deinit { neo_vpx_enc_free(enc) }

    public func reconfigure(bitrateBps: UInt32, fps: Int) {
        if neo_vpx_enc_reconfigure(enc, max(1, bitrateBps), UInt32(max(1, fps))) == 0 {
            config.bitrateBps = bitrateBps
            config.fps = fps
        }
    }

    public func encode(_ frame: VideoFrame, ptsUs: Int64, keyframe: Bool) -> EncodeResult {
        guard frame.width == config.width, frame.height == config.height else { return .failed }
        var out: UnsafePointer<UInt8>?
        var flags: UInt32 = 0
        var temporal: UInt32 = 0
        let n = neo_vpx_enc_encode(
            enc, frame.y, Int32(frame.strideY), frame.u, Int32(frame.strideUV), frame.v, Int32(frame.strideUV), ptsUs, keyframe ? 1 : 0,
            &out, &flags, &temporal)
        if n < 0 { return .failed }
        guard n > 0, let out else { return .skipped }
        return .encoded(
            data: UnsafeRawBufferPointer(start: out, count: Int(n)), keyframe: flags & NEO_VPX_FLAG_KEYFRAME != 0, temporal: Int(temporal))
    }
}

public final class VpxDecoder: VideoDecoder {
    private let dec: OpaquePointer

    public init() throws {
        var err: Int32 = 0
        guard let d = neo_vpx_dec_new(1, &err) else { throw VpxError(code: err) }
        dec = d
    }

    deinit { neo_vpx_dec_free(dec) }

    public func decode(_ data: UnsafeBufferPointer<UInt8>) -> DecodeResult {
        guard let base = data.baseAddress, data.count > 0 else { return .failed }
        var img = neo_vpx_image()
        let rc = neo_vpx_dec_decode(dec, base, data.count, &img)
        if rc < 0 { return .failed }
        guard rc > 0, img.width > 0, img.height > 0, let y = img.planes.0, let u = img.planes.1, let v = img.planes.2 else { return .noPicture }
        let f = VideoFrame(width: Int(img.width), height: Int(img.height))
        f.copy(y: y, strideY: Int(img.strides.0), u: u, strideU: Int(img.strides.1), v: v, strideV: Int(img.strides.2))
        return .picture(f)
    }

    public func reset() { _ = neo_vpx_dec_reset(dec) }
}
