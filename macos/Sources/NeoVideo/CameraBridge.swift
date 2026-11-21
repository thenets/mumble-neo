// NeoKit's LiveCamera over the pieces here: the cameras (AVFoundation, or
// the synthetic test pattern), the VP9 codec (libvpx), the send loop
// (CameraSender) and the viewers (CameraReceiver). LiveEngine drives it;
// NeoLive's LiveStack builds it next to the libneo client (the .NET
// clients' Neo.Video/CameraBridge.cs):
//
//   let bridge = CameraBridge(core: client, devices: AVCameraDevices())
//   LiveEngine(core: client, ..., camera: bridge)
//   ClientConfig.camera = true            // camera-v1 in Hello
//
// The pictures (decoded cameras, and the capture as the local preview under
// CameraFrames.selfSession, mirrored) go to the sink the UI sets
// (Engine.setCameraSink).

import Foundation
import NeoKit
import Synchronization

@MainActor
public final class CameraBridge: LiveCamera {
    nonisolated let core: NeoCore
    nonisolated let deviceList: (any CameraDevices)?
    nonisolated let codecs: VideoCodecFactory
    public let sender: CameraSender
    public let receiver: CameraReceiver
    private let sinkRelay = SinkRelay()
    private var source: CameraSource?
    private var opening = 0
    public var onLost: (@MainActor (String) -> Void)?

    /// - Parameters:
    ///   - devices: the cameras; nil: this client only receives.
    public init(core: NeoCore, devices: (any CameraDevices)?, codecs: VideoCodecFactory = VpxCodecFactory(), pace: Bool = true) {
        self.core = core
        self.deviceList = devices
        self.codecs = codecs
        let relay = sinkRelay
        sender = CameraSender(core: core, codecs: codecs) { frame in relay.preview(frame) }
        receiver = CameraReceiver(core: core, codecs: codecs, pace: pace)
        receiver.sink = relay
        sender.onLost = { [weak self] message in
            Task { @MainActor in self?.onLost?(message) }
        }
        core.setCameraReceiver(receiver)
    }

    public var support: CameraSupport {
        if !codecs.available { return CameraSupport(encode: false, decode: false, reason: codecs.reason ?? "No VP9 codec") }
        if deviceList == nil { return CameraSupport(encode: false, decode: true, reason: "Camera capture is off in this build") }
        return CameraSupport(encode: true, decode: true)
    }

    public var temporalLayers: Int { codecs.temporalLayers }

    public func devices() -> [CameraDeviceInfo] { deviceList?.list() ?? [] }

    /// The open device, if any.
    public var isOpen: Bool { source != nil }

    public func open(device: String, quality: CameraQuality) async throws -> CameraCapture {
        guard let deviceList, codecs.available else { throw CameraError(support.reason ?? "No camera support.") }
        let cap = quality.capture
        opening += 1
        let gen = opening
        let s = try await deviceList.open(device, width: cap.width, height: cap.height, fps: cap.fps)
        if gen != opening {
            // Closed (or opened again) while this one was opening.
            s.stop()
            throw CameraError("The camera was turned off.")
        }
        let old = source
        source = s
        old?.stop()
        sender.resetEncoders()
        sinkRelay.previewOn.store(true, ordering: .relaxed)
        s.start(sender)
        return CameraCapture(width: s.width, height: s.height, fps: s.fps, device: s.deviceId)
    }

    public func close() {
        opening += 1
        let old = source
        source = nil
        sinkRelay.previewOn.store(false, ordering: .relaxed)
        old?.stop()
        sender.resetEncoders()
        sinkRelay.sink?.cameraEnded(CameraFrames.selfSession)
    }

    public func viewer(_ session: SessionID, ended: Bool) { receiver.viewer(session, ended: ended) }
    public func resetViewers() { receiver.resetAll() }
    public func setSink(_ sink: (any CameraFrameSink)?) { sinkRelay.sink = sink }

    /// Stop everything (the stack is going away).
    public func dispose() {
        close()
        core.setCameraReceiver(nil)
        receiver.dispose()
        sender.stop()
    }
}

/// The receiver's pictures and the preview, passed on to the UI's sink.
final class SinkRelay: CameraFrameSink, @unchecked Sendable {
    private let box = Mutex<(any CameraFrameSink)?>(nil)
    let previewOn = Atomic<Bool>(false)

    var sink: (any CameraFrameSink)? {
        get { box.withLock { $0 } }
        set { box.withLock { $0 = newValue } }
    }

    func preview(_ frame: VideoFrame) {
        guard previewOn.load(ordering: .relaxed) else { return }
        sink?.cameraFrame(CameraFrames.selfSession, frame)
    }

    func cameraFrame(_ session: SessionID, _ frame: VideoFrame) { sink?.cameraFrame(session, frame) }
    func cameraEnded(_ session: SessionID) { sink?.cameraEnded(session) }
}
