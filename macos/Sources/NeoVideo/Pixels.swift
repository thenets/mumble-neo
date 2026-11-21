// Picture plumbing for the send side: a raw capture (I420 or NV12, any
// strides) into an I420 VideoFrame, and an I420 frame scaled to a layer's
// size (libneo orders the top size and half of it). vImage does the work.

import Accelerate
import Foundation
import NeoKit

public enum RawPixelFormat: Sendable {
    /// Y plane, then U and V planes at half size.
    case i420
    /// Y plane, then one interleaved UV plane at half size (AVFoundation's 420v / 420f).
    case nv12
}

/// One captured frame over the source's buffers: valid only during the
/// handler call. For NV12, `u` holds the interleaved UV plane and `v` is nil.
public struct RawCameraFrame {
    public var format: RawPixelFormat
    public var width: Int
    public var height: Int
    public var y: UnsafePointer<UInt8>
    public var strideY: Int
    public var u: UnsafePointer<UInt8>
    public var strideU: Int
    public var v: UnsafePointer<UInt8>?
    public var strideV: Int
    /// When it was captured, on MonoClock (0: now).
    public var captureMonoNs: UInt64

    public init(
        format: RawPixelFormat, width: Int, height: Int, y: UnsafePointer<UInt8>, strideY: Int, u: UnsafePointer<UInt8>, strideU: Int,
        v: UnsafePointer<UInt8>?, strideV: Int, captureMonoNs: UInt64
    ) {
        self.format = format
        self.width = width
        self.height = height
        self.y = y
        self.strideY = strideY
        self.u = u
        self.strideU = strideU
        self.v = v
        self.strideV = strideV
        self.captureMonoNs = captureMonoNs
    }

    /// An I420 VideoFrame wrapped as a raw frame.
    public init(_ f: VideoFrame, captureMonoNs: UInt64 = 0) {
        self.init(
            format: .i420, width: f.width, height: f.height, y: UnsafePointer(f.y), strideY: f.strideY, u: UnsafePointer(f.u),
            strideU: f.strideUV, v: UnsafePointer(f.v), strideV: f.strideUV, captureMonoNs: captureMonoNs)
    }
}

public enum Pixels {
    /// Copy (I420) or deinterleave (NV12) a raw frame into dst (same size).
    public static func toI420(_ src: RawCameraFrame, _ dst: VideoFrame) {
        precondition(src.width == dst.width && src.height == dst.height, "size mismatch")
        if src.format == .i420, let v = src.v {
            dst.copy(y: src.y, strideY: src.strideY, u: src.u, strideU: src.strideU, v: v, strideV: src.strideV)
            return
        }
        for r in 0..<src.height { (dst.y + r * dst.strideY).update(from: src.y + r * src.strideY, count: src.width) }
        let cw = (src.width + 1) / 2
        for r in 0..<dst.chromaHeight {
            let s = src.u + r * src.strideU
            let ur = dst.u + r * dst.strideUV
            let vr = dst.v + r * dst.strideUV
            for c in 0..<cw {
                ur[c] = s[2 * c]
                vr[c] = s[2 * c + 1]
            }
        }
    }

    /// Scale src into dst (any sizes), each plane with vImage's high-quality resampling.
    public static func scale(_ src: VideoFrame, _ dst: VideoFrame) {
        if src.width == dst.width && src.height == dst.height {
            dst.data.update(from: src.data, count: src.length)
            return
        }
        scalePlane(src.y, src.strideY, src.width, src.height, dst.y, dst.strideY, dst.width, dst.height)
        let scw = (src.width + 1) / 2, dcw = (dst.width + 1) / 2
        scalePlane(src.u, src.strideUV, scw, src.chromaHeight, dst.u, dst.strideUV, dcw, dst.chromaHeight)
        scalePlane(src.v, src.strideUV, scw, src.chromaHeight, dst.v, dst.strideUV, dcw, dst.chromaHeight)
    }

    static func scalePlane(
        _ s: UnsafeMutablePointer<UInt8>, _ ss: Int, _ sw: Int, _ sh: Int, _ d: UnsafeMutablePointer<UInt8>, _ ds: Int, _ dw: Int, _ dh: Int
    ) {
        var a = vImage_Buffer(data: s, height: vImagePixelCount(sh), width: vImagePixelCount(sw), rowBytes: ss)
        var b = vImage_Buffer(data: d, height: vImagePixelCount(dh), width: vImagePixelCount(dw), rowBytes: ds)
        _ = vImageScale_Planar8(&a, &b, nil, vImage_Flags(kvImageEdgeExtend))
    }
}
