import Foundation
import NeoProto
import Testing

@testable import NeoKit

// Camera video in the model: the selectors, the grid's layout and badge,
// the mapping, FakeEngine's cameras through AppModel, and LiveEngine's
// protocol half over a scripted core and a scripted LiveCamera.

private func state(selfChannel: ChannelID = 1, perms: UInt32? = nil, cameraEnabled: Bool = true) -> AppState {
    var s = AppState()
    s.status = .connected(session: 1)
    s.session = 1
    var cfg = ServerConfig()
    cfg.camera.enabled = cameraEnabled
    s.config = cfg
    s.channels = [0: Channel(id: 0, parent: nil, name: "Root"), 1: Channel(id: 1, parent: 0, name: "Lobby"), 2: Channel(id: 2, parent: 0, name: "Side")]
    let cam = FakeEngine.cameraOf(9)
    s.users = [
        1: User(session: 1, name: "me", channel: selfChannel),
        2: User(session: 2, name: "bob", channel: 1, camera: cam),
        3: User(session: 3, name: "Alice", channel: 1, camera: cam),
        4: User(session: 4, name: "carol", channel: 1),
        5: User(session: 5, name: "dave", channel: 2, camera: cam),
    ]
    if let perms { s.permissions[selfChannel] = perms }
    return s
}

@Suite("Camera selectors")
struct CameraSelectorTests {
    @Test func channelCamerasAreTheOthersInYourChannelByName() {
        let s = state()
        #expect(CameraSelectors.channelCameras(s).map(\.name) == ["Alice", "bob"])
        #expect(CameraSelectors.gridCameras(s, autoShow: false, shown: [2]).map(\.session) == [2])
    }

    @Test func wantedFollowsTilesHidingAndDecode() {
        let s = state()
        var o = CameraWantedInputs(autoShow: true, shown: [], tiles: [3: CameraTile(visible: true, width: 320, height: 180, scale: 2)], viewQuality: .mid, hidden: false, decode: true)
        #expect(CameraSelectors.wanted(s, o) == [
            CameraWant(session: 3, quality: .mid, tileWidth: 640, tileHeight: 360), CameraWant(session: 2, quality: .mid),
        ])
        o.tiles[2] = CameraTile(visible: false, width: 10, height: 10)
        #expect(CameraSelectors.wanted(s, o).map(\.session) == [3])
        o.hidden = true
        #expect(CameraSelectors.wanted(s, o).isEmpty)
        o.hidden = false
        o.decode = false
        #expect(CameraSelectors.wanted(s, o).isEmpty)
    }

    @Test func blockerSaysWhy() {
        let ok = CameraSupport(encode: true, decode: true)
        #expect(CameraSelectors.blocker(AppState(), ok) == "Not connected")
        #expect(CameraSelectors.blocker(state(cameraEnabled: false), ok) == "Cameras are turned off on this server")
        #expect(CameraSelectors.blocker(state(), CameraSupport(encode: false, decode: true, reason: "no")) == "no")
        #expect(CameraSelectors.blocker(state(perms: Perm.defaults & ~Perm.camera), ok)?.contains("permission") == true)
        #expect(CameraSelectors.blocker(state(perms: Perm.defaults), ok) == nil)
    }

    @Test func ownIsLiveOnlyWhenTheServerAgrees() {
        let live = LocalCameraState.live(shareId: 1, width: 1280, height: 720, framerate: 30, quality: .auto, device: "")
        #expect(CameraSelectors.own(.off, nil) == .idle)
        #expect(CameraSelectors.own(live, User(session: 1, name: "me", channel: 1)) == .starting)
        #expect(CameraSelectors.own(live, User(session: 1, name: "me", channel: 1, camera: FakeEngine.cameraOf(1))) == .live(width: 1280, height: 720, framerate: 30))
    }

    @Test func qualitiesMatchTheWire() {
        #expect(CameraQuality.allCases.map(\.wire) == [0, 1, 2, 3, 4])
        #expect(CameraQuality.allCases.map(\.rawValue) == ["auto", "high", "mid", "low", "verylow"])
        #expect(CameraQuality.veryLow.capture == (640, 360, 15))
        #expect(CameraTile(visible: true, width: 0, height: 10).devicePixels == (0, 0))
    }
}

@Suite("Camera grid")
struct CameraGridLayoutTests {
    @Test func oneTileFillsTheWidthAt16by9() {
        let r = CameraGrid.layout(count: 1, width: 1600, height: 1000)
        #expect(r == [CameraTileRect(x: 0, y: 50, width: 1600, height: 900)])
    }

    @Test func fourTilesMakeTwoByTwoInASquareishArea() {
        let r = CameraGrid.layout(count: 4, width: 808, height: 458)
        #expect(r.count == 4)
        #expect(r[0].width == 400 && r[0].height == 225)
        #expect(r[1].x == 408 && r[2].y == 233)
    }

    @Test func aShortLastRowIsCentred() {
        let r = CameraGrid.layout(count: 3, width: 808, height: 458)
        #expect(r[2].x == (808 - 400) / 2)
    }

    @Test func focusPutsOneOnTopAndTheOthersInARow() {
        let r = CameraGrid.layout(count: 3, width: 1000, height: 600, focus: 1)
        let bigH = (600 - 8) * CameraGrid.focusShare
        #expect(abs(r[1].height - bigH) < 0.001)
        #expect(r[0].y > bigH && r[2].y > bigH && r[0].y == r[2].y)
    }

    @Test func containLetterboxes() {
        let r = CameraGrid.contain(CameraTileRect(x: 0, y: 0, width: 160, height: 90), pictureWidth: 720, pictureHeight: 1280)
        #expect(abs(r.width - 50.625) < 0.001 && r.height == 90)
        #expect(abs(r.x - (160 - 50.625) / 2) < 0.001)
    }

    @Test func emptyAreas() {
        #expect(CameraGrid.layout(count: 0, width: 100, height: 100).isEmpty)
        #expect(CameraGrid.layout(count: 2, width: 0, height: 100).isEmpty)
    }
}

@Suite("Camera mapping")
struct CameraMappingTests {
    @Test func userStateCameraAndItsEnd() {
        var u = Neo_V1_UserState()
        u.session = 4
        var c = Neo_V1_CameraInfo()
        c.shareID = 12
        c.codec = "vp09.00.10.08"
        c.width = 640
        c.height = 360
        c.framerate = 30
        c.temporalLayers = 7
        u.camera = c
        let d = Mapping.userDelta(u)
        #expect(d.camera == .some(CameraInfo(shareId: 12, codec: "vp09.00.10.08", width: 640, height: 360, framerate: 30, layers: [ScreenShareLayer(width: 640, height: 360, bitrate: 0)], temporalLayers: 3)))
        c.shareID = 0
        u.camera = c
        #expect(Mapping.userDelta(u).camera == .some(nil))
        var none = Neo_V1_UserState()
        none.session = 4
        #expect(Mapping.userDelta(none).camera == nil)
        // The reducer applies both.
        var user = User(session: 4, name: "x", channel: 0)
        user = Reducer.applyUserDelta(user, d)
        #expect(user.camera?.shareId == 12)
        user = Reducer.applyUserDelta(user, UserDelta(session: 4, camera: .some(nil)))
        #expect(user.camera == nil)
    }

    @Test func serverConfigCamera() {
        var c = Neo_V1_ServerConfig()
        var cam = Neo_V1_CameraConfig()
        cam.enabled = true
        cam.maxCamerasPerChannel = 6
        c.camera = cam
        let cfg = Mapping.serverConfig(c)
        #expect(cfg.camera.enabled && cfg.camera.maxCamerasPerChannel == 6)
        #expect(!Mapping.serverConfig(Neo_V1_ServerConfig()).camera.enabled)
        #expect(Perm.defaults & Perm.camera != 0)
    }

    @Test func cameraEnabledGoesInServerConfigSet() {
        var ch = ServerConfigChanges()
        ch.cameraEnabled = false
        let m = CommandMapping.clientMessage(.serverConfigSet(ch, reset: []))
        #expect(m.serverConfigSet.hasCameraEnabled && !m.serverConfigSet.cameraEnabled)
    }
}

@Suite("AppModel cameras")
@MainActor
struct AppModelCameraTests {
    final class Sink: CameraFrameSink, @unchecked Sendable {
        var frames: [SessionID: Int] = [:]
        var ended: [SessionID] = []
        func cameraFrame(_ session: SessionID, _ frame: VideoFrame) { frames[session, default: 0] += 1 }
        func cameraEnded(_ session: SessionID) { ended.append(session) }
    }

    func connected(_ edit: (inout FakeEngineOptions) -> Void = { _ in }) -> (AppModel, FakeEngine, ManualScheduler) {
        let clock = ManualScheduler()
        var o = FakeEngineOptions()
        o.script = false
        edit(&o)
        let engine = FakeEngine(options: o, scheduler: clock)
        let storage = MemoryStorage()
        let model = AppModel(engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        return (model, engine, clock)
    }

    @Test func wantedSetReachesTheEngineAndFakePicturesFlow() {
        let (model, engine, clock) = connected()
        let sink = Sink()
        engine.setCameraSink(sink)
        #expect(model.gridCameras.map(\.name) == ["Alice"])
        model.reportCameraTile(2, CameraTile(visible: true, width: 320, height: 180, scale: 2))
        model.flushCameraWatch()
        #expect(engine.cameraWants == [CameraWant(session: 2, quality: .auto, tileWidth: 640, tileHeight: 360)])
        clock.advance(500)
        #expect(sink.frames[2, default: 0] >= 4)
        // The same set is not sent twice; a view quality change is.
        let n = engine.cameraWatchHistory.count
        model.flushCameraWatch()
        #expect(engine.cameraWatchHistory.count == n)
        model.settings.update { $0.cameraViewQuality = .low }
        model.flushCameraWatch()
        #expect(engine.cameraWants.first?.quality == .low)
    }

    @Test func autoShowOffShowsOnlyChosenCameras() {
        let (model, engine, _) = connected { $0.extraCameras = 3 }
        model.setCameraAutoShow(false)
        model.flushCameraWatch()
        #expect(engine.cameraWants.isEmpty)
        model.setCameraShown(41, true)
        model.flushCameraWatch()
        #expect(engine.cameraWants.map(\.session) == [41])
        let badge = CameraGrid.badge(model, model.state.users[40]!)
        #expect(badge?.action == .show)
        CameraGrid.act(model, 40, .show)
        #expect(model.cameraShown == [40, 41])
    }

    @Test func ownCameraStartsAndStops() async {
        let (model, engine, clock) = connected()
        let sink = Sink()
        engine.setCameraSink(sink)
        #expect(model.cameraBlocker == nil)
        let t = Task { await model.startCamera() }
        await Task.yield()
        #expect(model.localCamera == .starting)
        clock.advance(100)
        let r = await t.value
        guard case .success = r else { Issue.record("start failed: \(r)"); return }
        #expect(model.localCamera.phase == .live)
        #expect(model.selfUser?.camera != nil)
        let tiles = CameraGrid.tiles(model)
        #expect(tiles.first?.isSelf == true && tiles.first?.live == true)
        clock.advance(300)
        #expect(sink.frames[CameraFrames.selfSession, default: 0] > 0)
        model.stopCamera()
        #expect(model.localCamera == .off && model.selfUser?.camera == nil)
        #expect(sink.ended.contains(CameraFrames.selfSession))
    }

    @Test func aChannelMoveEndsYourCameraAndTheFocus() async {
        let (model, engine, clock) = connected()
        let t = Task { await model.startCamera() }
        await Task.yield()
        clock.advance(100)
        _ = await t.value
        model.focusCamera(2)
        _ = engine.sendNow(.userState(UserStateChange(channel: 2)))
        #expect(model.localCamera == .idle(error: "The server turned your camera off."))
        #expect(model.cameraFocus == nil)
        #expect(model.gridCameras.map(\.name) == ["Carol"])
    }

    @Test func camerasOffOnTheServerBlocks() {
        let (model, engine, _) = connected()
        var ch = ServerConfigChanges()
        ch.cameraEnabled = false
        _ = engine.sendNow(.serverConfigSet(ch, reset: []))
        #expect(model.cameraBlocker == "Cameras are turned off on this server")
        #expect(model.gridCameras.isEmpty)
    }
}

/// A core that scripts the camera calls.
final class CameraCore: NeoCore, @unchecked Sendable {
    let events: AsyncStream<LibNeoEvent>
    private let lock = NSLock()
    private(set) var starts: [Libneo_V1_CameraStartOptions] = []
    private(set) var replaces: [Libneo_V1_CameraStartOptions] = []
    private(set) var stops = 0
    private(set) var watches: [Libneo_V1_CameraWatchSet] = []
    private(set) var qualities: [CameraQuality] = []
    init() { events = AsyncStream { _ in } }
    func connect(_ options: Libneo_V1_ConnectOptions) throws {}
    func disconnect() {}
    func retryNow() throws {}
    func send(_ message: Neo_V1_ClientMessage) throws -> Int64 { 1 }
    func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32 { 0 }
    func setVoiceReceiver(_ receiver: (any CoreVoiceReceiver)?) {}
    func blobGet(hash: Data) throws -> Int64 { 1 }
    func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64 { 2 }
    func blobCancel(_ id: Int64) throws {}
    func close() {}
    var cameraEnabled: Bool { true }
    func cameraStart(_ options: Libneo_V1_CameraStartOptions) throws { lock.withLock { starts.append(options) } }
    func cameraReplace(_ options: Libneo_V1_CameraStartOptions) throws { lock.withLock { replaces.append(options) } }
    func cameraSetQuality(_ quality: CameraQuality) throws { lock.withLock { qualities.append(quality) } }
    func cameraStop() { lock.withLock { stops += 1 } }
    func cameraWatch(_ set: Libneo_V1_CameraWatchSet) throws { lock.withLock { watches.append(set) } }
}

@MainActor
final class ScriptedCamera: LiveCamera {
    var support = CameraSupport(encode: true, decode: true)
    var temporalLayers = 3
    var opened: [(String, CameraQuality)] = []
    var closes = 0
    var viewers: [(SessionID, Bool)] = []
    var resets = 0
    var failWith: String?
    var onLost: (@MainActor (String) -> Void)?
    func devices() -> [CameraDeviceInfo] { [CameraDeviceInfo(id: "c1", name: "Cam")] }
    func open(device: String, quality: CameraQuality) async throws -> CameraCapture {
        opened.append((device, quality))
        if let failWith { throw CameraError(failWith) }
        return CameraCapture(width: 1280, height: 720, fps: 30, device: device.isEmpty ? "c1" : device)
    }
    func close() { closes += 1 }
    func viewer(_ session: SessionID, ended: Bool) { viewers.append((session, ended)) }
    func resetViewers() { resets += 1 }
    func setSink(_ sink: (any CameraFrameSink)?) {}
}

@Suite("LiveEngine cameras")
@MainActor
struct LiveEngineCameraTests {
    let core = CameraCore()
    let camera = ScriptedCamera()
    let engine: LiveEngine
    let rec: Recorder

    init() {
        var o = LiveEngine.Options()
        o.requestTimeoutMs = 300
        engine = LiveEngine(core: core, audio: SilentAudio(), identity: nil, camera: camera, options: o)
        rec = Recorder(engine)
    }

    func status(_ phase: Libneo_V1_Phase, session: UInt32 = 7) {
        var s = Libneo_V1_Status()
        s.phase = phase
        s.attempt = 1
        s.session = session
        engine.handle(.status(s))
    }

    func message(_ edit: (inout Neo_V1_ServerMessage) -> Void) {
        var m = Neo_V1_ServerMessage()
        edit(&m)
        engine.handle(.serverMessage(try! m.serializedData()))
    }

    func connect(cameras: Bool = true) {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        status(.connecting)
        status(.handshaking)
        message { $0.serverHello = Neo_V1_ServerHello() }
        status(.syncing)
        message {
            var c = Neo_V1_ServerConfig()
            var cam = Neo_V1_CameraConfig()
            cam.enabled = cameras
            c.camera = cam
            $0.serverConfig = c
        }
        message { var c = Neo_V1_ChannelState(); c.channelID = 0; c.name = "Root"; $0.channelState = c }
        message { var u = Neo_V1_UserState(); u.session = 7; u.name = "Mac"; $0.userState = u }
        message { var s = Neo_V1_ServerSync(); s.session = 7; $0.serverSync = s }
        status(.connected)
    }

    func camera(_ edit: (inout Libneo_V1_CameraEvent) -> Void) {
        var e = Libneo_V1_CameraEvent()
        edit(&e)
        engine.handle(.camera(e))
    }

    @Test func startResolvesOnStartedAndStopReleases() async {
        connect()
        let t = Task { await engine.startCamera(CameraStartRequest(device: "", quality: .mid)) }
        while core.starts.isEmpty { await Task.yield() }
        #expect(engine.localCamera == .starting)
        let o = core.starts[0]
        #expect(o.captureWidth == 1280 && o.captureHeight == 720 && o.captureFps == 30 && o.quality == .mid && o.temporalLayers == 3)
        camera { var s = Libneo_V1_CameraStartedEvent(); s.shareID = 5; s.width = 960; s.height = 540; s.fps = 30; $0.started = s }
        guard case .success = await t.value else { Issue.record("not started"); return }
        #expect(engine.localCamera == .live(shareId: 5, width: 960, height: 540, framerate: 30, quality: .mid, device: "c1"))
        engine.stopCamera()
        #expect(core.stops == 1 && camera.closes == 1 && engine.localCamera == .off)
        // Our own LOCAL stopped event changes nothing.
        camera { var s = Libneo_V1_CameraStoppedEvent(); s.reason = .local; $0.stopped = s }
        #expect(engine.localCamera == .off && camera.closes == 1)
    }

    @Test func refusedSaysWhy() async {
        connect()
        let t = Task { await engine.startCamera(CameraStartRequest()) }
        while core.starts.isEmpty { await Task.yield() }
        camera { var s = Libneo_V1_CameraStoppedEvent(); s.reason = .refused; s.code = .conflict; $0.stopped = s }
        guard case .failure(let e) = await t.value else { Issue.record("started"); return }
        #expect(e.code == .conflict && e.message == "Too many cameras are on in this channel.")
        #expect(engine.localCamera == .idle(error: "Too many cameras are on in this channel."))
        #expect(camera.closes == 1)
    }

    @Test func aDeviceThatFailsToOpen() async {
        connect()
        camera.failWith = "No camera is connected."
        guard case .failure(let e) = await engine.startCamera(CameraStartRequest()) else { Issue.record("started"); return }
        #expect(e.message == "No camera is connected.")
        #expect(engine.localCamera == .idle(error: "No camera is connected.") && core.starts.isEmpty)
    }

    @Test func camerasOffOrNotConnected() async {
        guard case .failure(let a) = await engine.startCamera(CameraStartRequest()) else { Issue.record("x"); return }
        #expect(a.code == .disconnected)
        connect(cameras: false)
        guard case .failure(let b) = await engine.startCamera(CameraStartRequest()) else { Issue.record("x"); return }
        #expect(b.code == .unimplemented)
    }

    @Test func reconnectKeepsTheCameraAndResendsTheWantedSet() async {
        connect()
        engine.setCameraWatch([CameraWant(session: 3, quality: .auto, tileWidth: 320, tileHeight: 180)])
        #expect(core.watches.last?.wants.first?.tileWidth == 320)
        let t = Task { await engine.startCamera(CameraStartRequest()) }
        while core.starts.isEmpty { await Task.yield() }
        camera { var s = Libneo_V1_CameraStartedEvent(); s.shareID = 5; s.width = 1280; s.height = 720; s.fps = 30; $0.started = s }
        _ = await t.value
        status(.reconnecting)
        #expect(engine.localCamera == .starting && camera.closes == 0)
        let before = core.watches.count
        status(.handshaking)
        status(.connected)
        #expect(core.watches.count == before + 1)
        camera { var s = Libneo_V1_CameraStartedEvent(); s.shareID = 6; s.width = 1280; s.height = 720; s.fps = 30; $0.started = s }
        #expect(engine.localCamera.phase == .live)
        engine.disconnect()
        #expect(engine.localCamera == .off && camera.closes == 1 && camera.resets >= 1 && engine.cameraWants.isEmpty)
    }

    @Test func viewersAndRefusalsAndStats() {
        connect()
        camera { var v = Libneo_V1_CameraViewerEvent(); v.session = 3; $0.viewer = v }
        camera { var v = Libneo_V1_CameraViewerEvent(); v.session = 3; v.ended = true; $0.viewer = v }
        camera { var v = Libneo_V1_CameraViewerEvent(); v.session = 4; v.unsupported = "codec"; $0.viewer = v }
        #expect(camera.viewers.map { "\($0.0):\($0.1)" } == ["3:false", "3:true", "4:true"])
        camera { var r = Libneo_V1_CameraWatchRefused(); r.session = 4; $0.watchRefused = r }
        #expect(rec.events.contains(.cameraWatchRefused(session: 4, message: "The server refused to send that camera.")))
        var s = Libneo_V1_Stats()
        var send = Libneo_V1_CameraSendStats()
        send.step = 1
        send.steps = 6
        send.fps = 29
        var l = Libneo_V1_CameraLayerSendStats()
        l.width = 1280
        l.height = 720
        send.layers = [l]
        s.cameraSend = send
        var v = Libneo_V1_CameraViewStats()
        v.session = 3
        v.width = 640
        s.cameraView = [v]
        engine.handle(.stats(s))
        let st = rec.events.compactMap { if case .cameraStats(let x) = $0 { x } else { nil } }.last
        #expect(st?.outgoing?.steps == 6 && st?.outgoing?.layers.first?.width == 1280 && st?.incoming[3]?.width == 640)
    }

    @Test func aLostDeviceTurnsTheCameraOff() async {
        connect()
        let t = Task { await engine.startCamera(CameraStartRequest()) }
        while core.starts.isEmpty { await Task.yield() }
        camera { var s = Libneo_V1_CameraStartedEvent(); s.shareID = 5; $0.started = s }
        _ = await t.value
        camera.onLost?("The camera was disconnected.")
        #expect(engine.localCamera == .idle(error: "The camera was disconnected.") && core.stops == 1)
    }
}
