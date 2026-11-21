// The send loop of docs/libneo.md, "Sending", between a camera source and
// libneo (the .NET clients' Neo.Video/CameraSender.cs): every captured frame
// is copied (and converted to I420), the local preview gets a copy, and an
// encode thread takes the newest frame and asks the core what to do with it:
//
//   tok = neo_camera_frame(capture_mono_ns, &order)
//   tok > 0: for each layer that encodes, scale to its size, encode (a
//            keyframe when ordered) and neo_camera_submit the output with its
//            flags and temporal id
//   a new config_gen: reconfigure each encoder's bitrate and frame rate
//   a layer's size (or the temporal layers) changed: recreate its encoder
//
// The encode thread never blocks the capture thread: a frame that arrives
// while one is being encoded replaces the one waiting (the core paces and
// skips frames anyway).

import Foundation
import NeoKit

/// What the send loop did, for tests and diagnostics.
public struct CameraSenderStats: Equatable, Sendable {
    public var framesIn = 0, framesTaken = 0, encoded = 0, keyframes = 0, skipped = 0, failed = 0, submitted = 0, refused = 0, rejected = 0
    public var encodeMsTotal = 0.0
    public var encodeMsAverage: Double { encoded == 0 ? 0 : encodeMsTotal / Double(encoded) }
}

/// Where a camera source delivers its frames. Must not block for long (copy, then return).
public protocol CameraFrameHandler: AnyObject, Sendable {
    func onCameraFrame(_ frame: RawCameraFrame)
    /// The device stopped by itself (unplugged, taken by another app); message for the user.
    func onCameraLost(_ message: String)
}

public final class CameraSender: CameraFrameHandler, @unchecked Sendable {
    private let core: NeoCore
    private let codecs: VideoCodecFactory
    private let cond = NSCondition()
    // Under cond:
    private var pending: VideoFrame?
    private var pendingNs: UInt64 = 0
    private var free: VideoFrame?
    private var stopping = false
    private var resetRequested = false
    private var stats = CameraSenderStats()
    private var lastPreviewNs: UInt64 = 0
    /// Gets a copy of the capture for the local preview (mirrored), at most previewFps a second.
    private let preview: (@Sendable (VideoFrame) -> Void)?
    public var previewFps = 15
    /// The source stopped by itself (any thread).
    public var onLost: (@Sendable (String) -> Void)?
    // The encode thread's own:
    private var encoders: [VideoEncoder?] = [nil, nil]
    private var scaled: [VideoFrame?] = [nil, nil]
    private var configGen = UInt32.max
    private var thread: Thread?

    public init(core: NeoCore, codecs: VideoCodecFactory, preview: (@Sendable (VideoFrame) -> Void)? = nil) {
        self.core = core
        self.codecs = codecs
        self.preview = preview
        let t = Thread { [unowned self] in self.run() }
        t.name = "neo-camera-encode"
        t.qualityOfService = .userInteractive
        thread = t
        t.start()
    }

    public var currentStats: CameraSenderStats {
        cond.lock()
        defer { cond.unlock() }
        return stats
    }

    // MARK: - capture thread

    public func onCameraFrame(_ frame: RawCameraFrame) {
        guard frame.width > 0, frame.height > 0 else { return }
        let now = frame.captureMonoNs != 0 ? frame.captureMonoNs : MonoClock.nowNs
        cond.lock()
        if stopping {
            cond.unlock()
            return
        }
        stats.framesIn += 1
        var f = pending ?? free
        if pending == nil { free = nil }
        if let x = f, x.width != frame.width || x.height != frame.height { f = nil }
        let target = f ?? VideoFrame(width: frame.width, height: frame.height)
        Pixels.toI420(frame, target)
        pending = target
        pendingNs = now
        let previewDue = preview != nil && previewFps > 0 && now &- lastPreviewNs >= 1_000_000_000 / UInt64(previewFps)
        if previewDue { lastPreviewNs = now }
        cond.signal()
        cond.unlock()
        if previewDue, let preview {
            let copy = VideoFrame(width: frame.width, height: frame.height)
            Pixels.toI420(frame, copy)
            copy.mirrored = true
            preview(copy)
        }
    }

    public func onCameraLost(_ message: String) { onLost?(message) }

    /// Drop the encoders (a camera stopped or restarted with another capture); the next order recreates them.
    public func resetEncoders() {
        cond.lock()
        resetRequested = true
        pending = nil
        cond.signal()
        cond.unlock()
    }

    // MARK: - encode thread

    private func run() {
        while true {
            cond.lock()
            while !stopping && !resetRequested && pending == nil { cond.wait() }
            if stopping {
                cond.unlock()
                break
            }
            let reset = resetRequested
            resetRequested = false
            let f = pending
            let ns = pendingNs
            pending = nil
            cond.unlock()
            if reset { disposeEncoders() }
            guard let f else { continue }
            autoreleasepool { process(f, ns) }
            cond.lock()
            if free == nil && !stopping { free = f }
            cond.unlock()
        }
        disposeEncoders()
    }

    private func count(_ body: (inout CameraSenderStats) -> Void) {
        cond.lock()
        body(&stats)
        cond.unlock()
    }

    private func process(_ frame: VideoFrame, _ captureNs: UInt64) {
        var order = CameraOrder()
        let tok = core.cameraFrame(captureMonoNs: captureNs, order: &order)
        if tok < 0 {
            // Off: nothing to keep.
            disposeEncoders()
            return
        }
        if order.configGen != configGen {
            configGen = order.configGen
            for (i, l) in order.layers.enumerated() {
                if let e = encoders[i], e.config.width == l.width, e.config.height == l.height { e.reconfigure(bitrateBps: l.bitrate, fps: order.fps) }
            }
        }
        if tok == 0 { return }
        count { $0.framesTaken += 1 }
        let ptsUs = Int64(captureNs / 1000)
        for (i, l) in order.layers.enumerated() {
            guard l.encode, !l.paused, l.width > 0, l.height > 0 else { continue }
            guard let enc = encoder(i, l, order) else {
                submit(UInt32(tok), i, NeoResult.cameraFailed, 0, UnsafeRawBufferPointer(start: nil, count: 0))
                continue
            }
            let input = scaledFrame(i, frame, l.width, l.height)
            let started = DispatchTime.now().uptimeNanoseconds
            let r = enc.encode(input, ptsUs: ptsUs, keyframe: l.keyframe)
            let ms = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6
            switch r {
            case let .encoded(data, keyframe, temporal):
                count {
                    $0.encoded += 1
                    $0.encodeMsTotal += ms
                    if keyframe { $0.keyframes += 1 }
                }
                submit(UInt32(tok), i, keyframe ? NeoResult.cameraKeyframe : 0, UInt8(clamping: temporal), data)
            case .skipped:
                count { $0.skipped += 1 }
                submit(UInt32(tok), i, NeoResult.cameraSkipped, 0, UnsafeRawBufferPointer(start: nil, count: 0))
            case .failed:
                count { $0.failed += 1 }
                encoders[i] = nil
                submit(UInt32(tok), i, NeoResult.cameraFailed, 0, UnsafeRawBufferPointer(start: nil, count: 0))
            }
        }
    }

    private func submit(_ token: UInt32, _ layer: Int, _ flags: UInt8, _ temporal: UInt8, _ data: UnsafeRawBufferPointer) {
        let rc = core.cameraSubmit(token: token, layer: layer, flags: flags, temporal: temporal, data: data)
        count {
            if rc == NeoResult.ok { $0.submitted += 1 } else if rc == NeoResult.invalid { $0.rejected += 1 } else { $0.refused += 1 }
        }
    }

    private func encoder(_ i: Int, _ l: CameraLayerOrder, _ order: CameraOrder) -> VideoEncoder? {
        let temporal = max(1, order.temporalLayers)
        if let e = encoders[i], e.config.width != l.width || e.config.height != l.height || e.config.temporalLayers != temporal {
            encoders[i] = nil
        }
        if let e = encoders[i] { return e }
        let e = try? codecs.makeEncoder(VideoEncoderConfig(width: l.width, height: l.height, fps: max(1, order.fps), bitrateBps: l.bitrate, temporalLayers: temporal))
        encoders[i] = e
        return e
    }

    private func scaledFrame(_ i: Int, _ src: VideoFrame, _ w: Int, _ h: Int) -> VideoFrame {
        if src.width == w && src.height == h { return src }
        var dst = scaled[i]
        if dst == nil || dst!.width != w || dst!.height != h {
            dst = VideoFrame(width: w, height: h)
            scaled[i] = dst
        }
        Pixels.scale(src, dst!)
        return dst!
    }

    private func disposeEncoders() {
        encoders = [nil, nil]
        scaled = [nil, nil]
        configGen = .max
    }

    /// Stop the encode thread (waits for it).
    public func stop() {
        cond.lock()
        if stopping {
            cond.unlock()
            return
        }
        stopping = true
        pending = nil
        free = nil
        cond.signal()
        cond.unlock()
        while thread?.isFinished == false && Thread.current != thread { usleep(1000) }
    }

    deinit { stop() }
}
