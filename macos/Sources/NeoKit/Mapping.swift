// neo.proto -> the app's types: ServerMessage -> ServerEvent. A port of the
// server half of web/src/engine/mapping.ts, plus the snapshot assembly that
// the web's net/session.ts does while syncing (here Go forwards every
// ServerMessage, so Swift collects the snapshot itself: SyncAssembler).

import Foundation
import NeoProto

/// Ban and stats addresses: 4 or 16 bytes <-> text.
public enum AddressText {
    /// 4 or 16 address bytes -> text; IPv4-mapped IPv6 prints as IPv4.
    public static func text(_ b: Data) -> String? {
        let a = [UInt8](b)
        if a.count == 4 { return a.map(String.init).joined(separator: ".") }
        guard a.count == 16 else { return nil }
        if a[0..<10].allSatisfy({ $0 == 0 }) && a[10] == 0xff && a[11] == 0xff {
            return a[12...].map(String.init).joined(separator: ".")
        }
        var groups: [Int] = []
        for i in stride(from: 0, to: 16, by: 2) { groups.append(Int(a[i]) << 8 | Int(a[i + 1])) }
        // Compress the longest run of zero groups (RFC 5952).
        var best = -1
        var bestLen = 0
        var i = 0
        while i < 8 {
            if groups[i] != 0 {
                i += 1
                continue
            }
            var j = i
            while j < 8 && groups[j] == 0 { j += 1 }
            if j - i > bestLen && j - i > 1 {
                best = i
                bestLen = j - i
            }
            i = j
        }
        let hex = groups.map { String($0, radix: 16) }
        if best < 0 { return hex.joined(separator: ":") }
        return hex[0..<best].joined(separator: ":") + "::" + hex[(best + bestLen)...].joined(separator: ":")
    }

    /// Text -> 4 or 16 bytes; empty for anything unparsable.
    public static func bytes(_ s: String?) -> Data {
        guard let s, !s.isEmpty else { return Data() }
        let v4 = s.split(separator: ".", omittingEmptySubsequences: false)
        if v4.count == 4, v4.allSatisfy({ (1...3).contains($0.count) && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }) {
            let parts = v4.compactMap { Int($0) }
            return parts.count == 4 && parts.allSatisfy({ $0 <= 255 }) ? Data(parts.map(UInt8.init)) : Data()
        }
        guard s.contains(":") else { return Data() }
        var head = Substring(s)
        var tail = Substring("")
        let dbl = s.range(of: "::")
        if let dbl {
            head = s[s.startIndex..<dbl.lowerBound]
            tail = s[dbl.upperBound...]
        }
        func parse(_ p: Substring) -> [Substring] { p.isEmpty ? [] : p.split(separator: ":", omittingEmptySubsequences: false) }
        let h = parse(head)
        let t = parse(tail)
        let fill = 8 - h.count - t.count
        if fill < 0 || (dbl == nil && fill != 0) { return Data() }
        let groups = h + Array(repeating: Substring("0"), count: fill) + t
        var out = Data(count: 16)
        for (i, g) in groups.enumerated() {
            guard (1...4).contains(g.count), let n = UInt16(g, radix: 16) else { return Data() }
            out[i * 2] = UInt8(n >> 8)
            out[i * 2 + 1] = UInt8(n & 0xff)
        }
        return out
    }
}

public enum Mapping {
    static func msFromUnix(_ s: Int64) -> Double { Double(s) * 1000 }

    static func nonEmpty(_ d: Data) -> Data? { d.isEmpty ? nil : d }

    public static func serverConfig(_ c: Neo_V1_ServerConfig) -> ServerConfig {
        var o = ServerConfig()
        o.serverName = c.serverName
        o.maxBandwidth = c.maxBandwidth
        o.maxUsers = c.maxUsers
        o.textMessageLength = c.textMessageLength
        o.maxAttachmentBytes = c.maxAttachmentBytes
        o.maxAvatarBytes = c.maxAvatarBytes
        o.maxCommentLength = c.maxCommentLength
        o.inlineTextThreshold = c.inlineTextThreshold
        o.allowRecording = c.allowRecording
        o.suggestPositional = c.suggestPositional
        o.suggestPushToTalk = c.suggestPushToTalk
        o.messageLimit = c.messageLimit
        o.messageBurst = c.messageBurst
        o.pluginMessageLimit = c.pluginMessageLimit
        o.pluginMessageBurst = c.pluginMessageBurst
        o.maxVoiceDatagram = c.maxVoiceDatagram
        o.channelNestingLimit = c.channelNestingLimit
        o.maxListenersPerUser = c.maxListenersPerUser
        o.registeredOnly = c.registeredOnly
        if c.hasScreenShare {
            let s = c.screenShare
            o.screenShare.enabled = s.enabled
            o.screenShare.maxWidth = s.maxWidth
            o.screenShare.maxHeight = s.maxHeight
            o.screenShare.maxFps = s.maxFps
            o.screenShare.maxBitrate = s.maxBitrate
            o.screenShare.maxFrameBytes = s.maxFrameBytes
            o.screenShare.maxAudioBitrate = s.maxAudioBitrate
            o.screenShare.maxSharesPerChannel = s.maxSharesPerChannel
            o.screenShare.transcode = s.transcode
        }
        if c.hasCamera {
            let cam = c.camera
            o.camera.enabled = cam.enabled
            o.camera.maxWidth = cam.maxWidth
            o.camera.maxHeight = cam.maxHeight
            o.camera.maxFps = cam.maxFps
            o.camera.maxBitrate = cam.maxBitrate
            o.camera.maxFrameBytes = cam.maxFrameBytes
            o.camera.maxCamerasPerChannel = cam.maxCamerasPerChannel
            o.camera.transcode = cam.transcode
        }
        return o
    }

    /// UserState.camera: share_id 0 means the camera ended.
    public static func cameraInfo(_ c: Neo_V1_CameraInfo) -> CameraInfo? {
        if c.shareID == 0 { return nil }
        let layers =
            c.layers.isEmpty
            ? [ScreenShareLayer(width: c.width, height: c.height, bitrate: 0)]
            : c.layers.map { ScreenShareLayer(width: $0.width, height: $0.height, bitrate: $0.bitrate, transcoded: $0.transcoded) }
        return CameraInfo(
            shareId: c.shareID, codec: c.codec, width: c.width, height: c.height, framerate: c.framerate, layers: layers,
            temporalLayers: max(1, min(3, c.temporalLayers)))
    }

    /// UserState.screen_share: share_id 0 means the share ended.
    public static func screenShareInfo(_ s: Neo_V1_ScreenShareInfo) -> ScreenShareInfo? {
        if s.shareID == 0 { return nil }
        let layers =
            s.layers.isEmpty
            ? [ScreenShareLayer(width: s.width, height: s.height, bitrate: 0)]
            : s.layers.map { ScreenShareLayer(width: $0.width, height: $0.height, bitrate: $0.bitrate, transcoded: $0.transcoded) }
        return ScreenShareInfo(
            shareId: s.shareID, codec: s.codec, width: s.width, height: s.height, framerate: s.framerate,
            hasAudio: s.hasAudio_p, audioChannels: s.audioChannels, layers: layers,
            temporalLayers: max(1, min(3, s.temporalLayers)))
    }

    /// A ChannelState delta: only the fields present on the wire.
    public static func channelDelta(_ c: Neo_V1_ChannelState) -> ChannelDelta {
        var d = ChannelDelta(id: c.channelID)
        if c.hasParent { d.parent = c.parent }
        if c.hasName { d.name = c.name }
        if c.hasDescription_p { d.description = c.description_p }
        if c.hasDescriptionHash { d.descriptionHash = c.descriptionHash }
        if c.hasPosition { d.position = c.position }
        if c.hasTemporary { d.temporary = c.temporary }
        if c.hasMaxUsers { d.maxUsers = c.maxUsers }
        if !c.links.isEmpty { d.links = c.links }
        if !c.linksAdd.isEmpty { d.linksAdd = c.linksAdd }
        if !c.linksRemove.isEmpty { d.linksRemove = c.linksRemove }
        if c.hasEnterRestricted { d.enterRestricted = c.enterRestricted }
        if c.hasCanEnter { d.canEnter = c.canEnter }
        return d
    }

    /// A complete Channel from a snapshot ChannelState (missing fields defaulted).
    public static func channelFull(_ c: Neo_V1_ChannelState) -> Channel {
        Channel(
            id: c.channelID,
            parent: c.channelID == rootChannel ? nil : (c.hasParent ? c.parent : rootChannel),
            name: c.hasName ? c.name : "",
            description: c.hasDescription_p && !c.description_p.isEmpty ? c.description_p : nil,
            descriptionHash: nonEmpty(c.descriptionHash),
            position: c.hasPosition ? c.position : 0,
            temporary: c.hasTemporary ? c.temporary : false,
            maxUsers: c.hasMaxUsers ? c.maxUsers : 0,
            links: c.links,
            canEnter: c.hasCanEnter ? c.canEnter : true,
            enterRestricted: c.hasEnterRestricted ? c.enterRestricted : false)
    }

    /// A UserState delta: only the fields present on the wire.
    public static func userDelta(_ u: Neo_V1_UserState) -> UserDelta {
        var d = UserDelta(session: u.session)
        if u.hasUserID { d.userId = u.userID }
        if u.hasName { d.name = u.name }
        if u.hasChannelID { d.channel = u.channelID }
        if u.hasMute { d.mute = u.mute }
        if u.hasDeaf { d.deaf = u.deaf }
        if u.hasSuppress { d.suppress = u.suppress }
        if u.hasSelfMute { d.selfMute = u.selfMute }
        if u.hasSelfDeaf { d.selfDeaf = u.selfDeaf }
        if u.hasPrioritySpeaker { d.prioritySpeaker = u.prioritySpeaker }
        if u.hasRecording { d.recording = u.recording }
        if u.hasScreenShare { d.screenShare = .some(screenShareInfo(u.screenShare)) }
        if u.hasComment { d.comment = u.comment }
        if u.hasCommentHash { d.commentHash = u.commentHash }
        if u.hasAvatarHash { d.avatarHash = u.avatarHash }
        if u.hasFingerprint { d.fingerprint = u.fingerprint }
        // Set on the join (never in a later delta); only true is kept.
        if u.bridged { d.bridged = true }
        if !u.listening.isEmpty { d.listening = u.listening }
        if !u.listeningAdd.isEmpty { d.listeningAdd = u.listeningAdd }
        if !u.listeningRemove.isEmpty { d.listeningRemove = u.listeningRemove }
        if !u.listeningVolume.isEmpty { d.listeningVolume = u.listeningVolume }
        if u.hasPluginIdentity { d.pluginIdentity = u.pluginIdentity }
        if u.hasCamera { d.camera = .some(cameraInfo(u.camera)) }
        return d
    }

    /// A complete User from a snapshot UserState (missing fields defaulted).
    public static func userFull(_ u: Neo_V1_UserState) -> User {
        User(
            session: u.session,
            userId: u.hasUserID ? u.userID : nil,
            name: u.hasName ? u.name : "",
            channel: u.hasChannelID ? u.channelID : rootChannel,
            mute: u.mute, deaf: u.deaf, suppress: u.suppress, selfMute: u.selfMute, selfDeaf: u.selfDeaf,
            prioritySpeaker: u.prioritySpeaker, recording: u.recording,
            screenShare: u.hasScreenShare ? screenShareInfo(u.screenShare) : nil,
            comment: u.hasComment && !u.comment.isEmpty ? u.comment : nil,
            commentHash: nonEmpty(u.commentHash),
            avatarHash: nonEmpty(u.avatarHash),
            fingerprint: u.hasFingerprint ? u.fingerprint : nil,
            bridged: u.bridged,
            listening: u.listening,
            listeningVolume: u.listeningVolume.isEmpty ? nil : u.listeningVolume,
            pluginIdentity: u.hasPluginIdentity && !u.pluginIdentity.isEmpty ? u.pluginIdentity : nil,
            camera: u.hasCamera ? cameraInfo(u.camera) : nil)
    }

    public static func textMessage(_ t: Neo_V1_TextMessage) -> TextMessage {
        TextMessage(
            actor: t.actor, sessions: t.sessions, channels: t.channelIds, trees: t.treeIds, message: t.message,
            attachments: t.attachments)
    }

    public static func group(_ g: Neo_V1_Group) -> Group {
        Group(
            name: g.name, inherited: g.inherited, inherit: g.inherit, inheritable: g.inheritable, add: g.add,
            remove: g.remove, inheritedMembers: g.inheritedMembers)
    }

    public static func aclEntry(_ a: Neo_V1_AclEntry) -> AclEntry {
        AclEntry(
            applyHere: a.applyHere, applySubs: a.applySubs, inherited: a.inherited,
            userId: a.hasUserID ? a.userID : nil, group: a.hasGroup ? a.group : nil,
            grant: CommandMapping.permFromWire(a.grant), deny: CommandMapping.permFromWire(a.deny))
    }

    public static func aclState(_ a: Neo_V1_AclState) -> AclState {
        AclState(channel: a.channelID, inheritAcls: a.inheritAcls, groups: a.groups.map(group), acls: a.acls.map(aclEntry))
    }

    public static func ban(_ b: Neo_V1_Ban) -> Ban {
        Ban(
            address: AddressText.text(b.address), maskBits: b.maskBits,
            fingerprint: b.fingerprint.isEmpty ? nil : b.fingerprint, name: b.name, reason: b.reason,
            start: msFromUnix(b.startUnix), durationS: b.durationS, bannedBy: b.bannedBy.isEmpty ? nil : b.bannedBy)
    }

    public static func registeredUser(_ e: Neo_V1_UserList.Entry) -> RegisteredUser {
        RegisteredUser(
            userId: e.userID, name: e.name, lastSeen: e.lastSeenUnix != 0 ? msFromUnix(e.lastSeenUnix) : nil,
            lastChannel: e.lastChannel, keyCount: e.keyCount)
    }

    public static func sessionTransport(_ t: Neo_V1_SessionTransport) -> SessionTransport? {
        switch t {
        case .quic: .quic
        case .relay: .relay
        case .classic: .classic
        default: nil
        }
    }

    public static func userStats(_ s: Neo_V1_UserStats) -> UserStats {
        UserStats(
            session: s.session, fingerprint: s.fingerprint, clientName: s.clientName, clientVersion: s.clientVersion,
            os: s.os, address: AddressText.text(s.address), onlineSecs: s.onlineSecs, idleSecs: s.idleSecs,
            bandwidth: s.bandwidth,
            fromClient: s.hasFromClient
                ? PingStats(
                    dgramRecv: s.fromClient.dgramRecv, dgramLost: s.fromClient.dgramLost,
                    dgramLate: s.fromClient.dgramLate, dgramReordered: s.fromClient.dgramReordered,
                    rttMs: s.fromClient.rttMs, rttVarMs: s.fromClient.rttVarMs) : nil,
            fromServer: s.hasFromServer
                ? UserStats.FromServer(
                    dgramRecv: s.fromServer.dgramRecv, dgramLost: s.fromServer.dgramLost,
                    quicRttUs: s.fromServer.quicRttUs) : nil,
            registered: s.registered, transport: sessionTransport(s.transport))
    }

    /// A ServerMessage after the snapshot as a ServerEvent; nil for the
    /// core's own traffic (handshake, Pong, Result, ServerSync) and replies
    /// that are not events (ServerStatus).
    public static func serverEvent(_ m: Neo_V1_ServerMessage) -> ServerEvent? {
        let version = m.stateVersion
        switch m.msg {
        case .serverConfig(let c)?:
            return .config(serverConfig(c), welcomeText: c.hasWelcomeText ? c.welcomeText : nil, actor: c.actor != 0 ? c.actor : nil)
        case .channelState(let c)?:
            return .channelState(channelDelta(c), actor: c.actor, version: version)
        case .channelRemoved(let c)?:
            return .channelRemoved(c.channelID, actor: c.actor, version: version)
        case .userState(let u)?:
            return .userState(userDelta(u), actor: u.actor, version: version)
        case .userRemoved(let u)?:
            return .userRemoved(u.session, reason: RemoveReason(wire: u.reason.rawValue), actor: u.actor, message: u.message, version: version)
        case .text(let t)?:
            return .text(textMessage(t))
        case .permission(let p)?:
            return .permission(channel: p.channelID, permissions: CommandMapping.permFromWire(p.permissions), flush: p.flush)
        case .acl(let a)?:
            return .acl(aclState(a))
        case .queryUsers(let q)?:
            return .queryUsers(ids: q.ids, names: q.names)
        case .banList(let b)?:
            return .banList(b.bans.map(ban))
        case .userList(let u)?:
            return .userList(u.users.map(registeredUser))
        case .userStats(let s)?:
            return .userStats(userStats(s))
        case .pluginData(let p)?:
            return .pluginData(PluginData(sender: p.sender, dataId: p.dataID, data: p.data))
        case .keyLinkCode(let k)?:
            return .keyLinkCode(KeyLinkCode(code: k.code, expiresAt: msFromUnix(k.expiresUnix)))
        case .keys(let k)?:
            return .keys(k.fingerprints)
        case .screenShareStarted(let s)?:
            return .screenShareStarted(shareId: s.shareID)
        case .keyframeRequest(let k)?:
            return .keyframeRequest(shareId: k.shareID, layer: k.layer)
        default:
            return nil
        }
    }
}

/// Builds the 'sync' event from the messages of a connection's sync phase
/// (ServerConfig, ChannelState..., UserState..., ServerSync), then maps the
/// rest one by one. Phase 2's LiveEngine feeds it every forwarded
/// ServerMessage and calls reset() when a new connection attempt starts.
public struct SyncAssembler: Sendable {
    private var config: Neo_V1_ServerConfig?
    private var channels: [Neo_V1_ChannelState] = []
    private var users: [Neo_V1_UserState] = []
    private var held: [Neo_V1_ServerMessage] = []
    public private(set) var synced = false

    public init() {}

    /// A new connection attempt: forget any partial snapshot.
    public mutating func reset() {
        self = SyncAssembler()
    }

    /// The events this message produces: none while the snapshot is being
    /// collected, the sync (plus anything held meanwhile) when ServerSync
    /// arrives, then one event per message.
    public mutating func feed(_ m: Neo_V1_ServerMessage) -> [ServerEvent] {
        if synced { return Mapping.serverEvent(m).map { [$0] } ?? [] }
        switch m.msg {
        case .serverConfig(let c)?: config = c
        case .channelState(let c)?: channels.append(c)
        case .userState(let u)?: users.append(u)
        case .serverSync(let s)?:
            let snap = SyncSnapshot(
                session: s.session, welcomeText: s.welcomeText,
                rootPermissions: CommandMapping.permFromWire(s.rootPermissions),
                config: config.map(Mapping.serverConfig) ?? ServerConfig(),
                channels: channels.map(Mapping.channelFull), users: users.map(Mapping.userFull),
                version: m.stateVersion)
            synced = true
            let rest = held.compactMap(Mapping.serverEvent)
            config = nil
            channels = []
            users = []
            held = []
            return [.sync(snap)] + rest
        default: held.append(m)
        }
        return []
    }
}
