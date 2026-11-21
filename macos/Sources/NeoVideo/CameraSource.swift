// The camera seam: list the devices, open one at a requested capture, and
// deliver raw frames on any one thread at a time (the .NET clients'
// Neo.Video/CameraSource.cs). AVCameraDevices (AVFoundation) is the Mac's;
// SyntheticCameraDevices is a device-less stand-in (a moving test pattern)
// for test mode, the VM suite and the host tests.

import Foundation
import NeoKit

/// An open camera, not yet (or no longer) delivering.
public protocol CameraSource: AnyObject, Sendable {
    var deviceId: String { get }
    /// What the device actually captures (it may differ from what was asked).
    var width: Int { get }
    var height: Int { get }
    var fps: Int { get }
    /// Start delivering frames to handler (from the source's own thread).
    func start(_ handler: CameraFrameHandler)
    /// Stop delivering and release the device; after it returns no frame is delivered. Idempotent.
    func stop()
}

/// The platform's cameras.
public protocol CameraDevices: Sendable {
    /// The cameras present now.
    func list() -> [CameraDeviceInfo]
    /// Open a camera ("" = the default) as close to width x height at fps as
    /// it goes. May wait for the permission prompt: called off the main
    /// actor. Throws CameraError with a message for the user.
    func open(_ deviceId: String, width: Int, height: Int, fps: Int) async throws -> CameraSource
}

/// A synthetic camera: a moving test pattern at the asked size and rate.
public struct SyntheticCameraDevices: CameraDevices {
    public static let deviceId = "synthetic"
    public init() {}
    public func list() -> [CameraDeviceInfo] { [CameraDeviceInfo(id: Self.deviceId, name: "Test pattern")] }
    public func open(_ deviceId: String, width: Int, height: Int, fps: Int) async throws -> CameraSource {
        if !deviceId.isEmpty && deviceId != Self.deviceId { throw CameraError("No camera named \(deviceId).") }
        return SyntheticCameraSource(width: width, height: height, fps: fps)
    }
}

/// Delivers SyntheticFrames pictures on its own thread at its frame rate.
public final class SyntheticCameraSource: CameraSource, @unchecked Sendable {
    public let width: Int
    public let height: Int
    public let fps: Int
    public let seed: Int
    public var deviceId: String { SyntheticCameraDevices.deviceId }
    private let cond = NSCondition()
    private var running = false
    private var thread: Thread?

    public init(width: Int, height: Int, fps: Int, seed: Int = 7) {
        self.width = max(2, width)
        self.height = max(2, height)
        self.fps = min(60, max(1, fps))
        self.seed = seed
    }

    public func start(_ handler: CameraFrameHandler) {
        cond.lock()
        defer { cond.unlock() }
        if thread != nil { return }
        running = true
        let t = Thread { [self] in self.run(handler) }
        t.name = "neo-synthetic-camera"
        t.qualityOfService = .userInteractive
        thread = t
        t.start()
    }

    private func run(_ handler: CameraFrameHandler) {
        let frame = VideoFrame(width: width, height: height)
        let period = 1.0 / Double(fps)
        let start = Date()
        var tick: Int64 = 0
        while true {
            cond.lock()
            let go = running
            cond.unlock()
            if !go { break }
            Self.draw(frame, seed: seed, tick: tick)
            handler.onCameraFrame(RawCameraFrame(frame, captureMonoNs: MonoClock.nowNs))
            tick += 1
            let due = start.addingTimeInterval(Double(tick) * period)
            cond.lock()
            if running { _ = cond.wait(until: due) }
            cond.unlock()
        }
        cond.lock()
        thread = nil
        cond.signal()
        cond.unlock()
    }

    /// SyntheticFrames.draw, compiled here with optimisation (NeoVideo is -O even in debug builds).
    static func draw(_ f: VideoFrame, seed: Int, tick: Int64) {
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
        f.u.update(repeating: UInt8(64 + (hue >> 8) % 128), count: f.strideUV * f.chromaHeight)
        f.v.update(repeating: UInt8(64 + (hue >> 16) % 128), count: f.strideUV * f.chromaHeight)
    }

    public func stop() {
        cond.lock()
        running = false
        cond.broadcast()
        let current = thread
        while thread != nil && current != Thread.current { cond.wait() }
        cond.unlock()
    }

    deinit { stop() }
}
