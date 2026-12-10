// The real Engine: the session runs in libneo (the Go protocol core, behind
// NeoCore), audio in NeoAudio (behind LiveAudio). What this file does is
// the glue the web client's engine/core.ts does around its net/session.ts:
//
//   - libneo STATUS -> ConnectionStatus, TOFU (.untrustedCert) on a failed
//     attempt, ClientError from the core's error code and close code;
//   - every SERVER_MESSAGE: a reply to one of our requests (matched by req
//     id) settles that request; the rest goes through SyncAssembler (reset
//     on HANDSHAKING) and comes out as ServerEvents;
//   - commands go out through CommandMapping, with a 10 s timeout;
//   - a mirror of the roster (the same Reducer the UI uses) keeps the audio
//     side bound: your session, who has which fingerprint, server mute and
//     deafen, priority speakers, the Opus bitrate from ServerConfig;
//   - after each sync, Restore re-applies what you asked for (self mute and
//     deafen, listening channels, your channel, your comment);
//   - STATS -> EngineStats, with the TX counters from the audio side.
//
// Voice never passes through here: NeoLive's LibNeoVoicePort connects the
// TX thread to NeoCore.sendVoice and on_voice to the decode inbox.

import Foundation
import NeoProto

@MainActor
public final class LiveEngine: Engine {
    public struct Options {
        /// How long a request waits for its reply (web: 10 s).
        public var requestTimeoutMs: Double = 10_000
        /// Hello's client_version and the like are the core's ClientConfig; this is the clock.
        public var now: @MainActor () -> Double = { Date().timeIntervalSince1970 * 1000 }
        public init() {}
    }

    private struct Pending {
        let command: ClientCommand
        let continuation: CheckedContinuation<CommandResult, Never>
        let timer: Task<Void, Never>
    }

    public let core: NeoCore
    public let audio: LiveAudio
    private let key: IdentityKey?
    let options: Options
    let hub = EngineEventHub()
    /// The media half of camera video (NoLiveCamera without one).
    public let camera: LiveCamera
    // Camera state (LiveEngine+Camera.swift).
    var cameraStartWaiter: CheckedContinuation<CommandResult, Never>?
    var cameraStartTimer: Task<Void, Never>?
    var cameraRequest = CameraStartRequest()
    var cameraCapture: CameraCapture?
    public internal(set) var cameraWants: [CameraWant] = []
    var cameraGen = 0
    public internal(set) var localCamera: LocalCameraState = .off
    public private(set) var status: ConnectionStatus = .idle
    private var assembler = SyncAssembler()
    /// The roster as the UI sees it (the same reducer), for audio and restore.
    public private(set) var world = AppState()
    private var pending: [Int64: Pending] = [:]
    private var blobWaiters: [Int64: CheckedContinuation<Result<Data, CommandError>, Never>] = [:]
    private var connectOptions: ConnectOptions?
    public private(set) var wants = RestoreWants()
    public private(set) var transmit = TransmitState()
    private var restorePlan: [RestoreStep] = []
    private var syncEpoch = 0
    /// The path in use (or last tried), and why it is the relay.
    public private(set) var transport: TransportPath = .quic
    public private(set) var fallbackReason: String?
    /// /api/v1/info as libneo last reported it (the server info dialog).
    public private(set) var serverInfo: ServerInfoSummary?
    private var audioRunning = false
    var disposed = false
    private var pump: Task<Void, Never>?

    /// Every STATUS as libneo sent it (test mode prints transport and session).
    public var onCoreStatus: (@MainActor (Libneo_V1_Status) -> Void)?
    /// LOG events (default: WARN and above on stderr).
    public var onLog: (@MainActor (Libneo_V1_Log) -> Void)? = { l in
        guard l.level.rawValue >= Libneo_V1_LogLevel.warn.rawValue else { return }
        FileHandle.standardError.write(Data("libneo [\(l.subsystem)] \(l.message)\n".utf8))
    }

    public init(core: NeoCore, audio: LiveAudio, identity: IdentityKey?, camera: LiveCamera? = nil, options: Options = Options()) {
        self.core = core
        self.audio = audio
        self.camera = camera ?? NoLiveCamera()
        self.key = identity
        self.options = options
        audio.onEvent = { [weak self] e in self?.audioEvent(e) }
        self.camera.onLost = { [weak self] message in self?.cameraLost(message) }
        let events = core.events
        pump = Task { [weak self] in
            for await e in events {
                guard let self else { return }
                self.handle(e)
            }
        }
    }

    // MARK: - Engine: connection

    public func connect(_ o: ConnectOptions) {
        if disposed { return }
        switch status {
        case .idle, .reconnecting: break
        default: return
        }
        connectOptions = o
        wants.lastChannel = o.lastChannel
        wants.selfMute = transmit.selfMute ?? false
        wants.selfDeaf = transmit.selfDeaf ?? false
        do {
            try core.connect(Self.coreOptions(o))
            setStatus(.fetchingInfo(attempt: 1))
        } catch {
            setStatus(.idle(error: ClientError(
                code: .unreachable, message: "That is not a server address libneo accepts (\(error)).", retriable: false, field: .address)))
        }
    }

    public func disconnect() {
        connectOptions = nil
        core.disconnect()
        cameraDisconnected()
        settleAll(.disconnected)
        stopAudio()
        setStatus(.idle)
    }

    public func retryNow() {
        guard case .reconnecting = status else { return }
        try? core.retryNow()
    }

    public func dispose() {
        if disposed { return }
        disconnect()
        camera.setSink(nil)
        disposed = true
        pump?.cancel()
        core.close()
        hub.removeAll()
    }

    public func subscribe(_ handler: @escaping @MainActor (EngineEvent) -> Void) -> EngineSubscription {
        hub.subscribe(handler)
    }

    public func identity() async -> IdentityInfo? { key?.info }

    public var micStatus: MicStatus { audio.micStatus }
    public func retryMic() { audio.retryMic() }

    /// libneo's ConnectOptions for the app's.
    nonisolated public static func coreOptions(_ o: ConnectOptions) -> Libneo_V1_ConnectOptions {
        var c = Libneo_V1_ConnectOptions()
        c.address = o.address.trimmingCharacters(in: .whitespacesAndNewlines)
        c.username = o.name.trimmingCharacters(in: .whitespacesAndNewlines)
        c.password = o.password ?? ""
        c.tokens = o.tokens
        c.linkCode = o.linkCode ?? ""
        c.adminToken = o.adminToken ?? ""
        switch o.transport {
        case .quic?: c.transport = .quic
        case .relay?: c.transport = .relay
        case nil: c.transport = .auto
        }
        if let pin = o.pinnedCert.flatMap(TrustPolicy.bytes) { c.pinnedCertSha256 = [pin] }
        c.e2Ee = true
        c.autoReconnect = true
        return c
    }

    // MARK: - Engine: requests

    public func send(_ command: ClientCommand) async -> CommandResult {
        guard case .connected = status else { return .failure(CommandError(code: .disconnected, message: "Not connected.")) }
        let req: Int64
        do {
            req = try core.send(CommandMapping.clientMessage(command))
        } catch let e as LibNeoError where e == .wait {
            return .failure(CommandError(code: .rateLimited, message: "Too many requests at once; try again."))
        } catch let e as LibNeoError where e == .state || e == .closed {
            return .failure(CommandError(code: .disconnected, message: "Not connected."))
        } catch {
            return .failure(CommandError(code: .internal, message: "\(error)"))
        }
        let timeout = options.requestTimeoutMs
        return await withCheckedContinuation { c in
            let timer = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(Int(timeout)))
                if Task.isCancelled { return }
                self?.settle(req, .failure(CommandError(code: .timeout, message: "The server did not answer.")))
            }
            pending[req] = Pending(command: command, continuation: c, timer: timer)
        }
    }

    private func settle(_ req: Int64, _ r: CommandResult) {
        guard let p = pending.removeValue(forKey: req) else { return }
        p.timer.cancel()
        p.continuation.resume(returning: r)
    }

    private func settleAll(_ code: ResultCode) {
        for req in pending.keys.sorted() {
            settle(req, .failure(CommandError(code: code, message: code == .disconnected ? "The connection was lost." : code.rawValue)))
        }
        for (_, c) in blobWaiters { c.resume(returning: .failure(CommandError(code: .disconnected, message: "The connection was lost."))) }
        blobWaiters = [:]
    }

    /// Fetch a blob by its SHA-256 (avatars, long comments): the verified bytes.
    public func fetchBlob(_ hash: Data) async -> Result<Data, CommandError> {
        guard case .connected = status else { return .failure(CommandError(code: .disconnected, message: "Not connected.")) }
        let id: Int64
        do { id = try core.blobGet(hash: hash) } catch { return .failure(CommandError(code: .invalidArgument, message: "\(error)")) }
        return await withCheckedContinuation { blobWaiters[id] = $0 }
    }

    /// Upload a blob (BlobPut: purpose, target, mime); success when the server stored it.
    public func putBlob(_ put: Libneo_V1_BlobPut, _ bytes: Data) async -> Result<Data, CommandError> {
        guard case .connected = status else { return .failure(CommandError(code: .disconnected, message: "Not connected.")) }
        let id: Int64
        do { id = try core.blobPut(put, bytes: bytes) } catch { return .failure(CommandError(code: .invalidArgument, message: "\(error)")) }
        return await withCheckedContinuation { blobWaiters[id] = $0 }
    }

    // MARK: - Engine: audio and transmit

    public func setGate(_ config: GateConfig) {
        audio.setGate(config)
    }

    public func setCapture(_ config: CaptureConfig) { audio.setCapture(config) }
    public func setDevices(_ devices: DeviceSettings) { audio.setDevices(devices) }
    public func setPlayout(_ settings: PlayoutSettings) { audio.setPlayout(settings) }
    public func setLocal(_ session: SessionID, _ settings: LocalUserSettings) { audio.setLocal(session, settings) }

    public func setTransmit(_ t: TransmitState) {
        if let x = t.pttDown {
            transmit.pttDown = x
            audio.setPushToTalk(x)
        }
        if let x = t.target {
            transmit.target = x
            audio.setTarget(x)
        }
        var change = UserStateChange()
        let me = world.selfUser
        if let m = t.selfMute {
            transmit.selfMute = m
            wants.selfMute = m
            if me != nil && me?.selfMute != m { change.selfMute = m }
        }
        if let d = t.selfDeaf {
            transmit.selfDeaf = d
            wants.selfDeaf = d
            if me != nil && me?.selfDeaf != d { change.selfDeaf = d }
        }
        applySelfAudio()
        guard case .connected = status, change.selfMute != nil || change.selfDeaf != nil else { return }
        Task { [weak self] in
            guard let self else { return }
            if case .failure(let e) = await self.send(.userState(change)), e.code != .disconnected {
                self.hub.emit(.restoreFailed(what: "Changing your mute/deafen state", error: e))
            }
        }
    }

    /// What the audio side must do with your own state: send nothing while
    /// self-muted, server-muted or suppressed; hear nothing while deafened.
    private func applySelfAudio() {
        let me = world.selfUser
        let muted = (transmit.selfMute ?? false) || (transmit.selfDeaf ?? false) || me?.mute == true || me?.suppress == true
        let deaf = (transmit.selfDeaf ?? false) || me?.deaf == true
        audio.setMuted(muted)
        audio.setDeafened(deaf)
    }

    private func audioEvent(_ e: EngineEvent) {
        if case .talking(let s, _, _) = e, s == world.session { return }
        hub.emit(e)
    }

    private func startAudio() {
        guard !audioRunning else { return }
        audioRunning = true
        audio.start()
    }

    private func stopAudio() {
        guard audioRunning else { return }
        audioRunning = false
        audio.stop()
        audio.setSelfSession(nil)
        audio.resetSessions()
    }

    // MARK: - core events

    /// One event from the core (internal so tests can drive it synchronously).
    func handle(_ e: LibNeoEvent) {
        if disposed { return }
        switch e {
        case .status(let s): handleStatus(s)
        case .serverMessage(let data):
            guard let m = try? Neo_V1_ServerMessage(serializedBytes: data) else { return }
            handleMessage(m)
        case .stats(let s): handleStats(s)
        case .blob(let b): handleBlob(b)
        case .log(let l): onLog?(l)
        case .camera(let c): handleCamera(c)
        case .unknown: break
        }
    }

    private func handleStatus(_ s: Libneo_V1_Status) {
        onCoreStatus?(s)
        switch s.transport {
        case .relay: transport = .relay
        case .quic: transport = .quic
        default: break
        }
        fallbackReason = s.fallbackReason.isEmpty ? nil : s.fallbackReason
        if s.hasServer { serverInfo = ServerInfoSummary(s.server) }
        switch s.phase {
        case .handshaking:
            // A new attempt: the messages that follow rebuild the roster.
            assembler.reset()
        case .connected:
            if let cfg = world.config { audio.setBitrate(Bitrate.forServer(maxBandwidth: cfg.maxBandwidth)) }
        case .reconnecting:
            settleAll(.disconnected)
            cameraReconnecting()
        case .idle:
            // Only at creation and after neo_disconnect, which disconnect()
            // already reported; a late one must not end the next connect().
            return
        case .failed:
            settleAll(.disconnected)
            stopAudio()
            cameraDisconnected()
        default: break
        }
        if s.phase == .failed, s.hasUntrustedCert, let o = connectOptions {
            let u = s.untrustedCert
            let changed = u.pinMismatch ? o.pinnedCert.map(TrustPolicy.display) ?? "a different certificate" : nil
            hub.emit(.untrustedCert(UntrustedCert(address: o.address, fingerprint: TrustPolicy.display(u.sha256), changedFrom: changed)))
        }
        if let st = Self.connectionStatus(s, now: options.now()) { setStatus(st) }
        if s.phase == .failed { connectOptions = nil }
        if s.phase == .connected {
            startAudio()
            runRestore()
            // Session ids are new: the wanted set goes again.
            sendCameraWatch()
        }
    }

    /// libneo's Status as the app's ConnectionStatus.
    nonisolated public static func connectionStatus(_ s: Libneo_V1_Status, now: Double) -> ConnectionStatus? {
        let attempt = Int(max(1, s.attempt))
        switch s.phase {
        case .idle: return .idle
        case .connecting: return .connecting(attempt: attempt)
        case .handshaking: return .authenticating(attempt: attempt)
        case .syncing: return .syncing(attempt: attempt)
        case .connected: return .connected(session: s.session)
        case .reconnecting: return .reconnecting(attempt: attempt, retryAt: now + Double(s.retryInMs), lastError: clientError(s))
        case .failed: return .idle(error: clientError(s))
        case .UNRECOGNIZED: return nil
        }
    }

    /// Why an attempt failed or a session ended, as the web client says it.
    nonisolated public static func clientError(_ s: Libneo_V1_Status) -> ClientError {
        var e: ClientError
        if s.closeCode != 0 && s.errorCode != "untrusted-cert" {
            e = ClientError.fromClose(Int(s.closeCode))
            if e.code == .banned { e.banExpires = Double(s.banExpiresUnix) * 1000 }
        } else {
            let code: ErrorCode =
                switch s.errorCode {
                case "untrusted-cert": .certUntrusted
                case "sign-failed": .identityRejected
                case "": .closed
                default: ErrorCode(rawValue: s.errorCode) ?? .protocolError
                }
            let field: ClientError.Field? =
                switch code {
                case .wrongPassword: .password
                case .nameTaken, .nameInvalid: .name
                case .invalidLinkCode: .linkCode
                case .unreachable, .certUntrusted: .address
                default: nil
                }
            let message: String =
                switch code {
                case .certUntrusted: "The server's certificate is not trusted."
                case .unreachable: s.error.isEmpty ? "Could not reach the server." : s.error
                case .identityRejected where s.errorCode == "sign-failed": "This \(ClientIdentity.device())'s identity key could not sign the login."
                default: s.error.isEmpty ? "Disconnected." : s.error
                }
            e = ClientError(code: code, message: message, retriable: !s.fatal, field: field)
            if code == .banned { e.banExpires = Double(s.banExpiresUnix) * 1000 }
        }
        e.retriable = !s.fatal
        return e
    }

    private func setStatus(_ s: ConnectionStatus) {
        if s == status { return }
        status = s
        if case .idle = s {
            world = AppState()
            restorePlan = []
        }
        hub.emit(.status(s))
    }

    private func handleMessage(_ m: Neo_V1_ServerMessage) {
        if m.req != 0, pending[Int64(m.req)] != nil {
            let req = Int64(m.req)
            let cmd = pending[req]!.command
            settle(req, CommandMapping.result(for: cmd, reply: m))
            return
        }
        for ev in assembler.feed(m) { apply(ev) }
    }

    private func apply(_ ev: ServerEvent) {
        let before = world
        Reducer.apply(&world, .event(ev))
        switch ev {
        case .sync(let snap):
            syncEpoch += 1
            // The plan uses what you want, from before this snapshot.
            wants.listening = Restore.surviving(wants.listening, in: snap)
            restorePlan = Restore.plan(wants, snapshot: snap)
            audio.resetSessions()
            audio.setSelfSession(snap.session)
            for u in snap.users where u.session != snap.session { audio.bind(session: u.session, fingerprint: u.fingerprint) }
            audio.setBitrate(Bitrate.forServer(maxBandwidth: snap.config.maxBandwidth))
            applyPriority()
            applySelfAudio()
        case .userState(let d, _, _):
            if d.session == world.session {
                trackSelf(d)
                applySelfAudio()
            } else if d.fingerprint != nil || before.users[d.session] == nil {
                audio.bind(session: d.session, fingerprint: world.users[d.session]?.fingerprint)
            }
            if d.prioritySpeaker != nil { applyPriority() }
        case .userRemoved(let s, _, _, _, _):
            audio.removeSession(s)
            if before.users[s]?.prioritySpeaker == true { applyPriority() }
        case .config(let c, _, _):
            audio.setBitrate(Bitrate.forServer(maxBandwidth: c.maxBandwidth))
        default: break
        }
        hub.emit(.server(ev))
    }

    /// Your own state changed on the server: that is what you want now.
    private func trackSelf(_ d: UserDelta) {
        guard let me = world.selfUser else { return }
        if let c = d.channel { wants.lastChannel = c }
        if let m = d.selfMute {
            wants.selfMute = m
            transmit.selfMute = m
        }
        if let x = d.selfDeaf {
            wants.selfDeaf = x
            transmit.selfDeaf = x
        }
        if d.listening != nil || d.listeningAdd != nil || d.listeningRemove != nil {
            var l: [ChannelID: ChannelKey] = [:]
            for c in me.listening { if let ch = world.channels[c] { l[c] = ChannelKey(ch) } }
            wants.listening = l
        }
        if let c = d.comment { wants.comment = c }
    }

    private func applyPriority() {
        audio.setPrioritySpeakers(Set(world.users.values.filter(\.prioritySpeaker).map(\.session)))
    }

    /// Send the restore plan computed at the sync (now that we are connected).
    private func runRestore() {
        let steps = restorePlan
        restorePlan = []
        let epoch = syncEpoch
        for step in steps {
            Task { [weak self] in
                guard let self else { return }
                let r = await self.send(step.command)
                guard epoch == self.syncEpoch, case .failure(let e) = r, e.code != .disconnected else { return }
                await self.restoreFailed(step, e, epoch: epoch)
            }
        }
    }

    private func restoreFailed(_ step: RestoreStep, _ e: CommandError, epoch: Int) async {
        switch step.kind {
        case .selfState:
            // Refused: adopt the server's state rather than keep a silent gate.
            if let me = world.selfUser {
                wants.selfMute = me.selfMute
                wants.selfDeaf = me.selfDeaf
                transmit.selfMute = me.selfMute
                transmit.selfDeaf = me.selfDeaf
                applySelfAudio()
            }
            hub.emit(.restoreFailed(what: step.what, error: e))
        case .listening:
            // Retry each channel alone; forget and report the ones that fail.
            guard case .userState(let c) = step.command, let add = c.listeningAdd else { return }
            for ch in add {
                let r = add.count == 1 ? CommandResult.failure(e) : await send(.userState(UserStateChange(listeningAdd: [ch])))
                guard epoch == syncEpoch, case .failure(let err) = r, err.code != .disconnected else { continue }
                wants.listening[ch] = nil
                let name = world.channels[ch]?.name
                hub.emit(.restoreFailed(what: name.map { "Listening to “\($0)” again" } ?? "Listening to channel \(ch) again", error: err))
            }
        case .channel, .comment:
            hub.emit(.restoreFailed(what: step.what, error: e))
        }
    }

    private func handleStats(_ s: Libneo_V1_Stats) {
        guard case .connected = status else { return }
        let tx = audio.transmitStats
        let me = world.session
        let peers = world.users.values.filter { $0.session != me && !$0.bridged && $0.fingerprint != nil }.count
        hub.emit(.stats(EngineStats(
            transport: s.transport == .relay ? .relay : (s.transport == .quic ? .quic : transport),
            fallbackReason: fallbackReason, connected: true, rttMs: Double(s.controlRttMs), voiceRttMs: Double(s.rttMs),
            datagramsSent: Int(s.voiceSent), datagramsRecv: Int(s.voiceReceived), framesEncoded: tx.framesEncoded,
            gateOpen: tx.gateOpen, inputDb: tx.inputDb, fallbackStream: s.voiceViaStream > 0, speakers: [:],
            e2eePeersVerified: peers, e2eePeersFailed: 0)))
        handleCameraStats(s)
    }

    private func handleBlob(_ b: Libneo_V1_BlobEvent) {
        switch b.event {
        case .done(let d)?:
            blobWaiters.removeValue(forKey: b.id)?.resume(returning: .success(d.data.isEmpty ? b.hash : d.data))
        case .error(let err)?:
            let code = ResultCode(wire: err.code.rawValue) ?? .internal
            blobWaiters.removeValue(forKey: b.id)?.resume(returning: .failure(CommandError(code: err.cancelled ? .disconnected : code, message: err.message)))
        default: break
        }
    }
}
