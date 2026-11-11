import Foundation
import NeoProto
import Synchronization
import Testing

@testable import NeoKit

/// A scripted protocol core: records what LiveEngine asks of it; the test
/// plays libneo's side by calling engine.handle with events.
final class FakeCore: NeoCore, @unchecked Sendable {
    let events: AsyncStream<LibNeoEvent>
    private let lock = NSLock()
    private var nextReq: Int64 = 0
    private(set) var connects: [Libneo_V1_ConnectOptions] = []
    private(set) var sent: [(req: Int64, msg: Neo_V1_ClientMessage)] = []
    private(set) var disconnects = 0
    private(set) var closed = false
    var sendError: LibNeoError?
    var voiceReceiver: (any CoreVoiceReceiver)?

    init() { events = AsyncStream { _ in } }

    func connect(_ options: Libneo_V1_ConnectOptions) throws { lock.withLock { connects.append(options) } }
    func disconnect() { lock.withLock { disconnects += 1 } }
    func retryNow() throws {}
    func send(_ message: Neo_V1_ClientMessage) throws -> Int64 {
        try lock.withLock {
            if let e = sendError { throw e }
            nextReq += 1
            sent.append((nextReq, message))
            return nextReq
        }
    }
    func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32 { 0 }
    func setVoiceReceiver(_ receiver: (any CoreVoiceReceiver)?) { voiceReceiver = receiver }
    func blobGet(hash: Data) throws -> Int64 { 1 }
    func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64 { 2 }
    func blobCancel(_ id: Int64) throws {}
    func close() { closed = true }
}

@MainActor
final class Recorder {
    var events: [EngineEvent] = []
    var sub: EngineSubscription?
    init(_ engine: Engine) { sub = engine.subscribe { [unowned self] in self.events.append($0) } }
    var statuses: [ConnectionStatus] { events.compactMap { if case .status(let s) = $0 { s } else { nil } } }
}

@Suite("LiveEngine")
@MainActor
struct LiveEngineTests {
    let core = FakeCore()
    let audio = SilentAudio()
    let engine: LiveEngine
    let rec: Recorder

    init() {
        var o = LiveEngine.Options()
        o.now = { 1_000_000 }
        o.requestTimeoutMs = 200
        engine = LiveEngine(core: core, audio: audio, identity: try? IdentityStore.loadOrCreate(MemoryKeyStorage()), options: o)
        rec = Recorder(engine)
    }

    // MARK: helpers

    func status(_ phase: Libneo_V1_Phase, _ edit: (inout Libneo_V1_Status) -> Void = { _ in }) {
        var s = Libneo_V1_Status()
        s.phase = phase
        s.attempt = 1
        edit(&s)
        engine.handle(.status(s))
    }

    func message(req: UInt32 = 0, _ edit: (inout Neo_V1_ServerMessage) -> Void) {
        var m = Neo_V1_ServerMessage()
        m.req = req
        edit(&m)
        engine.handle(.serverMessage(try! m.serializedData()))
    }

    func user(_ session: UInt32, _ name: String, channel: UInt32 = 0, _ edit: (inout Neo_V1_UserState) -> Void = { _ in }) -> Neo_V1_UserState {
        var u = Neo_V1_UserState()
        u.session = session
        u.name = name
        u.channelID = channel
        u.fingerprint = String(repeating: "\(session % 10)", count: 64)
        edit(&u)
        return u
    }

    func channel(_ id: UInt32, _ name: String, parent: UInt32 = 0) -> Neo_V1_ChannelState {
        var c = Neo_V1_ChannelState()
        c.channelID = id
        c.name = name
        if id != 0 { c.parent = parent }
        return c
    }

    /// A whole connection: CONNECTING ... snapshot ... CONNECTED as `session`.
    func connectAndSync(session: UInt32 = 7, users: [Neo_V1_UserState]? = nil, channels: [Neo_V1_ChannelState]? = nil) {
        status(.connecting)
        status(.handshaking) { $0.transport = .quic }
        message { $0.serverHello = Neo_V1_ServerHello() }
        status(.syncing)
        message { var c = Neo_V1_ServerConfig(); c.maxBandwidth = 72000; $0.serverConfig = c }
        for c in channels ?? [channel(0, "Root"), channel(1, "Lobby"), channel(2, "Side")] { message { $0.channelState = c } }
        for u in users ?? [user(session, "Mac"), user(3, "Web", channel: 0)] { message { $0.userState = u } }
        message { var s = Neo_V1_ServerSync(); s.session = session; s.welcomeText = "hi"; $0.serverSync = s }
        status(.connected) { $0.session = session; $0.transport = .quic }
    }

    // MARK: tests

    @Test func statusPhasesMapToConnectionStatus() {
        engine.connect(ConnectOptions(address: "voice.example", name: "Mac", transport: .relay, pinnedCert: String(repeating: "ab", count: 32)))
        let o = core.connects.last!
        #expect(o.address == "voice.example" && o.username == "Mac" && o.transport == .relay)
        #expect(o.e2Ee && o.autoReconnect)
        #expect(o.pinnedCertSha256 == [Data(repeating: 0xab, count: 32)])
        connectAndSync()
        #expect(rec.statuses == [
            .fetchingInfo(attempt: 1), .connecting(attempt: 1), .authenticating(attempt: 1), .syncing(attempt: 1), .connected(session: 7),
        ])
        #expect(engine.status == .connected(session: 7))
        #expect(audio.started)
        // The sync event came out of the assembled snapshot, before CONNECTED.
        let syncs = rec.events.compactMap { if case .server(.sync(let s)) = $0 { s } else { nil } }
        #expect(syncs.count == 1 && syncs[0].users.count == 2 && syncs[0].channels.count == 3)
    }

    @Test func reconnectingCarriesTheBackoffAndTheError() {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        status(.reconnecting) {
            $0.attempt = 2
            $0.retryInMs = 1500
            $0.closeCode = 205
            $0.error = "server shutting down"
        }
        guard case .reconnecting(let attempt, let at, let err) = engine.status else {
            Issue.record("not reconnecting: \(engine.status)")
            return
        }
        #expect(attempt == 2 && at == 1_001_500)
        #expect(err.code == .closed && err.retriable)
    }

    @Test func fatalFailuresGoBackToTheJoinScreenWithTheField() {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        status(.failed) {
            $0.closeCode = 104
            $0.errorCode = "name-taken"
            $0.fatal = true
        }
        #expect(engine.status == .idle(error: ClientError(code: .nameTaken, message: "That name is already in use.", retriable: false, field: .name)))
        #expect(!audio.started)

        let e = LiveEngine.clientError({
            var s = Libneo_V1_Status()
            s.errorCode = "wrong-password"
            s.error = "bad password"
            s.fatal = true
            return s
        }())
        #expect(e.code == .wrongPassword && e.field == .password && !e.retriable)
        let banned = LiveEngine.clientError({
            var s = Libneo_V1_Status()
            s.closeCode = 106
            s.banExpiresUnix = 2000
            s.fatal = true
            return s
        }())
        #expect(banned.code == .banned && banned.banExpires == 2_000_000)
    }

    @Test func anUntrustedCertificateAsksThenAPinMismatchSaysChanged() {
        engine.connect(ConnectOptions(address: "voice.example", name: "Mac"))
        status(.failed) {
            $0.errorCode = "untrusted-cert"
            $0.fatal = true
            $0.untrustedCert.sha256 = Data(repeating: 0x5e, count: 32)
        }
        let asks = rec.events.compactMap { if case .untrustedCert(let u) = $0 { u } else { nil } }
        #expect(asks == [UntrustedCert(address: "voice.example", fingerprint: TrustPolicy.display(Data(repeating: 0x5e, count: 32)))])
        guard case .idle(let err?) = engine.status else {
            Issue.record("not idle with an error")
            return
        }
        #expect(err.code == .certUntrusted && err.joinField == .address)

        rec.events = []
        let pinned = String(repeating: "11", count: 32)
        engine.connect(ConnectOptions(address: "voice.example", name: "Mac", pinnedCert: pinned))
        status(.failed) {
            $0.errorCode = "untrusted-cert"
            $0.fatal = true
            $0.untrustedCert.sha256 = Data(repeating: 0x22, count: 32)
            $0.untrustedCert.pinMismatch = true
        }
        let changed = rec.events.compactMap { if case .untrustedCert(let u) = $0 { u } else { nil } }
        #expect(changed.first?.changedFrom == TrustPolicy.display(pinned))
    }

    @Test func repliesAreMatchedByReqAndNotEmitted() async throws {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        let before = rec.events.count
        async let r = engine.send(.permissionQuery(channel: 1))
        await Task.yield()
        // Wait until the request went out.
        for _ in 0..<50 where core.sent.isEmpty { await Task.yield() }
        let req = try #require(core.sent.last?.req)
        #expect(core.sent.last?.msg.permissionQuery.channelID == 1)
        // A delta with req 0 in between is an event, not the reply.
        message { $0.userState = user(3, "Web", channel: 1) }
        message(req: UInt32(req)) {
            var p = Neo_V1_PermissionInfo()
            p.channelID = 1
            p.permissions = 0x2
            $0.permission = p
        }
        #expect(await r == .success(.permission(channel: 1, permissions: 0x2)))
        let after = rec.events[before...].compactMap { if case .server(let e) = $0 { e } else { nil } }
        #expect(after.count == 1) // only the userState delta
    }

    @Test func aRefusedRequestFailsWithTheServersCode() async throws {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        async let r = engine.send(.userState(UserStateChange(channel: 2)))
        for _ in 0..<50 where core.sent.isEmpty { await Task.yield() }
        let req = try #require(core.sent.last?.req)
        message(req: UInt32(req)) {
            var res = Neo_V1_Result()
            res.code = .permissionDenied
            res.permission = 0x4
            res.channelID = 2
            $0.result = res
        }
        guard case .failure(let e) = await r else {
            Issue.record("expected a failure")
            return
        }
        #expect(e.code == .permissionDenied && e.permission == 0x4 && e.channel == 2)
    }

    @Test func requestsFailWhenNotConnectedOrOnTimeoutOrOnLoss() async throws {
        #expect(await engine.send(.banListGet) == .failure(CommandError(code: .disconnected, message: "Not connected.")))
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        guard case .failure(let t) = await engine.send(.banListGet) else {
            Issue.record("no timeout")
            return
        }
        #expect(t.code == .timeout)
        async let lost = engine.send(.userListGet)
        for _ in 0..<50 where core.sent.count < 2 { await Task.yield() }
        status(.reconnecting) { $0.retryInMs = 500 }
        guard case .failure(let l) = await lost else {
            Issue.record("no failure on loss")
            return
        }
        #expect(l.code == .disconnected)
    }

    @Test func setTransmitSendsTheUserStateAndMutesTheAudio() async {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        engine.setTransmit(TransmitState(selfMute: true))
        #expect(audio.muted && !audio.deafened)
        for _ in 0..<50 where core.sent.isEmpty { await Task.yield() }
        let us = core.sent.last?.msg.userState
        #expect(us?.selfMute == true && us?.hasSelfDeaf == false)
        engine.setTransmit(TransmitState(target: 3))
        #expect(audio.target == 3)
        engine.setTransmit(TransmitState(selfMute: true, selfDeaf: true))
        #expect(audio.deafened)
    }

    @Test func theAudioSideFollowsTheRoster() {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync(users: [user(7, "Mac"), user(3, "Web") { $0.prioritySpeaker = true }])
        #expect(audio.selfSession == 7)
        #expect(audio.bound.keys.sorted() == [3])
        #expect(audio.priority == [3])
        #expect(audio.bitrate == Bitrate.forServer(maxBandwidth: 72000))
        message { $0.userState = user(9, "Other") }
        #expect(audio.bound[9] == .some(String(repeating: "9", count: 64)))
        message { var r = Neo_V1_UserRemoved(); r.session = 3; $0.userRemoved = r }
        #expect(audio.bound[3] == nil && audio.priority.isEmpty)
        // Server mute on yourself silences the transmitter.
        message { var u = Neo_V1_UserState(); u.session = 7; u.mute = true; $0.userState = u }
        #expect(audio.muted)
    }

    @Test func afterAReconnectYourStateIsRestored() async {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        // What you did in the first session, as the server echoed it.
        message { var u = Neo_V1_UserState(); u.session = 7; u.selfMute = true; $0.userState = u }
        message { var u = Neo_V1_UserState(); u.session = 7; u.channelID = 2; $0.userState = u }
        message { var u = Neo_V1_UserState(); u.session = 7; u.listeningAdd = [1]; $0.userState = u }
        message { var u = Neo_V1_UserState(); u.session = 7; u.comment = "brb"; $0.userState = u }
        #expect(engine.wants.selfMute && engine.wants.lastChannel == 2 && engine.wants.listening.keys.sorted() == [1])
        status(.reconnecting) { $0.retryInMs = 500 }
        let sentBefore = core.sent.count
        // A new session: new id, the server forgot all of it.
        connectAndSync(session: 11, users: [user(11, "Mac"), user(3, "Web")])
        for _ in 0..<100 where core.sent.count < sentBefore + 4 { await Task.yield() }
        let restored = core.sent[sentBefore...].map(\.msg.userState)
        #expect(restored.contains { $0.hasSelfMute && $0.selfMute && $0.hasSelfDeaf && !$0.selfDeaf })
        #expect(restored.contains { $0.listeningAdd == [1] })
        #expect(restored.contains { $0.hasChannelID && $0.channelID == 2 })
        #expect(restored.contains { $0.hasComment && $0.comment == "brb" })
        #expect(audio.selfSession == 11)
    }

    @Test func restorePlanSkipsWhatTheSnapshotAlreadyHasAndRenamedChannels() {
        var w = RestoreWants()
        w.selfMute = true
        w.listening = [1: ChannelKey(name: "Lobby", parent: 0), 2: ChannelKey(name: "Gone", parent: 0)]
        w.lastChannel = 1
        let snap = SyncSnapshot(
            session: 5, welcomeText: "", rootPermissions: 0, config: ServerConfig(),
            channels: [Channel(id: 0, parent: nil, name: "Root"), Channel(id: 1, parent: 0, name: "Lobby"), Channel(id: 2, parent: 0, name: "Renamed")],
            users: [User(session: 5, name: "Mac", channel: 1, selfMute: true)], version: 1)
        let steps = Restore.plan(w, snapshot: snap)
        #expect(steps.map(\.kind) == [.listening])
        #expect(steps.first?.command == .userState(UserStateChange(listeningAdd: [1])))
    }

    @Test func statsCarryTheCoresCounters() {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        var s = Libneo_V1_Stats()
        s.transport = .relay
        s.rttMs = 12
        s.controlRttMs = 15
        s.voiceSent = 100
        s.voiceReceived = 90
        engine.handle(.stats(s))
        let stats = rec.events.compactMap { if case .stats(let x) = $0 { x } else { nil } }.last
        #expect(stats?.transport == .relay && stats?.voiceRttMs == 12 && stats?.rttMs == 15)
        #expect(stats?.datagramsSent == 100 && stats?.datagramsRecv == 90 && stats?.e2eePeersVerified == 1)
    }

    @Test func disconnectGoesIdleAndALateCoreIdleIsIgnored() {
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        connectAndSync()
        engine.disconnect()
        #expect(engine.status == .idle && core.disconnects == 1 && !audio.started)
        engine.connect(ConnectOptions(address: "v", name: "Mac"))
        status(.idle)
        #expect(engine.status == .fetchingInfo(attempt: 1))
        engine.dispose()
        #expect(core.closed)
    }
}

@Suite("VoiceTargets")
@MainActor
struct VoiceTargetsTests {
    @Test func bindingsResolveByFingerprintAndOnlyChangesAreSent() {
        var s = AppState()
        s.status = .connected(session: 1)
        s.session = 1
        s.channels = [0: Channel(id: 0, parent: nil, name: "Root"), 4: Channel(id: 4, parent: 0, name: "Side")]
        s.users = [1: User(session: 1, name: "Me", channel: 4, fingerprint: "me"), 2: User(session: 2, name: "Web", channel: 0, fingerprint: "fw")]
        let bindings = [
            VoiceTargetBinding(id: 1, label: "Web", targets: [StoredVoiceTarget(fingerprints: ["fw", "absent"])]),
            VoiceTargetBinding(id: 2, label: "Here", targets: [StoredVoiceTarget(currentChannel: true, links: true)]),
        ]
        let sync = VoiceTargetSync()
        let first = sync.changes(bindings, s)
        #expect(first == [
            .voiceTarget(id: 1, targets: [VoiceTargetEntry(sessions: [2])]),
            .voiceTarget(id: 2, targets: [VoiceTargetEntry(channel: 4, links: true)]),
        ])
        #expect(sync.changes(bindings, s).isEmpty)
        // Web reconnects with a new session: target 1 is re-sent.
        s.users[2] = nil
        s.users[9] = User(session: 9, name: "Web", channel: 0, fingerprint: "fw")
        #expect(sync.changes(bindings, s) == [.voiceTarget(id: 1, targets: [VoiceTargetEntry(sessions: [9])])])
        // A binding removed: its target is cleared.
        #expect(sync.changes([bindings[0]], s) == [.voiceTarget(id: 2, targets: [])])
        sync.reset()
        #expect(sync.changes([bindings[0]], s).count == 1)
    }
}
