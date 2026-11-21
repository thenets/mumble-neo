// A picture for drawing, and where the engine hands camera pictures to the
// UI. The live engine decodes received cameras (NeoVideo's VP9 decoder) and
// copies the local capture for the self preview; FakeEngine draws synthetic
// ones. NeoUI draws them (CameraGrid).

import Foundation

/// One I420 picture (8-bit 4:2:0: a full-size Y plane, then U and V at half
/// width and height, rounded up), in one buffer with tight strides. Whoever
/// holds it may read it from any thread; it is written only by the code that
/// made it, before handing it over.
public final class VideoFrame: @unchecked Sendable {
    public let width: Int
    public let height: Int
    public let strideY: Int
    /// The stride of U and V.
    public let strideUV: Int
    /// The rows of U and V.
    public let chromaHeight: Int
    /// Bytes: Y, then U, then V.
    public let length: Int
    /// Microseconds on the sender's media timeline (0 for a local or synthetic frame).
    public var timestampUs: Int64 = 0
    /// Draw it mirrored (the local preview).
    public var mirrored = false
    public let data: UnsafeMutablePointer<UInt8>

    public init(width: Int, height: Int) {
        precondition(width > 0 && height > 0, "a VideoFrame needs a size")
        self.width = width
        self.height = height
        strideY = width
        strideUV = (width + 1) / 2
        chromaHeight = (height + 1) / 2
        length = strideY * height + 2 * strideUV * chromaHeight
        data = .allocate(capacity: length)
    }

    deinit { data.deallocate() }

    public var y: UnsafeMutablePointer<UInt8> { data }
    public var u: UnsafeMutablePointer<UInt8> { data + strideY * height }
    public var v: UnsafeMutablePointer<UInt8> { data + strideY * height + strideUV * chromaHeight }

    /// Copy planes with any strides into this frame (sizes must match).
    public func copy(
        y srcY: UnsafePointer<UInt8>, strideY sy: Int, u srcU: UnsafePointer<UInt8>, strideU su: Int,
        v srcV: UnsafePointer<UInt8>, strideV sv: Int
    ) {
        Self.copyPlane(srcY, sy, y, strideY, width, height)
        let cw = (width + 1) / 2
        Self.copyPlane(srcU, su, u, strideUV, cw, chromaHeight)
        Self.copyPlane(srcV, sv, v, strideUV, cw, chromaHeight)
    }

    static func copyPlane(_ src: UnsafePointer<UInt8>, _ srcStride: Int, _ dst: UnsafeMutablePointer<UInt8>, _ dstStride: Int, _ w: Int, _ rows: Int) {
        if srcStride == dstStride && srcStride == w {
            dst.update(from: src, count: w * rows)
            return
        }
        for r in 0..<rows { (dst + r * dstStride).update(from: src + r * srcStride, count: w) }
    }

    /// A copy of this frame.
    public func clone() -> VideoFrame {
        let f = VideoFrame(width: width, height: height)
        f.data.update(from: data, count: length)
        f.timestampUs = timestampUs
        f.mirrored = mirrored
        return f
    }

    /// The mean of the Y plane (tests: a picture, not a black frame).
    public var meanLuma: Double {
        var sum = 0
        for r in 0..<height {
            let row = y + r * strideY
            for c in 0..<width { sum += Int(row[c]) }
        }
        return Double(sum) / Double(width * height)
    }
}

/// Where camera pictures go for drawing. Called from worker threads (one per
/// camera, never two at once for the same session).
public protocol CameraFrameSink: AnyObject, Sendable {
    /// A picture of session's camera to show now; session `CameraFrames.selfSession` is your own preview.
    func cameraFrame(_ session: SessionID, _ frame: VideoFrame)
    /// No picture of session's camera follows (it ended, or stopped being watched): clear its tile.
    func cameraEnded(_ session: SessionID)
}

public enum CameraFrames {
    /// The session the local preview is given under (no real session is 0).
    public static let selfSession: SessionID = 0
}

/// CLOCK_UPTIME_RAW in nanoseconds: libneo's recv_mono_ns / capture clock on macOS.
public enum MonoClock {
    public static var nowNs: UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }
}

/// Synthetic camera pictures: a colour per seed, a diagonal gradient that
/// moves with the tick and a bar that sweeps across, so motion (and a frozen
/// picture) is easy to see. FakeEngine draws its cameras with it; NeoVideo's
/// synthetic source feeds it to the real encoder (test mode) when there is no
/// camera device. The same drawing as Neo.Core's SyntheticFrames.
public enum SyntheticFrames {
    public static func make(width: Int, height: Int, seed: Int, tick: Int64) -> VideoFrame {
        let f = VideoFrame(width: width, height: height)
        draw(f, seed: seed, tick: tick)
        return f
    }

    public static func draw(_ f: VideoFrame, seed: Int, tick: Int64) {
        let w = f.width, h = f.height
        let shift = Int(tick &* 3 % 256)
        let bar = Int(tick &* 4 % Int64(max(1, w)))
        let barWidth = max(2, w / 24)
        for row in 0..<h {
            let line = f.y + row * f.strideY
            let rowPart = row * 128 / h
            for col in 0..<w {
                var v = 40 + (((col * 128 / w) + rowPart + shift) & 0x7f)
                if col >= bar && col < bar + barWidth { v = 235 }
                line[col] = UInt8(v)
            }
        }
        let hue = UInt32(truncatingIfNeeded: seed) &* 2_654_435_761
        let u = UInt8(64 + (hue >> 8) % 128)
        let v = UInt8(64 + (hue >> 16) % 128)
        f.u.update(repeating: u, count: f.strideUV * f.chromaHeight)
        f.v.update(repeating: v, count: f.strideUV * f.chromaHeight)
    }
}
