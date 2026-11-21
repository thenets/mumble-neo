// The viewer side of docs/libneo.md, "Watching" (the .NET clients'
// Neo.Video/CameraReceiver.cs): on_camera_frame hands each watched sender's
// frames over on one libneo thread per sender, which must not block. Each
// sender gets a pipe: a bounded queue of copied frames and a thread that
// decodes them (one VP9 decoder per sender), waits for each picture's
// present_mono_ns, and gives it to the frame sink.
//
//   reset frame       flush the decoder and what is queued
//   decode error      reset the decoder, neo_camera_decoder_reset (the core
//                     gives the GOP up and resumes at the next keyframe)
//   queue overflow    the same: drop what is queued, reset, ask for a keyframe
//   viewer ended      free the decoder; the sink's cameraEnded clears the tile

import Foundation
import NeoKit
import Synchronization

/// Per-sender counters, for tests and diagnostics.
public struct CameraViewerCounters: Equatable, Sendable {
    public var received = 0, decoded = 0, presented = 0, decodeErrors = 0, resets = 0, overflows = 0
}

public final class CameraReceiver: CoreCameraReceiver, @unchecked Sendable {
    /// Frames queued per sender before the queue is given up (libneo keeps its own 64).
    public static let queueLimit = 16
    /// The longest wait for a present time, ns (a later one is shown at once).
    public static let maxPresentWaitNs: UInt64 = 500_000_000

    private let core: NeoCore
    private let codecs: VideoCodecFactory
    private let pipes = Mutex<[SessionID: Pipe]>([:])
    private let sinkBox = Mutex<(any CameraFrameSink)?>(nil)
    private let disposed = Atomic<Bool>(false)
    /// Wait for present_mono_ns before handing a picture over (tests turn it off).
    public let pace: Bool

    public init(core: NeoCore, codecs: VideoCodecFactory, pace: Bool = true) {
        self.core = core
        self.codecs = codecs
        self.pace = pace
    }

    public var sink: (any CameraFrameSink)? {
        get { sinkBox.withLock { $0 } }
        set { sinkBox.withLock { $0 = newValue } }
    }

    /// The senders with a pipe now.
    public var senders: [SessionID] { pipes.withLock { Array($0.keys).sorted() } }

    public func counters(_ session: SessionID) -> CameraViewerCounters? { pipes.withLock { $0[session] }?.counters }

    // MARK: - libneo's threads

    public func coreCameraFrame(_ frame: CoreVideoFrame) {
        if disposed.load(ordering: .relaxed) { return }
        let pipe = pipes.withLock { p in
            if let x = p[frame.sender] { return x }
            let x = Pipe(owner: self, session: frame.sender)
            p[frame.sender] = x
            return x
        }
        pipe.enqueue(frame)
    }

    // MARK: - the engine (LiveCamera)

    /// A viewer started (a decoder is made with the first frame) or ended (freed; the tile is cleared).
    public func viewer(_ session: SessionID, ended: Bool) {
        guard ended else { return }
        pipes.withLock { $0.removeValue(forKey: session) }?.stop()
        sink?.cameraEnded(session)
    }

    /// Every viewer ends.
    public func resetAll() {
        for s in senders { viewer(s, ended: true) }
    }

    public func dispose() {
        disposed.store(true, ordering: .relaxed)
        let all = pipes.withLock { p in
            defer { p.removeAll() }
            return Array(p.values)
        }
        for p in all { p.stop() }
    }

    fileprivate func decoderReset(_ session: SessionID) { core.cameraDecoderReset(session) }
    fileprivate func makeDecoder() throws -> VideoDecoder { try codecs.makeDecoder() }

    private struct Packet {
        var data: [UInt8]?
        var keyframe = false
        var presentMonoNs: UInt64 = 0
        var timestampUs: Int64 = 0
        var isReset: Bool { data == nil }
    }

    private final class Pipe: @unchecked Sendable {
        let owner: CameraReceiver
        let session: SessionID
        let cond = NSCondition()
        var queue: [Packet] = []
        var stopped = false
        var counts = CameraViewerCounters()

        init(owner: CameraReceiver, session: SessionID) {
            self.owner = owner
            self.session = session
            let t = Thread { [self] in self.run() }
            t.name = "neo-camera-view-\(session)"
            t.qualityOfService = .userInteractive
            t.start()
        }

        var counters: CameraViewerCounters {
            cond.lock()
            defer { cond.unlock() }
            return counts
        }

        func enqueue(_ f: CoreVideoFrame) {
            var overflow = false
            cond.lock()
            counts.received += 1
            if f.reset {
                queue = [Packet()]
            } else if queue.count >= CameraReceiver.queueLimit {
                // Behind: give the GOP up, start again at a keyframe.
                queue = [Packet()]
                counts.overflows += 1
                overflow = true
            } else {
                queue.append(Packet(data: Array(f.data), keyframe: f.keyframe, presentMonoNs: f.presentMonoNs, timestampUs: f.timestampUs))
            }
            cond.signal()
            cond.unlock()
            if overflow { owner.decoderReset(session) }
        }

        func stop() {
            cond.lock()
            stopped = true
            queue.removeAll()
            cond.signal()
            cond.unlock()
        }

        private func run() {
            var decoder: VideoDecoder?
            var waitKey = true
            while true {
                cond.lock()
                while !stopped && queue.isEmpty { cond.wait() }
                if stopped {
                    cond.unlock()
                    break
                }
                let p = queue.removeFirst()
                cond.unlock()
                guard let data = p.data else {
                    decoder?.reset()
                    waitKey = true
                    cond.lock()
                    counts.resets += 1
                    cond.unlock()
                    continue
                }
                if waitKey && !p.keyframe { continue }
                waitKey = false
                if decoder == nil { decoder = try? owner.makeDecoder() }
                guard let dec = decoder else { break }
                let r = data.withUnsafeBufferPointer { dec.decode($0) }
                switch r {
                case .failed:
                    cond.lock()
                    counts.decodeErrors += 1
                    cond.unlock()
                    dec.reset()
                    waitKey = true
                    owner.decoderReset(session)
                case .noPicture:
                    break
                case .picture(let picture):
                    cond.lock()
                    counts.decoded += 1
                    cond.unlock()
                    picture.timestampUs = p.timestampUs
                    if owner.pace && p.presentMonoNs != 0 { waitUntil(p.presentMonoNs) }
                    cond.lock()
                    let isStopped = stopped
                    if !isStopped { counts.presented += 1 }
                    cond.unlock()
                    if isStopped { break }
                    owner.sink?.cameraFrame(session, picture)
                }
            }
        }

        private func waitUntil(_ presentNs: UInt64) {
            let now = MonoClock.nowNs
            guard presentNs > now else { return }
            let wait = presentNs - now
            if wait > CameraReceiver.maxPresentWaitNs { return }
            cond.lock()
            _ = cond.wait(until: Date(timeIntervalSinceNow: Double(wait) / 1e9))
            cond.unlock()
        }
    }
}
