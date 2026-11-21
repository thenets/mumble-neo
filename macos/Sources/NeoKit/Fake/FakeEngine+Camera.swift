// FakeEngine's cameras (the .NET clients' FakeEngine.Camera.cs): Alice
// (Lobby) and Carol (Gaming) have one on, the "cameras" scenario adds more in
// the Lobby (FakeEngineOptions.extraCameras), your own camera starts and
// stops like the server's (CameraStarted after a moment, a UserState with
// the camera, ended by a channel move or camera_enabled off), and the camera
// sink gets synthetic pictures (SyntheticFrames, cameraFps a second) of every
// wanted camera plus your own preview, so the grid can be drawn without a
// server.

import Foundation

extension FakeEngine {
    /// The size of the synthetic pictures.
    nonisolated public static let fakeFrameWidth = 320, fakeFrameHeight = 180

    nonisolated static let cameraNames = ["Grace", "Heidi", "Ivan", "Judy", "Mallory", "Niaj", "Olivia", "Peggy", "Rupert", "Sybil", "Trent", "Victor"]

    /// A camera as the server announces it (two simulcast layers).
    nonisolated public static func cameraOf(_ shareId: UInt32, width: UInt32 = 1280, height: UInt32 = 720) -> CameraInfo {
        CameraInfo(
            shareId: shareId, codec: "vp09.00.10.08", width: width, height: height, framerate: 30,
            layers: [ScreenShareLayer(width: width, height: height, bitrate: 1_200_000), ScreenShareLayer(width: width / 2, height: height / 2, bitrate: 300_000)],
            temporalLayers: 3)
    }

    /// The extra camera users of the camera grid scenario (sessions 40...).
    nonisolated public static func cameraUsers(_ count: Int) -> [User] {
        (0..<min(max(count, 0), cameraNames.count)).map { i in
            let portrait = i % 3 == 2
            return user(SessionID(40 + i), cameraNames[i], 1) {
                $0.camera = cameraOf(UInt32(240 + i), width: portrait ? 720 : 1280, height: portrait ? 1280 : 720)
            }
        }
    }

    public var cameraSupport: CameraSupport { CameraSupport(encode: true, decode: true) }

    public func cameraDevices() -> [CameraDeviceInfo] {
        [CameraDeviceInfo(id: "fake-facetime", name: "FaceTime HD Camera"), CameraDeviceInfo(id: "fake-usb", name: "USB Camera")]
    }

    public func startCamera(_ request: CameraStartRequest) async -> CommandResult {
        let me = Self.selfSession
        guard case .connected = status, let u = userMap[me] else { return .failure(CommandError(code: .disconnected, message: "Not connected.")) }
        if !serverConfig.camera.enabled { return .failure(CommandError(code: .unimplemented, message: "Cameras are turned off on this server.")) }
        if permsFor(u.channel) & Perm.camera == 0 {
            return .failure(CommandError(
                code: .permissionDenied, message: "You do not have permission to share your camera in this channel.", permission: Perm.camera,
                channel: u.channel))
        }
        let others = userMap.values.filter { $0.channel == u.channel && $0.camera != nil && $0.session != me }.count
        if others >= Int(serverConfig.camera.maxCamerasPerChannel) {
            setLocalCamera(.idle(error: "Too many cameras are on in this channel."))
            return .failure(CommandError(code: .conflict, message: "Too many cameras are on in this channel."))
        }
        guard localCamera.isIdle else { return .success(.none) }
        cameraRequest = request
        setLocalCamera(.starting)
        return await withCheckedContinuation { c in
            cameraStartWaiter = c
            later(80) { [weak self] in self?.goLive(request.quality) }
        }
    }

    func goLive(_ quality: CameraQuality) {
        guard case .starting = localCamera, case .connected = status else { return }
        let cap = quality.capture
        let share = nextCameraShare
        nextCameraShare += 1
        var info = Self.cameraOf(share, width: UInt32(cap.width), height: UInt32(cap.height))
        info.framerate = UInt32(cap.fps)
        userDelta(UserDelta(session: Self.selfSession, camera: .some(info)), actor: Self.selfSession)
        setLocalCamera(.live(shareId: share, width: UInt32(cap.width), height: UInt32(cap.height), framerate: UInt32(cap.fps), quality: quality, device: cameraRequest.device))
        settleCameraStart(.success(.none))
        pumpCameras()
    }

    public func stopCamera() {
        if localCamera.isIdle { return }
        endOwnCamera(nil)
    }

    func endOwnCamera(_ error: String?) {
        settleCameraStart(.failure(CommandError(code: .disconnected, message: error ?? "The camera was turned off.")))
        if userMap[Self.selfSession]?.camera != nil {
            userDelta(UserDelta(session: Self.selfSession, camera: .some(nil)), actor: Self.selfSession)
        }
        setLocalCamera(.idle(error: error))
        if framed.remove(CameraFrames.selfSession) != nil { cameraSink?.cameraEnded(CameraFrames.selfSession) }
    }

    /// The server ended your camera (a channel move, cameras turned off).
    func cameraEndedByServer(_ message: String) {
        settleCameraStart(.failure(CommandError(code: .disconnected, message: message)))
        setLocalCamera(.idle(error: message))
        if framed.remove(CameraFrames.selfSession) != nil { cameraSink?.cameraEnded(CameraFrames.selfSession) }
    }

    func settleCameraStart(_ r: CommandResult) {
        let c = cameraStartWaiter
        cameraStartWaiter = nil
        c?.resume(returning: r)
    }

    public func setCameraQuality(_ quality: CameraQuality) async -> CommandResult {
        cameraRequest.quality = quality
        if case let .live(share, _, _, _, _, device) = localCamera {
            let cap = quality.capture
            setLocalCamera(.live(shareId: share, width: UInt32(cap.width), height: UInt32(cap.height), framerate: UInt32(cap.fps), quality: quality, device: device))
        }
        return .success(.none)
    }

    public func setCameraDevice(_ device: String) async -> CommandResult {
        cameraRequest.device = device
        if case let .live(share, w, h, fps, q, _) = localCamera {
            setLocalCamera(.live(shareId: share, width: w, height: h, framerate: fps, quality: q, device: device))
        }
        return .success(.none)
    }

    public func setCameraWatch(_ wants: [CameraWant]) {
        cameraWants = Array(wants.prefix(CameraSelectors.maxWatched))
        cameraWatchHistory.append(cameraWants)
        pumpCameras()
    }

    public func setCameraSink(_ sink: (any CameraFrameSink)?) {
        cameraSink = sink
        framed.removeAll()
        pumpCameras()
    }

    /// Simulate a remote user turning a camera on (nil: off).
    public func setUserCamera(_ session: SessionID, _ camera: CameraInfo?) {
        guard userMap[session] != nil else { return }
        userDelta(UserDelta(session: session, camera: .some(camera)), actor: session)
    }

    func setLocalCamera(_ s: LocalCameraState) {
        if s == localCamera { return }
        localCamera = s
        hub.emit(.localCamera(s))
    }

    func cameraSynced() {
        // The camera outlives a reconnect: it comes back live (a new share id).
        if case .starting = localCamera, cameraStartWaiter == nil { goLive(cameraRequest.quality) }
        pumpCameras()
    }

    func cameraReconnecting() {
        if case .live = localCamera { setLocalCamera(.starting) }
        cameraWants = []
        endFramed()
    }

    func cameraDisconnected() {
        if !localCamera.isIdle {
            settleCameraStart(.failure(CommandError(code: .disconnected, message: "Not connected.")))
            setLocalCamera(.off)
        }
        cameraWants = []
        endFramed()
    }

    func endAllCameras() {
        for u in userMap.values where u.camera != nil && u.session != Self.selfSession {
            userDelta(UserDelta(session: u.session, camera: .some(nil)), actor: 0)
        }
        if !localCamera.isIdle { endOwnCamera("Cameras are turned off on this server.") }
        pumpCameras()
    }

    func endFramed() {
        if let t = cameraTimer { scheduler.cancel(t) }
        cameraTimer = nil
        for s in framed { cameraSink?.cameraEnded(s) }
        framed.removeAll()
    }

    /// The sessions whose pictures go to the sink now.
    func framedNow() -> [SessionID] {
        guard case .connected = status, cameraSink != nil else { return [] }
        var out: [SessionID] = []
        if case .live = localCamera { out.append(CameraFrames.selfSession) }
        let me = userMap[Self.selfSession]
        for w in cameraWants {
            if let u = userMap[w.session], u.camera != nil, u.channel == me?.channel, u.session != Self.selfSession { out.append(w.session) }
        }
        return out
    }

    /// Send a picture of every camera shown now, and keep doing so while there is one.
    func pumpCameras() {
        let now = framedNow()
        for gone in framed where !now.contains(gone) {
            framed.remove(gone)
            cameraSink?.cameraEnded(gone)
        }
        if now.isEmpty || options.cameraFps <= 0 {
            if let t = cameraTimer { scheduler.cancel(t) }
            cameraTimer = nil
            return
        }
        if cameraTimer != nil { return }
        cameraTimer = scheduler.after(1000 / options.cameraFps) { [weak self] in
            guard let self else { return }
            self.cameraTimer = nil
            self.drawCameras()
            self.pumpCameras()
        }
    }

    func drawCameras() {
        let tick = cameraTick
        cameraTick += 1
        for s in framedNow() {
            let frame = SyntheticFrames.make(width: Self.fakeFrameWidth, height: Self.fakeFrameHeight, seed: Int(s), tick: tick)
            frame.mirrored = s == CameraFrames.selfSession
            framed.insert(s)
            cameraSink?.cameraFrame(s, frame)
        }
    }
}
