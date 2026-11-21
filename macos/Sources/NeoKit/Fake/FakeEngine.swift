// A scripted, in-memory Engine so the UI can be built and tested without a
// server. A port of web/src/contracts/fakeEngine.ts (without screen-share
// video and blobs, which are later milestones here): connect() walks the
// connection phases, emits a snapshot (a small channel tree with a few
// users), then ambient deltas (people talking, one joining and leaving, a
// chat line). Commands are applied to the fake state and answered like the
// server would, including the typed replies of the admin requests.
//
// Frank, in Gaming, is a classic Mumble client (User.bridged), so the
// Classic badge and the not-end-to-end-encrypted warning can be seen there.
//
// Named scenarios (FakeScenario, NEO_FAKE=<name> in the app) start it in a
// given state: on the join screen, connected, reconnecting, refused, or
// asking about an untrusted certificate.

import Foundation
import NeoProto

public struct FakeEngineOptions {
    /// Delay between connection phases, ms.
    public var phaseDelayMs: Double = 120
    /// Run the ambient script after sync.
    public var script = true
    /// Fail every connect with this error instead of syncing.
    public var failWith: ClientError?
    /// Reject names already used by fake users with name-taken.
    public var enforceUniqueNames = true
    /// Stop each attempt on an untrusted certificate until connect() brings this pin.
    public var requirePin: String?
    /// More users with a camera on in the Lobby (the camera grid scenario).
    public var extraCameras = 0
    /// Synthetic camera pictures per second to the camera sink (0: none).
    public var cameraFps: Double = 10
    public init() {}
}

@MainActor
public final class FakeEngine: Engine {
    nonisolated public static let selfSession: SessionID = 1
    nonisolated public static let welcome = "**Welcome** to the fake server. Nothing here is real."
    nonisolated public static let fingerprint = String(repeating: "f", count: 16) + String(repeating: "0123456789abcdef", count: 3)
    /// When the fake identity was "created".
    nonisolated public static let keyCreated: Double = 1_793_016_000_000
    /// The fake server's certificate (the TOFU scenario).
    nonisolated public static let certFingerprint = "5e:4c:9a:1b:77:20:d3:0f:8e:aa:61:42:c7:19:fe:03:b2:6d:58:94:e1:3a:0c:7f:28:b5:d6:49:91:ee:12:3c"

    nonisolated public static var config: ServerConfig {
        var c = ServerConfig()
        c.serverName = "Fake Neo"
        c.maxBandwidth = 72000
        c.maxUsers = 100
        c.textMessageLength = 5000
        c.maxAttachmentBytes = 4 << 20
        c.maxAvatarBytes = 128 << 10
        c.maxCommentLength = 5000
        c.inlineTextThreshold = 128
        c.messageLimit = 1
        c.messageBurst = 5
        c.pluginMessageLimit = 4
        c.pluginMessageBurst = 15
        c.maxVoiceDatagram = 1000
        c.channelNestingLimit = 10
        c.screenShare.enabled = true
        c.screenShare.maxWidth = 1920
        c.screenShare.maxHeight = 1080
        c.screenShare.maxFps = 30
        c.screenShare.maxBitrate = 4_000_000
        c.screenShare.maxFrameBytes = 1 << 20
        c.screenShare.maxAudioBitrate = 128_000
        c.screenShare.maxSharesPerChannel = 2
        c.camera.enabled = true
        c.camera.maxWidth = 1280
        c.camera.maxHeight = 720
        c.camera.maxFps = 30
        c.camera.maxBitrate = 2_500_000
        c.camera.maxFrameBytes = 1 << 20
        c.camera.maxCamerasPerChannel = 12
        return c
    }

    /// The scripted world, parents before children.
    nonisolated public static func channels() -> [Channel] {
        [
            Channel(id: rootChannel, parent: nil, name: "Root", description: "Welcome to the fake server."),
            Channel(id: 1, parent: rootChannel, name: "Lobby", description: "Say hi.", position: 0),
            Channel(id: 2, parent: rootChannel, name: "Gaming", position: 1, links: [4]),
            Channel(id: 3, parent: 2, name: "AFK", position: 0, enterRestricted: true),
            Channel(id: 4, parent: rootChannel, name: "Music", position: 2, maxUsers: 5, links: [2]),
            Channel(id: 5, parent: rootChannel, name: "Admins", position: 3, canEnter: false, enterRestricted: true),
        ]
    }

    /// A share as the server announces it.
    nonisolated public static func share(_ shareId: UInt32, audio: Bool, width: UInt32 = 1280, height: UInt32 = 720) -> ScreenShareInfo {
        ScreenShareInfo(
            shareId: shareId, codec: "vp09.00.10.08", width: width, height: height, framerate: 30, hasAudio: audio,
            audioChannels: audio ? 2 : 0, layers: [ScreenShareLayer(width: width, height: height, bitrate: 4_000_000)],
            temporalLayers: 3)
    }

    nonisolated static func user(_ session: SessionID, _ name: String, _ channel: ChannelID, _ edit: (inout User) -> Void = { _ in }) -> User {
        let hex = String(session, radix: 16)
        var u = User(session: session, name: name, channel: channel, fingerprint: String(repeating: "a", count: 64 - hex.count) + hex)
        edit(&u)
        return u
    }

    nonisolated public static func users(selfName: String) -> [User] {
        [
            user(selfSession, selfName, 1) { $0.fingerprint = fingerprint },
            user(2, "Alice", 1) {
                $0.userId = 1
                $0.comment = "Usually around in the evening."
                $0.screenShare = share(101, audio: true)
                $0.camera = cameraOf(201)
            },
            user(3, "Bob", 1) { $0.selfMute = true },
            user(4, "Carol", 2) {
                $0.userId = 2
                $0.prioritySpeaker = true
                $0.screenShare = share(102, audio: false, width: 1920, height: 1080)
                $0.camera = cameraOf(202, width: 640, height: 360)
            },
            user(5, "Dave", 3) {
                $0.selfDeaf = true
                $0.selfMute = true
            },
            // A classic Mumble client behind the server's bridge.
            user(6, "Frank", 2) { $0.bridged = true },
        ]
    }

    public private(set) var options: FakeEngineOptions
    public let scheduler: FakeScheduler
    let hub = EngineEventHub()
    private var timers = Set<Int>()
    public private(set) var status: ConnectionStatus = .idle
    public private(set) var micStatus: MicStatus = .off
    private var version: UInt64 = 0
    private var channelMap: [ChannelID: Channel] = [:]
    var userMap: [SessionID: User] = [:]
    private var nextChannel: ChannelID = 100
    private var nextSession: SessionID = 10
    private var nextUserId: UserID = 10
    private var talkingSet = Set<SessionID>()
    private var registered: [RegisteredUser] = []
    private var bans: [Ban] = []
    private var acls: [ChannelID: AclState] = [:]
    private var keys = [FakeEngine.fingerprint]
    private var tokens: [String] = []
    var serverConfig = FakeEngine.config
    private var welcomeText = FakeEngine.welcome
    private var path: TransportPath = .quic
    public private(set) var gate = GateConfig()
    public private(set) var capture = CaptureConfig()
    public private(set) var transmit = TransmitState()
    public private(set) var local: [SessionID: LocalUserSettings] = [:]
    public private(set) var devices = DeviceSettings()
    public private(set) var playout = PlayoutSettings()
    private var scriptStep = 0
    private var framesEncoded = 0
    private var disposed = false
    private var pendingRetry: (() -> Void)?
    // Camera state (FakeEngine+Camera.swift).
    public internal(set) var localCamera: LocalCameraState = .off
    var cameraRequest = CameraStartRequest()
    var cameraStartWaiter: CheckedContinuation<CommandResult, Never>?
    /// The wanted set last given (tests).
    public internal(set) var cameraWants: [CameraWant] = []
    /// Every wanted set given, in order (tests).
    public internal(set) var cameraWatchHistory: [[CameraWant]] = []
    var framed = Set<SessionID>()
    var cameraSink: (any CameraFrameSink)?
    var cameraTimer: Int?
    var cameraTick: Int64 = 0
    var nextCameraShare: UInt32 = 300
    /// The text messages you sent, in order (tests).
    public private(set) var sentTexts: [String] = []
    /// Every command sent, in order (tests).
    public private(set) var sentCommands: [ClientCommand] = []

    public init(options: FakeEngineOptions = FakeEngineOptions(), scheduler: FakeScheduler? = nil) {
        self.options = options
        self.scheduler = scheduler ?? MainScheduler()
    }

    // MARK: - Engine: connection

    public func connect(_ o: ConnectOptions) {
        if disposed { return }
        switch status {
        case .idle, .reconnecting: break
        default: return
        }
        let name = o.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if case .idle = status { tokens = o.tokens }
        path = o.transport ?? .quic
        let phases: [(Int) -> ConnectionStatus] = [
            { .fetchingInfo(attempt: $0) }, { .connecting(attempt: $0) }, { .authenticating(attempt: $0) },
            { .syncing(attempt: $0) },
        ]
        let d = options.phaseDelayMs
        if let pin = options.requirePin, o.pinnedCert != pin {
            later(0) { self.setStatus(.fetchingInfo(attempt: 1)) }
            later(d) {
                self.hub.emit(.untrustedCert(UntrustedCert(address: o.address, fingerprint: pin)))
                self.setStatus(.idle(error: ClientError(
                    code: .certUntrusted, message: "The server's certificate is not trusted.", retriable: false, field: .address)))
            }
            return
        }
        for (i, phase) in phases.enumerated() {
            later(Double(i) * d) { self.setStatus(phase(1)) }
        }
        later(Double(phases.count) * d) {
            if let error = self.options.failWith ?? self.validateJoin(name) {
                self.setStatus(.idle(error: error))
                return
            }
            self.sync(name: name, lastChannel: o.lastChannel)
        }
    }

    public func disconnect() {
        clearTimers()
        cameraDisconnected()
        talkingSet.removeAll()
        pendingRetry = nil
        setStatus(.idle)
        if micStatus.state != .off { setMic(.off) }
    }

    public func retryNow() { pendingRetry?() }

    public func dispose() {
        disconnect()
        disposed = true
        hub.removeAll()
    }

    public func subscribe(_ handler: @escaping @MainActor (EngineEvent) -> Void) -> EngineSubscription {
        hub.subscribe(handler)
    }

    public func identity() async -> IdentityInfo? {
        IdentityInfo(fingerprint: Self.fingerprint, created: Self.keyCreated)
    }

    // MARK: - Engine: microphone (simulated)

    public func retryMic() {
        if case .connected = status { openMic() }
    }

    private func openMic() {
        setMic(MicStatus(state: .opening))
        later(30) { self.setMic(MicStatus(state: .open)) }
    }

    private func setMic(_ m: MicStatus) {
        micStatus = m
        hub.emit(.mic(m))
    }

    // MARK: - Engine: requests

    public func send(_ command: ClientCommand) async -> CommandResult {
        sendNow(command)
    }

    /// send() without the suspension (tests and the scenarios).
    @discardableResult
    public func sendNow(_ command: ClientCommand) -> CommandResult {
        guard case .connected = status else {
            return .failure(CommandError(code: .disconnected, message: "not connected"))
        }
        sentCommands.append(command)
        return apply(command)
    }

    private func fail(_ code: ResultCode, _ message: String) -> CommandResult {
        .failure(CommandError(code: code, message: message))
    }

    private func denied(_ perm: UInt32, _ name: String, _ channel: ChannelID) -> CommandResult {
        .failure(CommandError(code: .permissionDenied, message: "permission denied: \(name)", permission: perm, channel: channel))
    }

    private func apply(_ cmd: ClientCommand) -> CommandResult {
        let me = Self.selfSession
        switch cmd {
        case .userState(let c):
            let target = c.session.flatMap { $0 == 0 ? nil : $0 } ?? me
            guard userMap[target] != nil else { return fail(.notFound, "no such session") }
            if let ch = c.channel {
                guard let dest = channelMap[ch] else { return fail(.notFound, "no such channel") }
                if !dest.canEnter { return denied(Perm.enter, "Enter", ch) }
            }
            var d = UserDelta(session: target)
            d.channel = c.channel
            d.mute = c.mute
            d.deaf = c.deaf
            d.suppress = c.suppress
            d.selfMute = c.selfMute
            d.selfDeaf = c.selfDeaf
            d.prioritySpeaker = c.prioritySpeaker
            d.recording = c.recording
            d.comment = c.comment
            if c.resetAvatar == true { d.avatarHash = Data() }
            if let a = c.listeningAdd, !a.isEmpty { d.listeningAdd = a }
            if let r = c.listeningRemove, !r.isEmpty { d.listeningRemove = r }
            d.pluginIdentity = c.pluginIdentity
            userDelta(d, actor: me)
            return .success(.none)
        case let .channelCreate(parent, name, description, position, temporary, maxUsers):
            guard channelMap[parent] != nil else { return fail(.notFound, "no such parent") }
            let allowed = CharacterSet(charactersIn: " -=#[]{}()@|_").union(.alphanumerics)
            if name.isEmpty || name.unicodeScalars.contains(where: { !allowed.contains($0) }) {
                return fail(.invalidChannelName, "invalid channel name")
            }
            let id = nextChannel
            nextChannel += 1
            let ch = Channel(
                id: id, parent: parent, name: name, description: description.isEmpty ? nil : description,
                position: position, temporary: temporary, maxUsers: maxUsers)
            channelMap[id] = ch
            version += 1
            emitEvent(.channelState(ChannelDelta(full: ch), actor: me, version: version))
            if temporary { userDelta(UserDelta(session: me, channel: id), actor: me) }
            return .success(.channel(id))
        case let .channelUpdate(channel, parent, name, description, position, maxUsers, linksAdd, linksRemove):
            guard var ch = channelMap[channel] else { return fail(.notFound, "no such channel") }
            if let p = parent, p == channel || isDescendant(p, of: channel) {
                return fail(.invalidArgument, "a channel cannot move into itself")
            }
            var d = ChannelDelta(id: channel)
            if let p = parent { ch.parent = p; d.parent = p }
            if let n = name { ch.name = n; d.name = n }
            if let x = description { ch.description = x; d.description = x }
            if let x = position { ch.position = x; d.position = x }
            if let x = maxUsers { ch.maxUsers = x; d.maxUsers = x }
            channelMap[channel] = ch
            for other in linksAdd { link(channel, other, on: true) }
            for other in linksRemove { link(channel, other, on: false) }
            if !linksAdd.isEmpty { d.linksAdd = linksAdd }
            if !linksRemove.isEmpty { d.linksRemove = linksRemove }
            version += 1
            emitEvent(.channelState(d, actor: me, version: version))
            return .success(.none)
        case .channelRemove(let channel):
            guard let ch = channelMap[channel], let parent = ch.parent else {
                return fail(channelMap[channel] != nil ? .permissionDenied : .notFound, "cannot remove that channel")
            }
            removeChannel(channel, parent: parent, actor: me)
            return .success(.none)
        case let .text(_, _, _, message, _):
            if message.utf16.count > Int(serverConfig.textMessageLength) { return fail(.textTooLong, "message too long") }
            sentTexts.append(message)
            return .success(.none)
        case let .voiceTarget(id, _):
            if id < 1 || id > 30 { return fail(.invalidArgument, "voice target id must be 1..30") }
            return .success(.none)
        case .tokens(let t):
            tokens = t
            emitEvent(.permission(channel: rootChannel, permissions: permsFor(rootChannel), flush: true))
            return .success(.none)
        case .permissionQuery(let channel):
            guard channelMap[channel] != nil else { return fail(.notFound, "no such channel") }
            return .success(.permission(channel: channel, permissions: permsFor(channel)))
        case .aclGet(let channel):
            guard channelMap[channel] != nil else { return fail(.notFound, "no such channel") }
            let acl = acls[channel] ?? defaultAcl(channel)
            emitEvent(.acl(acl))
            return .success(.acl(acl))
        case .aclSet(let acl):
            guard channelMap[acl.channel] != nil else { return fail(.notFound, "no such channel") }
            acls[acl.channel] = acl
            emitEvent(.permission(channel: acl.channel, permissions: permsFor(acl.channel), flush: true))
            return .success(.none)
        case let .queryUsers(ids, names):
            let hits = registered.filter { ids.contains($0.userId) || names.contains($0.name) }
            emitEvent(.queryUsers(ids: hits.map(\.userId), names: hits.map(\.name)))
            return .success(.queryUsers(ids: hits.map(\.userId), names: hits.map(\.name)))
        case let .kick(session, reason, ban, banDurationS):
            guard let u = userMap[session] else { return fail(.notFound, "no such session") }
            if session == me { return fail(.invalidArgument, "you cannot kick yourself") }
            if ban {
                bans.append(Ban(
                    fingerprint: u.fingerprint, name: u.name, reason: reason, start: scheduler.now(),
                    durationS: banDurationS, bannedBy: userMap[me]?.name ?? ""))
            }
            removeUser(session, reason: ban ? .banned : .kicked, actor: me, message: reason)
            return .success(.none)
        case .banListGet:
            emitEvent(.banList(bans))
            return .success(.bans(bans))
        case .banListSet(let list):
            // As the server: a ban already on the list keeps its author, a new one is yours.
            let mine = userMap[me]?.name ?? ""
            bans = list.map { b in
                var nb = b
                let old = bans.first { $0.address == b.address && $0.fingerprint == b.fingerprint && $0.start == b.start }
                let by = old != nil ? old!.bannedBy : mine
                nb.bannedBy = (by ?? "").isEmpty ? nil : by
                return nb
            }
            return .success(.none)
        case .register(let session):
            let target = session.flatMap { $0 == 0 ? nil : $0 } ?? me
            guard let u = userMap[target] else { return fail(.notFound, "no such session") }
            if u.userId != nil { return fail(.conflict, "already registered") }
            let uid = nextUserId
            nextUserId += 1
            registered.append(RegisteredUser(userId: uid, name: u.name, lastChannel: u.channel, keyCount: 1))
            userDelta(UserDelta(session: target, userId: uid), actor: me)
            return .success(.session(target))
        case .userListGet:
            emitEvent(.userList(registered))
            return .success(.users(registered))
        case let .userListUpdate(userId, name, remove):
            guard let i = registered.firstIndex(where: { $0.userId == userId }) else { return fail(.notFound, "no such user") }
            if remove { registered.remove(at: i) } else if let n = name { registered[i].name = n }
            return .success(.none)
        case .keyLinkCreate:
            if userMap[me]?.userId == nil { return fail(.notRegistered, "register first") }
            let code = KeyLinkCode(code: "FAKE-1234-5678", expiresAt: scheduler.now() + 10 * 60_000)
            emitEvent(.keyLinkCode(code))
            return .success(.keyLinkCode(code))
        case .keyList(let userId):
            let own = userMap[me]?.userId
            var fps: [String]
            if userId == nil || userId == own {
                fps = keys
            } else {
                guard let reg = registered.first(where: { $0.userId == userId }) else { return fail(.notFound, "no such user") }
                let online = userMap.values.first { $0.userId == userId }?.fingerprint
                fps = (0..<Int(reg.keyCount)).map { i in
                    if i == 0, let online { return online }
                    let s = String(reg.userId, radix: 16) + String(i)
                    return String(repeating: "b", count: max(0, 64 - s.count)) + s
                }
            }
            emitEvent(.keys(fps))
            return .success(.keys(fps))
        case .keyRemove(let fp):
            guard keys.contains(fp) else { return fail(.notFound, "no such key") }
            if keys.count == 1 { return fail(.conflict, "cannot remove the last key") }
            keys.removeAll { $0 == fp }
            return .success(.none)
        case let .userStatsGet(session, _):
            guard let u = userMap[session.flatMap { $0 == 0 ? nil : $0 } ?? me] else { return fail(.notFound, "no such session") }
            let stats = UserStats(
                session: u.session, fingerprint: u.fingerprint ?? "", clientName: "mumble-neo-web",
                clientVersion: "fake", os: "FakeOS", onlineSecs: 600, idleSecs: talkingSet.contains(u.session) ? 0 : 12,
                bandwidth: 40000,
                fromClient: PingStats(dgramRecv: 1000, dgramLost: 3, dgramLate: 1, dgramReordered: 0, rttMs: 18, rttVarMs: 2),
                fromServer: UserStats.FromServer(dgramRecv: 998, dgramLost: 2, quicRttUs: 17500),
                registered: u.userId != nil,
                transport: u.bridged ? .classic : u.session == 4 ? .relay : .quic)
            emitEvent(.userStats(stats))
            return .success(.userStats(stats))
        case .pluginData:
            return .success(.none)
        case let .screenShareStart(codec, width, height, framerate, hasAudio, audioChannels, layers, temporalLayers):
            guard let u = userMap[me] else { return fail(.notFound, "no such session") }
            let cfg = serverConfig.screenShare
            if !cfg.enabled { return fail(.unimplemented, "screen sharing is disabled on this server") }
            if permsFor(u.channel) & Perm.screenShare == 0 { return denied(Perm.screenShare, "ScreenShare", u.channel) }
            if width > cfg.maxWidth || height > cfg.maxHeight || framerate > cfg.maxFps {
                return fail(.invalidArgument, "share exceeds the server limits")
            }
            let shareId: UInt32 = 1
            let info = ScreenShareInfo(
                shareId: shareId, codec: codec, width: width, height: height, framerate: framerate, hasAudio: hasAudio,
                audioChannels: audioChannels,
                layers: layers.isEmpty ? [ScreenShareLayer(width: width, height: height, bitrate: cfg.maxBitrate)] : layers,
                temporalLayers: max(1, temporalLayers))
            userDelta(UserDelta(session: me, screenShare: .some(info)), actor: me)
            emitEvent(.screenShareStarted(shareId: shareId))
            return .success(.shareStarted(shareId))
        case .screenShareUpdate(let hasAudio):
            guard var share = userMap[me]?.screenShare else { return fail(.invalidArgument, "not sharing") }
            if hasAudio && share.audioChannels == 0 { return fail(.invalidArgument, "the share was started without audio") }
            share.hasAudio = hasAudio
            userDelta(UserDelta(session: me, screenShare: .some(share)), actor: me)
            return .success(.none)
        case .screenShareStop:
            if userMap[me]?.screenShare != nil { userDelta(UserDelta(session: me, screenShare: .some(nil)), actor: me) }
            return .success(.none)
        case let .screenShareWatch(session, watch):
            if !watch { return .success(.none) }
            guard let u = userMap[session], u.screenShare != nil else { return fail(.notFound, "that user is not sharing") }
            if session == me { return fail(.invalidArgument, "you cannot watch your own share") }
            if u.channel != userMap[me]?.channel { return fail(.invalidArgument, "the sharer is not in your channel") }
            return .success(.none)
        case let .serverConfigSet(c, reset):
            if permsFor(rootChannel) & Perm.write == 0 { return denied(Perm.write, "Write", rootChannel) }
            if let n = c.serverName, n.trimmingCharacters(in: .whitespaces).isEmpty || n.utf8.count > 128 {
                return fail(.invalidArgument, "server_name must not be empty, at most 128 bytes")
            }
            var next = serverConfig
            let flags = Self.config
            for f in reset {
                switch f {
                case .serverName: next.serverName = flags.serverName
                case .maxUsers: next.maxUsers = flags.maxUsers
                case .registeredOnly: next.registeredOnly = flags.registeredOnly
                case .maxBandwidth: next.maxBandwidth = flags.maxBandwidth
                case .allowRecording: next.allowRecording = flags.allowRecording
                case .screenShareEnabled: next.screenShare.enabled = flags.screenShare.enabled
                case .cameraEnabled: next.camera.enabled = flags.camera.enabled
                case .textMessageLength: next.textMessageLength = flags.textMessageLength
                case .maxAttachmentBytes: next.maxAttachmentBytes = flags.maxAttachmentBytes
                case .maxAvatarBytes: next.maxAvatarBytes = flags.maxAvatarBytes
                case .messageLimit: next.messageLimit = flags.messageLimit
                case .messageBurst: next.messageBurst = flags.messageBurst
                case .channelNestingLimit: next.channelNestingLimit = flags.channelNestingLimit
                case .welcomeText: break
                }
            }
            if let x = c.serverName { next.serverName = x }
            if let x = c.maxUsers { next.maxUsers = x }
            if let x = c.registeredOnly { next.registeredOnly = x }
            if let x = c.maxBandwidth { next.maxBandwidth = x }
            if let x = c.allowRecording { next.allowRecording = x }
            if let x = c.screenShareEnabled { next.screenShare.enabled = x }
            if let x = c.cameraEnabled { next.camera.enabled = x }
            if let x = c.textMessageLength { next.textMessageLength = x }
            if let x = c.maxAttachmentBytes { next.maxAttachmentBytes = x }
            if let x = c.maxAvatarBytes { next.maxAvatarBytes = x }
            if let x = c.messageLimit { next.messageLimit = x }
            if let x = c.messageBurst { next.messageBurst = x }
            if let x = c.channelNestingLimit { next.channelNestingLimit = x }
            let welcome = c.welcomeText ?? (reset.contains(.welcomeText) ? Self.welcome : welcomeText)
            serverConfig = next
            var changed: String?
            if welcome != welcomeText {
                welcomeText = welcome
                changed = welcome
            }
            emitEvent(.config(next, welcomeText: changed, actor: me))
            if !next.camera.enabled { endAllCameras() }
            return .success(.none)
        case .serverStatusGet:
            if permsFor(rootChannel) & Perm.write == 0 { return denied(Perm.write, "Write", rootChannel) }
            var s = Neo_V1_ServerStatus()
            s.nowMs = Int64(scheduler.now())
            s.sampleIntervalMs = 1000
            s.uptimeSecs = 3600
            s.version = "fake"
            var o = Neo_V1_ServerStatusOverview()
            o.users = UInt32(userMap.count)
            o.channels = UInt32(channelMap.count)
            o.maxUsers = serverConfig.maxUsers
            s.overview = o
            return .success(.serverStatus(s))
        }
    }

    // MARK: - Engine: audio / transmit (simulated)

    public func setGate(_ config: GateConfig) { gate = config }
    public func setCapture(_ config: CaptureConfig) { capture = config }
    public func setDevices(_ d: DeviceSettings) { devices = d }
    public func setPlayout(_ p: PlayoutSettings) { playout = p }

    public func setTransmit(_ t: TransmitState) {
        let prev = transmit
        if let x = t.pttDown { transmit.pttDown = x }
        if let x = t.target { transmit.target = x }
        if let x = t.selfMute { transmit.selfMute = x }
        if let x = t.selfDeaf { transmit.selfDeaf = x }
        guard case .connected = status else { return }
        var d = UserDelta(session: Self.selfSession)
        if let m = t.selfMute, m != prev.selfMute { d.selfMute = m }
        if let m = t.selfDeaf, m != prev.selfDeaf { d.selfDeaf = m }
        if d.selfMute != nil || d.selfDeaf != nil { userDelta(d, actor: Self.selfSession) }
    }

    public func setLocal(_ session: SessionID, _ v: LocalUserSettings) {
        var cur = local[session] ?? LocalUserSettings()
        if let x = v.volume { cur.volume = x }
        if let x = v.muted { cur.muted = x }
        local[session] = cur
    }

    // MARK: - Test and scenario helpers (not part of Engine)

    /// Current fake users.
    public var snapshotUsers: [User] { userMap.values.sorted { $0.session < $1.session } }

    /// Emit an arbitrary server event.
    public func inject(_ e: ServerEvent) { emitEvent(e) }

    /// Simulate a remote user starting/stopping to talk.
    public func setTalking(_ session: SessionID, _ on: Bool, context: VoiceContext = .normal) {
        if on == talkingSet.contains(session) { return }
        if on { talkingSet.insert(session) } else { talkingSet.remove(session) }
        hub.emit(.talking(session: session, on: on, context: context))
    }

    /// Simulate a lost session: reconnecting for `ms` (or until retryNow), then a fresh snapshot.
    public func simulateReconnect(
        ms: Double = 3000, lastError: ClientError = ClientError(code: .closed, message: "The connection timed out.", retriable: true)
    ) {
        guard case .connected = status else { return }
        let name = userMap[Self.selfSession]?.name ?? "guest"
        let channel = userMap[Self.selfSession]?.channel
        clearTimers()
        cameraReconnecting()
        for s in talkingSet { setTalking(s, false) }
        setStatus(.reconnecting(attempt: 1, retryAt: scheduler.now() + ms, lastError: lastError))
        pendingRetry = { [weak self] in
            guard let self else { return }
            self.pendingRetry = nil
            self.setStatus(.connecting(attempt: 2))
            self.later(self.options.phaseDelayMs) { self.sync(name: name, lastChannel: channel) }
        }
        later(ms) { self.pendingRetry?() }
    }

    // MARK: - internals

    private func validateJoin(_ name: String) -> ClientError? {
        if name.isEmpty { return ClientError(code: .nameInvalid, message: "Pick a name.", retriable: false, field: .name) }
        if options.enforceUniqueNames, Self.users(selfName: name).dropFirst().contains(where: { $0.name.lowercased() == name.lowercased() }) {
            return ClientError(code: .nameTaken, message: "That name is already in use.", retriable: false, field: .name)
        }
        return nil
    }

    private func sync(name: String, lastChannel: ChannelID?) {
        channelMap = Dictionary(uniqueKeysWithValues: Self.channels().map { ($0.id, $0) })
        userMap = Dictionary(uniqueKeysWithValues: (Self.users(selfName: name) + Self.cameraUsers(options.extraCameras)).map { ($0.session, $0) })
        registered = [
            RegisteredUser(userId: 1, name: "Alice", lastChannel: 1, keyCount: 2),
            RegisteredUser(userId: 2, name: "Carol", lastSeen: scheduler.now() - 86_400_000, lastChannel: 2, keyCount: 1),
        ]
        bans = [Ban(address: "203.0.113.7", maskBits: 32, name: "spammer", reason: "spam", start: scheduler.now() - 3_600_000, bannedBy: "Alice")]
        version = 1
        emitEvent(.sync(SyncSnapshot(
            session: Self.selfSession, welcomeText: welcomeText, rootPermissions: permsFor(rootChannel), config: serverConfig,
            channels: Self.channels().compactMap { channelMap[$0.id] }, users: snapshotUsers, version: version)))
        setStatus(.connected(session: Self.selfSession))
        if micStatus.state != .open { openMic() }
        if let lc = lastChannel, lc != 1, channelMap[lc]?.canEnter == true {
            userDelta(UserDelta(session: Self.selfSession, channel: lc), actor: Self.selfSession)
        }
        if transmit.selfMute == true || transmit.selfDeaf == true {
            var d = UserDelta(session: Self.selfSession)
            if transmit.selfMute == true { d.selfMute = true }
            if transmit.selfDeaf == true { d.selfDeaf = true }
            userDelta(d, actor: Self.selfSession)
        }
        emitStats(open: false, db: -58)
        cameraSynced()
        if options.script { tick() }
    }

    /// One step of the ambient script, every 700 ms.
    private func tick() {
        later(700) {
            guard case .connected = self.status else { return }
            let step = self.scriptStep
            self.scriptStep += 1
            let talkers: [SessionID] = [2, 4, 3]
            let who = talkers[step % talkers.count]
            if self.userMap[who] != nil { self.setTalking(who, !self.talkingSet.contains(who)) }
            if step == 6 {
                let s = self.nextSession
                self.nextSession += 1
                let u = Self.user(s, "Eve", 1)
                self.userMap[s] = u
                self.version += 1
                self.emitEvent(.userState(UserDelta(full: u), actor: 0, version: self.version))
            }
            if step == 9 {
                self.emitEvent(.text(TextMessage(actor: 2, channels: [1], message: "hey, can you hear me?")))
            }
            if step == 20, let eve = self.userMap.values.first(where: { $0.name == "Eve" }) {
                self.removeUser(eve.session, reason: .left, actor: 0, message: "")
            }
            let open = self.gate.mode == .vad ? step % 4 < 2 : self.transmit.pttDown == true
            let db: Double = open ? -22 - Double(step % 3) : -58
            if open && self.transmit.selfMute != true { self.framesEncoded += 35 }
            self.emitStats(open: open, db: db)
            self.tick()
        }
    }

    private func emitStats(open: Bool, db: Double) {
        hub.emit(.level(LevelEvent(db: db, open: open, thresholdDb: capture.auto ? -44 : gate.thresholdDb, gainDb: capture.gainDb)))
        var speakers: [SessionID: SpeakerStats] = [:]
        for s in talkingSet {
            speakers[s] = SpeakerStats(framesDecoded: 50 * scriptStep, lost: 1, concealedMs: 20, bufferedMs: 60, targetMs: 60)
        }
        hub.emit(.stats(EngineStats(
            transport: path, connected: true, rttMs: 18, voiceRttMs: 17, datagramsSent: framesEncoded,
            datagramsRecv: 50 * scriptStep, framesEncoded: framesEncoded, gateOpen: open, inputDb: db, speakers: speakers,
            e2eePeersVerified: userMap.values.filter { !$0.bridged && $0.session != Self.selfSession }.count)))
    }

    /// Your permissions in a channel: you start with everything (the fake
    /// makes you an admin so the whole UI can be exercised), and only ACLs
    /// saved with aclSet change that.
    func permsFor(_ ch: ChannelID) -> UInt32 {
        var chain: [ChannelID] = []
        var c: ChannelID? = ch
        while let cur = c {
            if chain.contains(cur) { break }
            chain.insert(cur, at: 0)
            c = channelMap[cur]?.parent
        }
        if chain.first != rootChannel { chain.insert(rootChannel, at: 0) }
        var mask = Perm.all
        for c in chain {
            guard let acl = acls[c] else { continue }
            if !acl.inheritAcls { mask = Perm.defaults }
            for e in acl.acls where !e.inherited && (c == ch ? e.applyHere : e.applySubs) && aclMatches(e, c) {
                mask = (mask | e.grant) & ~e.deny
            }
        }
        return mask
    }

    private func aclMatches(_ e: AclEntry, _ ch: ChannelID) -> Bool {
        guard let me = userMap[Self.selfSession] else { return false }
        if let uid = e.userId { return uid == me.userId }
        var g = e.group ?? ""
        let negate = g.hasPrefix("!")
        if negate { g.removeFirst() }
        if g.hasPrefix("~") { g.removeFirst() }
        let hit: Bool
        switch g {
        case "all": hit = true
        case "auth": hit = me.userId != nil
        case "in": hit = me.channel == ch
        case "out": hit = me.channel != ch
        default:
            if g.hasPrefix("$") {
                hit = me.fingerprint == String(g.dropFirst())
            } else if g.hasPrefix("#") {
                hit = tokens.contains(String(g.dropFirst()))
            } else {
                var found = false
                var c: ChannelID? = ch
                while let cur = c {
                    let grp = (acls[cur] ?? defaultAcl(cur)).groups.first { $0.name == g }
                    if let uid = me.userId, grp?.add.contains(uid) == true {
                        found = true
                        break
                    }
                    if cur == rootChannel { break }
                    c = channelMap[cur]?.parent
                }
                hit = found
            }
        }
        return negate ? !hit : hit
    }

    private func defaultAcl(_ ch: ChannelID) -> AclState {
        let isRoot = ch == rootChannel
        return AclState(
            channel: ch, inheritAcls: !isRoot,
            groups: [Group(name: "admin", inherited: !isRoot, add: isRoot ? [1] : [], inheritedMembers: isRoot ? [] : [1])],
            acls: [
                AclEntry(inherited: !isRoot, group: "admin", grant: Perm.all),
                AclEntry(inherited: !isRoot, group: "auth", grant: Perm.makeChannel | Perm.linkChannel),
            ])
    }

    func userDelta(_ delta: UserDelta, actor: SessionID) {
        guard var u = userMap[delta.session] else { return }
        var d = delta
        let moved = d.channel != nil && d.channel != u.channel
        // A share ends with a channel move, as on the server; so does a camera.
        if moved && u.screenShare != nil && d.screenShare == nil { d.screenShare = .some(nil) }
        if moved && u.camera != nil && d.camera == nil {
            d.camera = .some(nil)
            if d.session == Self.selfSession { cameraEndedByServer("The server turned your camera off.") }
        }
        u = Reducer.applyUserDelta(u, d)
        userMap[d.session] = u
        version += 1
        emitEvent(.userState(d, actor: actor, version: version))
        if moved || d.camera != nil { pumpCameras() }
    }

    private func removeUser(_ session: SessionID, reason: RemoveReason, actor: SessionID, message: String) {
        userMap[session] = nil
        setTalking(session, false)
        version += 1
        emitEvent(.userRemoved(session, reason: reason, actor: actor, message: message, version: version))
        pumpCameras()
    }

    private func removeChannel(_ id: ChannelID, parent: ChannelID, actor: SessionID) {
        for child in channelMap.values.filter({ $0.parent == id }) { removeChannel(child.id, parent: parent, actor: actor) }
        for u in userMap.values where u.channel == id { userDelta(UserDelta(session: u.session, channel: parent), actor: actor) }
        for k in channelMap.keys { channelMap[k]?.links.removeAll { $0 == id } }
        channelMap[id] = nil
        version += 1
        emitEvent(.channelRemoved(id, actor: actor, version: version))
    }

    private func link(_ a: ChannelID, _ b: ChannelID, on: Bool) {
        guard channelMap[a] != nil, channelMap[b] != nil else { return }
        if on {
            if !channelMap[a]!.links.contains(b) { channelMap[a]!.links.append(b) }
            if !channelMap[b]!.links.contains(a) { channelMap[b]!.links.append(a) }
        } else {
            channelMap[a]!.links.removeAll { $0 == b }
            channelMap[b]!.links.removeAll { $0 == a }
        }
    }

    private func isDescendant(_ id: ChannelID, of ancestor: ChannelID) -> Bool {
        Tree.ancestors(channelMap, id).contains(ancestor)
    }

    private func setStatus(_ s: ConnectionStatus) {
        status = s
        hub.emit(.status(s))
    }

    private func emitEvent(_ e: ServerEvent) { hub.emit(.server(e)) }

    func later(_ ms: Double, _ f: @escaping @MainActor () -> Void) {
        final class Box { var handle = -1 }
        let box = Box()
        box.handle = scheduler.after(ms) { [weak self] in
            self?.timers.remove(box.handle)
            f()
        }
        timers.insert(box.handle)
    }

    private func clearTimers() {
        for t in timers { scheduler.cancel(t) }
        timers.removeAll()
    }
}
