// The live engine's camera video: the protocol half that the web client's
// engine does around its camera pipeline, over libneo's neo_camera_* calls
// and CAMERA events (docs/libneo.md, "Camera video"). The media half
// (device, VP9, frames) is the LiveCamera given to init. A port of the .NET
// clients' Neo.Core/Live/LiveEngine.Camera.cs.
//
//   startCamera: open the device (LiveCamera.open), then neo_camera_start
//     with the capture it got; resolves on the CAMERA started event
//     (localCamera live) or the stopped one (REFUSED: idle with the reason).
//   CAMERA stopped (any reason but our own stop): release the device, idle
//     with the reason. viewer: decoders. watch_refused: an engine event.
//   RECONNECTING: a live camera shows as starting; libneo restarts it after
//     CONNECTED by itself (a started event). The wanted set is sent again
//     after every CONNECTED.

import Foundation
import NeoProto

extension LiveEngine {
    private static let notConnected = CommandError(code: .disconnected, message: "Not connected.")
    private static let cancelled = CommandError(code: .disconnected, message: "The camera was turned off.")

    public var cameraSupport: CameraSupport {
        guard core.cameraEnabled else {
            var s = CameraSupport.none
            s.reason = "This build does not announce camera video"
            return s
        }
        return camera.support
    }

    public func cameraDevices() -> [CameraDeviceInfo] { camera.devices() }

    public func startCamera(_ request: CameraStartRequest) async -> CommandResult {
        guard case .connected = status else { return .failure(Self.notConnected) }
        let support = cameraSupport
        if !support.encode {
            return .failure(CommandError(code: .unimplemented, message: support.reason ?? "This \(ClientIdentity.device()) cannot send camera video."))
        }
        if world.config?.camera.enabled != true {
            return .failure(CommandError(code: .unimplemented, message: "Cameras are turned off on this server."))
        }
        guard localCamera.isIdle else { return .success(.none) }
        cameraGen += 1
        let gen = cameraGen
        cameraRequest = request
        setLocalCamera(.starting)
        let capture: CameraCapture
        do {
            capture = try await camera.open(device: request.device, quality: request.quality)
        } catch {
            if gen != cameraGen { return .failure(Self.cancelled) }
            let message = (error as? CameraError)?.message ?? "The camera could not be opened (\(error))."
            setLocalCamera(.idle(error: message))
            return .failure(CommandError(code: .internal, message: message))
        }
        if gen != cameraGen {
            // Stopped (or disconnected) while the device was opening.
            camera.close()
            return .failure(Self.cancelled)
        }
        cameraCapture = capture
        do {
            try core.cameraStart(startOptions(capture, request.quality))
        } catch {
            camera.close()
            cameraCapture = nil
            let state = (error as? LibNeoError) == .state
            let message = state ? "Not connected with camera video." : "The camera could not start (\(error))."
            setLocalCamera(.idle(error: message))
            return .failure(CommandError(code: state ? .disconnected : .invalidArgument, message: message))
        }
        let timeout = options.requestTimeoutMs
        return await withCheckedContinuation { c in
            cameraStartWaiter = c
            cameraStartTimer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(Int(timeout)))
                guard let self, !Task.isCancelled, gen == self.cameraGen, self.cameraStartWaiter != nil else { return }
                self.core.cameraStop()
                self.stopCameraLocal(.failure(CommandError(code: .timeout, message: "The server did not answer.")))
                self.setLocalCamera(.idle(error: "The server did not answer."))
            }
        }
    }

    /// libneo's CameraStartOptions for an opened capture.
    func startOptions(_ capture: CameraCapture, _ quality: CameraQuality) -> Libneo_V1_CameraStartOptions {
        var o = Libneo_V1_CameraStartOptions()
        o.captureWidth = UInt32(max(1, capture.width))
        o.captureHeight = UInt32(max(1, capture.height))
        o.captureFps = UInt32(max(1, capture.fps))
        o.quality = Libneo_V1_CameraQuality(rawValue: quality.wire) ?? .auto
        o.temporalLayers = UInt32(min(3, max(1, camera.temporalLayers)))
        return o
    }

    public func stopCamera() {
        if localCamera.isIdle && cameraCapture == nil && cameraStartWaiter == nil { return }
        core.cameraStop()
        stopCameraLocal(.failure(Self.cancelled))
        setLocalCamera(.off)
    }

    /// Release the device and settle a start in flight (the camera is off as far as we are concerned).
    func stopCameraLocal(_ settle: CommandResult?) {
        cameraGen += 1
        camera.close()
        cameraCapture = nil
        settleCameraStart(settle)
    }

    func settleCameraStart(_ result: CommandResult?) {
        let c = cameraStartWaiter
        cameraStartWaiter = nil
        cameraStartTimer?.cancel()
        cameraStartTimer = nil
        if let c { c.resume(returning: result ?? .failure(Self.cancelled)) }
    }

    public func setCameraQuality(_ quality: CameraQuality) async -> CommandResult {
        cameraRequest.quality = quality
        guard case let .live(share, w, h, fps, _, device) = localCamera else { return .success(.none) }
        do {
            try core.cameraSetQuality(quality)
        } catch {
            return .failure(CommandError(code: .invalidArgument, message: "\(error)"))
        }
        setLocalCamera(.live(shareId: share, width: w, height: h, framerate: fps, quality: quality, device: device))
        return .success(.none)
    }

    public func setCameraDevice(_ device: String) async -> CommandResult {
        cameraRequest.device = device
        guard case .live = localCamera, cameraCapture != nil else { return .success(.none) }
        let gen = cameraGen
        let capture: CameraCapture
        do {
            capture = try await camera.open(device: device, quality: cameraRequest.quality)
        } catch {
            return .failure(CommandError(code: .internal, message: (error as? CameraError)?.message ?? "\(error)"))
        }
        if gen != cameraGen { return .failure(Self.cancelled) }
        cameraCapture = capture
        do {
            try core.cameraReplace(startOptions(capture, cameraRequest.quality))
        } catch {
            return .failure(CommandError(code: .invalidArgument, message: "\(error)"))
        }
        return .success(.none)
    }

    public func setCameraWatch(_ wants: [CameraWant]) {
        cameraWants = Array(wants.prefix(CameraSelectors.maxWatched))
        sendCameraWatch()
    }

    public func setCameraSink(_ sink: (any CameraFrameSink)?) { camera.setSink(sink) }

    /// libneo's CameraWatchSet for the wanted set.
    nonisolated public static func watchSet(_ wants: [CameraWant]) -> Libneo_V1_CameraWatchSet {
        var set = Libneo_V1_CameraWatchSet()
        set.wants = wants.map { w in
            var x = Libneo_V1_CameraWant()
            x.session = w.session
            x.quality = Libneo_V1_CameraQuality(rawValue: w.quality.wire) ?? .auto
            x.tileWidth = w.tileWidth
            x.tileHeight = w.tileHeight
            return x
        }
        return set
    }

    func sendCameraWatch() {
        guard case .connected = status, core.cameraEnabled else { return }
        // Not connected with camera-v1 (yet): sent again after CONNECTED.
        try? core.cameraWatch(Self.watchSet(cameraWants))
    }

    /// The device stopped by itself: the camera turns off with its message.
    func cameraLost(_ message: String) {
        if disposed || (localCamera.isIdle && cameraCapture == nil) { return }
        core.cameraStop()
        stopCameraLocal(.failure(CommandError(code: .internal, message: message)))
        setLocalCamera(.idle(error: message))
    }

    func cameraReconnecting() {
        // libneo keeps the camera and starts it again after CONNECTED.
        if case .live = localCamera { setLocalCamera(.starting) }
    }

    /// The connection is gone for good (disconnect, FAILED): no camera, no viewers, no wanted set.
    func cameraDisconnected() {
        camera.resetViewers()
        cameraWants = []
        if localCamera.isIdle && cameraCapture == nil && cameraStartWaiter == nil { return }
        stopCameraLocal(.failure(Self.notConnected))
        setLocalCamera(.off)
    }

    func setLocalCamera(_ s: LocalCameraState) {
        if s == localCamera { return }
        localCamera = s
        hub.emit(.localCamera(s))
    }

    func handleCamera(_ e: Libneo_V1_CameraEvent) {
        switch e.event {
        case .started(let st)?:
            guard let cap = cameraCapture else { return } // stopped meanwhile; the core's stop follows
            setLocalCamera(.live(shareId: st.shareID, width: st.width, height: st.height, framerate: st.fps, quality: cameraRequest.quality, device: cap.device))
            settleCameraStart(.success(.none))
        case .stopped(let st)?:
            // Our own stop was handled when it was asked for (a start may follow it already).
            if st.reason == .local { return }
            if localCamera.isIdle && cameraCapture == nil && cameraStartWaiter == nil { return }
            let message = Self.stopMessage(st)
            let code = ResultCode(wire: st.code.rawValue) ?? .internal
            stopCameraLocal(.failure(CommandError(code: code, message: message)))
            setLocalCamera(.idle(error: message))
        case .viewer(let v)?:
            camera.viewer(v.session, ended: v.ended || !v.unsupported.isEmpty)
        case .watchRefused(let r)?:
            hub.emit(.cameraWatchRefused(session: r.session, message: r.message.isEmpty ? "The server refused to send that camera." : r.message))
        case nil:
            break
        }
    }

    /// Why the camera stopped, as the UI says it.
    nonisolated public static func stopMessage(_ st: Libneo_V1_CameraStoppedEvent) -> String {
        switch st.reason {
        case .serverEnded: return "The server turned your camera off."
        case .invalidGops: return "The server rejected your camera's video."
        case .disconnected: return "Disconnected."
        case .permission: return "You do not have permission to share your camera in this channel."
        case .refused:
            switch ResultCode(wire: st.code.rawValue) {
            case .conflict?: return "Too many cameras are on in this channel."
            case .permissionDenied?: return "You do not have permission to share your camera in this channel."
            case .unimplemented?: return "Cameras are turned off on this server."
            default: break
            }
        default: break
        }
        return st.message.isEmpty ? "Your camera turned off." : st.message
    }

    func handleCameraStats(_ s: Libneo_V1_Stats) {
        guard s.hasCameraSend || !s.cameraView.isEmpty else { return }
        var outgoing: CameraSendStats?
        if s.hasCameraSend {
            let cs = s.cameraSend
            outgoing = CameraSendStats(
                shareId: cs.shareID, step: cs.step, steps: cs.steps, fps: Double(cs.fps), targetFps: cs.targetFps, bitrate: cs.bitrate,
                layers: cs.layers.map {
                    CameraLayerStats(
                        width: $0.width, height: $0.height, fps: Double($0.fps), bitrate: $0.bitrate, paused: $0.paused,
                        keyframes: $0.keyframes, framesEncoded: $0.framesEncoded, encodeMs: Double($0.encodeMs))
                })
        }
        var incoming: [SessionID: CameraViewStats] = [:]
        for v in s.cameraView {
            incoming[v.session] = CameraViewStats(
                session: v.session, shareId: v.shareID, layer: v.layer, width: v.width, height: v.height, fps: Double(v.fps),
                bitrate: v.bitrate, frames: v.frames, dropped: v.dropped, resets: v.resets)
        }
        hub.emit(.cameraStats(CameraStats(outgoing: outgoing, incoming: incoming)))
    }
}
