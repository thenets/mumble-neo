// Plain application types: what the UI renders and the engine produces.
// A port of web/src/contracts/domain.ts. Nothing here touches the generated
// protobuf code; Mapping.swift is the only bridge between these types and
// neo.proto.
//
// Conventions (as on the web): ids are UInt32 (the wire's uint32); the root
// channel is `rootChannel`; permission masks are UInt32 (every Mumble bit
// fits); hashes are raw SHA-256 bytes; times are milliseconds since the epoch.

import Foundation

public typealias SessionID = UInt32
public typealias ChannelID = UInt32
public typealias UserID = UInt32

/// The root channel always exists and has no parent.
public let rootChannel: ChannelID = 0

public struct Vec3: Equatable, Hashable, Sendable {
    public var x: Float
    public var y: Float
    public var z: Float
    public init(x: Float, y: Float, z: Float) {
        self.x = x
        self.y = y
        self.z = z
    }
}

/// Why a recipient hears a voice frame (the s->c datagram context byte).
public enum VoiceContext: String, Equatable, Hashable, Sendable {
    case normal, shout, whisper, listen, loopback
}

public struct Channel: Equatable, Hashable, Sendable, Identifiable {
    public var id: ChannelID
    /// nil only for the root channel.
    public var parent: ChannelID?
    public var name: String
    /// Inline description; nil when only descriptionHash is known.
    public var description: String?
    /// Blob hash of a long description.
    public var descriptionHash: Data?
    public var position: Int32
    public var temporary: Bool
    /// 0 = unlimited.
    public var maxUsers: UInt32
    public var links: [ChannelID]
    /// Whether you may enter it (computed by the server for you).
    public var canEnter: Bool
    /// Whether some ACL restricts entering it.
    public var enterRestricted: Bool

    public init(
        id: ChannelID, parent: ChannelID?, name: String, description: String? = nil, descriptionHash: Data? = nil,
        position: Int32 = 0, temporary: Bool = false, maxUsers: UInt32 = 0, links: [ChannelID] = [],
        canEnter: Bool = true, enterRestricted: Bool = false
    ) {
        self.id = id
        self.parent = parent
        self.name = name
        self.description = description
        self.descriptionHash = descriptionHash
        self.position = position
        self.temporary = temporary
        self.maxUsers = maxUsers
        self.links = links
        self.canEnter = canEnter
        self.enterRestricted = enterRestricted
    }
}

/// One encoding of a share (neo.proto ScreenShareLayer).
public struct ScreenShareLayer: Equatable, Hashable, Sendable {
    public var width: UInt32
    public var height: UInt32
    public var bitrate: UInt32
    public var transcoded: Bool
    public init(width: UInt32, height: UInt32, bitrate: UInt32, transcoded: Bool = false) {
        self.width = width
        self.height = height
        self.bitrate = bitrate
        self.transcoded = transcoded
    }
}

/// A live screen share (neo.proto ScreenShareInfo). Watching is a later
/// milestone; M1 shows that someone shares.
public struct ScreenShareInfo: Equatable, Hashable, Sendable {
    public var shareId: UInt32
    public var codec: String
    public var width: UInt32
    public var height: UInt32
    public var framerate: UInt32
    public var hasAudio: Bool
    public var audioChannels: UInt32
    public var layers: [ScreenShareLayer]
    public var temporalLayers: UInt32
    public init(
        shareId: UInt32, codec: String, width: UInt32, height: UInt32, framerate: UInt32, hasAudio: Bool,
        audioChannels: UInt32, layers: [ScreenShareLayer], temporalLayers: UInt32
    ) {
        self.shareId = shareId
        self.codec = codec
        self.width = width
        self.height = height
        self.framerate = framerate
        self.hasAudio = hasAudio
        self.audioChannels = audioChannels
        self.layers = layers
        self.temporalLayers = temporalLayers
    }
}

/// A live camera (neo.proto CameraInfo): a second video next to a screen
/// share, the same pipeline without audio (docs/protocol.md section 12).
public struct CameraInfo: Equatable, Hashable, Sendable {
    public var shareId: UInt32
    /// vp09.00.<level>.08.
    public var codec: String
    /// Coded size of layer 0.
    public var width: UInt32
    public var height: UInt32
    /// Declared frame rate of the full stream (all temporal layers).
    public var framerate: UInt32
    /// The sender's layers, then the server's transcoded one, if any. Never empty.
    public var layers: [ScreenShareLayer]
    /// Temporal layers of the sender's layers (1...3).
    public var temporalLayers: UInt32
    public init(shareId: UInt32, codec: String, width: UInt32, height: UInt32, framerate: UInt32, layers: [ScreenShareLayer], temporalLayers: UInt32) {
        self.shareId = shareId
        self.codec = codec
        self.width = width
        self.height = height
        self.framerate = framerate
        self.layers = layers
        self.temporalLayers = temporalLayers
    }
}

public struct User: Equatable, Hashable, Sendable, Identifiable {
    public var session: SessionID
    /// Registered user id; nil when unregistered.
    public var userId: UserID?
    public var name: String
    public var channel: ChannelID
    /// Server-muted by an admin.
    public var mute: Bool
    /// Server-deafened by an admin.
    public var deaf: Bool
    /// No Speak permission in the current channel.
    public var suppress: Bool
    public var selfMute: Bool
    public var selfDeaf: Bool
    public var prioritySpeaker: Bool
    public var recording: Bool
    /// The user's live screen share; nil when not sharing.
    public var screenShare: ScreenShareInfo?
    public var comment: String?
    public var commentHash: Data?
    public var avatarHash: Data?
    /// Lowercase hex SHA-256 of the identity SPKI.
    public var fingerprint: String?
    /// A classic Mumble client behind the server's bridge: not end-to-end
    /// encrypted (docs/e2ee.md section 1).
    public var bridged: Bool
    /// Channels this user listens to.
    public var listening: [ChannelID]
    /// Per-channel listener volume (only known for yourself).
    public var listeningVolume: [ChannelID: Float]?
    public var pluginIdentity: String?
    /// The user's live camera; nil when off (docs/protocol.md section 12).
    public var camera: CameraInfo?

    public var id: SessionID { session }

    public init(
        session: SessionID, userId: UserID? = nil, name: String, channel: ChannelID, mute: Bool = false,
        deaf: Bool = false, suppress: Bool = false, selfMute: Bool = false, selfDeaf: Bool = false,
        prioritySpeaker: Bool = false, recording: Bool = false, screenShare: ScreenShareInfo? = nil,
        comment: String? = nil, commentHash: Data? = nil, avatarHash: Data? = nil, fingerprint: String? = nil,
        bridged: Bool = false, listening: [ChannelID] = [], listeningVolume: [ChannelID: Float]? = nil,
        pluginIdentity: String? = nil, camera: CameraInfo? = nil
    ) {
        self.session = session
        self.userId = userId
        self.name = name
        self.channel = channel
        self.mute = mute
        self.deaf = deaf
        self.suppress = suppress
        self.selfMute = selfMute
        self.selfDeaf = selfDeaf
        self.prioritySpeaker = prioritySpeaker
        self.recording = recording
        self.screenShare = screenShare
        self.comment = comment
        self.commentHash = commentHash
        self.avatarHash = avatarHash
        self.fingerprint = fingerprint
        self.bridged = bridged
        self.listening = listening
        self.listeningVolume = listeningVolume
        self.pluginIdentity = pluginIdentity
        self.camera = camera
    }
}

/// A state delta for a channel: id plus only the fields that changed.
public struct ChannelDelta: Equatable, Sendable {
    public var id: ChannelID
    public var parent: ChannelID?
    public var name: String?
    public var description: String?
    public var descriptionHash: Data?
    public var position: Int32?
    public var temporary: Bool?
    public var maxUsers: UInt32?
    /// The complete link list (snapshot or full state).
    public var links: [ChannelID]?
    public var linksAdd: [ChannelID]?
    public var linksRemove: [ChannelID]?
    public var canEnter: Bool?
    public var enterRestricted: Bool?

    public init(
        id: ChannelID, parent: ChannelID? = nil, name: String? = nil, description: String? = nil,
        descriptionHash: Data? = nil, position: Int32? = nil, temporary: Bool? = nil, maxUsers: UInt32? = nil,
        links: [ChannelID]? = nil, linksAdd: [ChannelID]? = nil, linksRemove: [ChannelID]? = nil,
        canEnter: Bool? = nil, enterRestricted: Bool? = nil
    ) {
        self.id = id
        self.parent = parent
        self.name = name
        self.description = description
        self.descriptionHash = descriptionHash
        self.position = position
        self.temporary = temporary
        self.maxUsers = maxUsers
        self.links = links
        self.linksAdd = linksAdd
        self.linksRemove = linksRemove
        self.canEnter = canEnter
        self.enterRestricted = enterRestricted
    }

    /// The whole channel as a delta (a create carries every field).
    public init(full c: Channel) {
        self.init(
            id: c.id, parent: c.parent, name: c.name, description: c.description, descriptionHash: c.descriptionHash,
            position: c.position, temporary: c.temporary, maxUsers: c.maxUsers, links: c.links, canEnter: c.canEnter,
            enterRestricted: c.enterRestricted)
    }
}

/// A state delta for a user: session plus only the fields that changed.
/// `screenShare` and `camera` are doubly optional: .none = unchanged, .some(nil) = ended.
public struct UserDelta: Equatable, Sendable {
    public var session: SessionID
    public var userId: UserID?
    public var name: String?
    public var channel: ChannelID?
    public var mute: Bool?
    public var deaf: Bool?
    public var suppress: Bool?
    public var selfMute: Bool?
    public var selfDeaf: Bool?
    public var prioritySpeaker: Bool?
    public var recording: Bool?
    public var screenShare: ScreenShareInfo??
    public var comment: String?
    public var commentHash: Data?
    public var avatarHash: Data?
    public var fingerprint: String?
    public var bridged: Bool?
    public var listening: [ChannelID]?
    public var listeningAdd: [ChannelID]?
    public var listeningRemove: [ChannelID]?
    public var listeningVolume: [ChannelID: Float]?
    public var pluginIdentity: String?
    public var camera: CameraInfo??

    public init(
        session: SessionID, userId: UserID? = nil, name: String? = nil, channel: ChannelID? = nil, mute: Bool? = nil,
        deaf: Bool? = nil, suppress: Bool? = nil, selfMute: Bool? = nil, selfDeaf: Bool? = nil,
        prioritySpeaker: Bool? = nil, recording: Bool? = nil, screenShare: ScreenShareInfo?? = .none,
        comment: String? = nil, commentHash: Data? = nil, avatarHash: Data? = nil, fingerprint: String? = nil,
        bridged: Bool? = nil, listening: [ChannelID]? = nil, listeningAdd: [ChannelID]? = nil,
        listeningRemove: [ChannelID]? = nil, listeningVolume: [ChannelID: Float]? = nil, pluginIdentity: String? = nil,
        camera: CameraInfo?? = .none
    ) {
        self.session = session
        self.userId = userId
        self.name = name
        self.channel = channel
        self.mute = mute
        self.deaf = deaf
        self.suppress = suppress
        self.selfMute = selfMute
        self.selfDeaf = selfDeaf
        self.prioritySpeaker = prioritySpeaker
        self.recording = recording
        self.screenShare = screenShare
        self.comment = comment
        self.commentHash = commentHash
        self.avatarHash = avatarHash
        self.fingerprint = fingerprint
        self.bridged = bridged
        self.listening = listening
        self.listeningAdd = listeningAdd
        self.listeningRemove = listeningRemove
        self.listeningVolume = listeningVolume
        self.pluginIdentity = pluginIdentity
        self.camera = camera
    }

    /// The whole user as a delta (a join carries every field).
    public init(full u: User) {
        self.init(
            session: u.session, userId: u.userId, name: u.name, channel: u.channel, mute: u.mute, deaf: u.deaf,
            suppress: u.suppress, selfMute: u.selfMute, selfDeaf: u.selfDeaf, prioritySpeaker: u.prioritySpeaker,
            recording: u.recording, screenShare: .some(u.screenShare), comment: u.comment, commentHash: u.commentHash,
            avatarHash: u.avatarHash, fingerprint: u.fingerprint, bridged: u.bridged ? true : nil,
            listening: u.listening, listeningVolume: u.listeningVolume, pluginIdentity: u.pluginIdentity,
            camera: .some(u.camera))
    }
}

/// Server screen sharing limits (neo.proto ScreenShareConfig).
public struct ScreenShareConfig: Equatable, Hashable, Sendable {
    public var enabled = false
    public var maxWidth: UInt32 = 0
    public var maxHeight: UInt32 = 0
    public var maxFps: UInt32 = 0
    public var maxBitrate: UInt32 = 0
    public var maxFrameBytes: UInt32 = 0
    public var maxAudioBitrate: UInt32 = 0
    public var maxSharesPerChannel: UInt32 = 0
    public var transcode = false
    public init() {}
}

/// Server camera limits (neo.proto CameraConfig); absent = cameras off.
public struct CameraConfig: Equatable, Hashable, Sendable {
    public var enabled = false
    /// A camera's long side fits maxWidth and its short side maxHeight (either orientation).
    public var maxWidth: UInt32 = 0
    public var maxHeight: UInt32 = 0
    public var maxFps: UInt32 = 0
    /// Video bits per second per camera (all its layers).
    public var maxBitrate: UInt32 = 0
    public var maxFrameBytes: UInt32 = 0
    public var maxCamerasPerChannel: UInt32 = 0
    /// The server adds a transcoded low layer to cameras.
    public var transcode = false
    public init() {}
}

/// Server limits and suggestions (neo.proto ServerConfig).
public struct ServerConfig: Equatable, Hashable, Sendable {
    public var serverName = ""
    public var maxBandwidth: UInt32 = 0
    public var maxUsers: UInt32 = 0
    public var textMessageLength: UInt32 = 0
    public var maxAttachmentBytes: UInt32 = 0
    public var maxAvatarBytes: UInt32 = 0
    public var maxCommentLength: UInt32 = 0
    public var inlineTextThreshold: UInt32 = 0
    public var allowRecording = false
    public var suggestPositional = false
    public var suggestPushToTalk = false
    public var messageLimit: UInt32 = 0
    public var messageBurst: UInt32 = 0
    public var pluginMessageLimit: UInt32 = 0
    public var pluginMessageBurst: UInt32 = 0
    public var maxVoiceDatagram: UInt32 = 0
    public var channelNestingLimit: UInt32 = 0
    public var maxListenersPerUser: UInt32 = 0
    public var registeredOnly = false
    public var screenShare = ScreenShareConfig()
    public var camera = CameraConfig()
    public init() {}
}

public enum RemoveReason: String, Equatable, Sendable, CaseIterable {
    case left, kicked, banned, timeout, replaced, shutdown
    case slowConsumer = "slow-consumer"
    case protocolError = "protocol-error"

    /// neo.proto RemoveReason by number; unknown reads as left.
    public init(wire: Int) {
        let all = RemoveReason.allCases
        self = wire >= 0 && wire < all.count ? all[wire] : .left
    }
}

public struct TextMessage: Equatable, Sendable {
    /// Sender session (0 = the server).
    public var actor: SessionID
    public var sessions: [SessionID]
    public var channels: [ChannelID]
    public var trees: [ChannelID]
    /// Markdown subset.
    public var message: String
    public var attachments: [Data]
    public init(
        actor: SessionID, sessions: [SessionID] = [], channels: [ChannelID] = [], trees: [ChannelID] = [],
        message: String, attachments: [Data] = []
    ) {
        self.actor = actor
        self.sessions = sessions
        self.channels = channels
        self.trees = trees
        self.message = message
        self.attachments = attachments
    }
}

/// One rendered chat line (built by the app state from text events).
public struct ChatLine: Equatable, Sendable, Identifiable {
    public enum Scope: String, Equatable, Sendable { case channel, tree, direct, system }
    public var id: Int
    public var from: String
    public var fromSession: SessionID
    public var text: String
    public var scope: Scope
    public var targetId: UInt32?
    /// Ms since the epoch.
    public var at: Double
    public var attachments: [Data]
    /// A system line holding the server's welcome text.
    public var welcome: Bool
    /// A direct line's conversation: the other party's ChatPeer.key (their
    /// fingerprint), so the history survives the sessions a reconnect renumbers.
    public var peer: String?
    /// A line you sent: never unread, whatever session you have after a reconnect.
    public var outgoing: Bool

    public init(
        id: Int = 0, from: String, fromSession: SessionID, text: String, scope: Scope, targetId: UInt32? = nil,
        at: Double, attachments: [Data] = [], welcome: Bool = false, peer: String? = nil, outgoing: Bool = false
    ) {
        self.outgoing = outgoing
        self.id = id
        self.from = from
        self.fromSession = fromSession
        self.text = text
        self.scope = scope
        self.targetId = targetId
        self.at = at
        self.attachments = attachments
        self.welcome = welcome
        self.peer = peer
    }
}

// MARK: - Permissions (Mumble's bit values, docs/protocol.md section 8)

public enum Perm {
    public static let none: UInt32 = 0x0
    public static let write: UInt32 = 0x1
    public static let traverse: UInt32 = 0x2
    public static let enter: UInt32 = 0x4
    public static let speak: UInt32 = 0x8
    public static let muteDeafen: UInt32 = 0x10
    public static let move: UInt32 = 0x20
    public static let makeChannel: UInt32 = 0x40
    public static let linkChannel: UInt32 = 0x80
    public static let whisper: UInt32 = 0x100
    public static let textMessage: UInt32 = 0x200
    public static let makeTempChannel: UInt32 = 0x400
    public static let listen: UInt32 = 0x800
    public static let screenShare: UInt32 = 0x1000
    public static let camera: UInt32 = 0x2000
    public static let kick: UInt32 = 0x10000
    public static let ban: UInt32 = 0x20000
    public static let register: UInt32 = 0x40000
    public static let selfRegister: UInt32 = 0x80000
    public static let resetUserContent: UInt32 = 0x100000
    public static let cached: UInt32 = 0x8000000

    /// Evaluated in the root channel regardless of the channel asked about.
    public static let rootOnly: UInt32 = kick | ban | register | selfRegister | resetUserContent

    /// Everyone's permissions before any ACL applies.
    public static let defaults: UInt32 =
        traverse | enter | speak | whisper | textMessage | makeTempChannel | listen | screenShare | camera

    /// Every grantable bit (Cached excluded).
    public static let all: UInt32 =
        write | traverse | enter | speak | muteDeafen | move | makeChannel | linkChannel | whisper | textMessage
        | makeTempChannel | listen | screenShare | camera | rootOnly

    public static func has(_ mask: UInt32, _ perm: UInt32) -> Bool { mask & perm == perm }
}

// MARK: - ACLs, groups, moderation, registration

public struct Group: Equatable, Sendable {
    public var name: String
    public var inherited: Bool
    public var inherit: Bool
    public var inheritable: Bool
    public var add: [UserID]
    public var remove: [UserID]
    public var inheritedMembers: [UserID]
    public init(
        name: String, inherited: Bool = false, inherit: Bool = true, inheritable: Bool = true, add: [UserID] = [],
        remove: [UserID] = [], inheritedMembers: [UserID] = []
    ) {
        self.name = name
        self.inherited = inherited
        self.inherit = inherit
        self.inheritable = inheritable
        self.add = add
        self.remove = remove
        self.inheritedMembers = inheritedMembers
    }
}

/// Exactly one of userId / group is set.
public struct AclEntry: Equatable, Sendable {
    public var applyHere: Bool
    public var applySubs: Bool
    public var inherited: Bool
    public var userId: UserID?
    /// Group expression, e.g. "admin", "~in", "!#token", "$fingerprint".
    public var group: String?
    public var grant: UInt32
    public var deny: UInt32
    public init(
        applyHere: Bool = true, applySubs: Bool = true, inherited: Bool = false, userId: UserID? = nil,
        group: String? = nil, grant: UInt32 = 0, deny: UInt32 = 0
    ) {
        self.applyHere = applyHere
        self.applySubs = applySubs
        self.inherited = inherited
        self.userId = userId
        self.group = group
        self.grant = grant
        self.deny = deny
    }
}

public struct AclState: Equatable, Sendable {
    public var channel: ChannelID
    public var inheritAcls: Bool
    public var groups: [Group]
    public var acls: [AclEntry]
    public init(channel: ChannelID, inheritAcls: Bool, groups: [Group], acls: [AclEntry]) {
        self.channel = channel
        self.inheritAcls = inheritAcls
        self.groups = groups
        self.acls = acls
    }
}

public struct Ban: Equatable, Sendable {
    /// Textual IPv4/IPv6 address; nil = fingerprint-only ban.
    public var address: String?
    /// Prefix length for address (32 / 128 = one host).
    public var maskBits: UInt32
    public var fingerprint: String?
    public var name: String
    public var reason: String
    /// Ms since epoch.
    public var start: Double
    /// 0 = permanent.
    public var durationS: UInt32
    public var bannedBy: String?
    public init(
        address: String? = nil, maskBits: UInt32 = 0, fingerprint: String? = nil, name: String, reason: String,
        start: Double, durationS: UInt32 = 0, bannedBy: String? = nil
    ) {
        self.address = address
        self.maskBits = maskBits
        self.fingerprint = fingerprint
        self.name = name
        self.reason = reason
        self.start = start
        self.durationS = durationS
        self.bannedBy = bannedBy
    }
}

public struct RegisteredUser: Equatable, Sendable {
    public var userId: UserID
    public var name: String
    /// Ms since epoch; nil = never seen / online.
    public var lastSeen: Double?
    public var lastChannel: ChannelID
    public var keyCount: UInt32
    public init(userId: UserID, name: String, lastSeen: Double? = nil, lastChannel: ChannelID, keyCount: UInt32) {
        self.userId = userId
        self.name = name
        self.lastSeen = lastSeen
        self.lastChannel = lastChannel
        self.keyCount = keyCount
    }
}

public struct PingStats: Equatable, Sendable {
    public var dgramRecv: UInt32
    public var dgramLost: UInt32
    public var dgramLate: UInt32
    public var dgramReordered: UInt32
    public var rttMs: Float
    public var rttVarMs: Float
    public init(
        dgramRecv: UInt32, dgramLost: UInt32, dgramLate: UInt32, dgramReordered: UInt32, rttMs: Float, rttVarMs: Float
    ) {
        self.dgramRecv = dgramRecv
        self.dgramLost = dgramLost
        self.dgramLate = dgramLate
        self.dgramReordered = dgramReordered
        self.rttMs = rttMs
        self.rttVarMs = rttVarMs
    }
}

/// QUIC (WebTransport), the WebSocket relay, or a classic Mumble client through the bridge.
public enum SessionTransport: String, Equatable, Sendable {
    case quic, relay, classic
}

public struct UserStats: Equatable, Sendable {
    public struct FromServer: Equatable, Sendable {
        public var dgramRecv: UInt32
        public var dgramLost: UInt32
        public var quicRttUs: UInt32
        public init(dgramRecv: UInt32, dgramLost: UInt32, quicRttUs: UInt32) {
            self.dgramRecv = dgramRecv
            self.dgramLost = dgramLost
            self.quicRttUs = quicRttUs
        }
    }
    public var session: SessionID
    public var fingerprint: String
    public var clientName: String
    public var clientVersion: String
    public var os: String
    /// Textual address; only with Ban permission.
    public var address: String?
    public var onlineSecs: UInt32
    public var idleSecs: UInt32
    /// Bits per second.
    public var bandwidth: UInt32
    public var fromClient: PingStats?
    public var fromServer: FromServer?
    public var registered: Bool
    public var transport: SessionTransport?
    public init(
        session: SessionID, fingerprint: String, clientName: String, clientVersion: String, os: String,
        address: String? = nil, onlineSecs: UInt32, idleSecs: UInt32, bandwidth: UInt32, fromClient: PingStats? = nil,
        fromServer: FromServer? = nil, registered: Bool, transport: SessionTransport? = nil
    ) {
        self.session = session
        self.fingerprint = fingerprint
        self.clientName = clientName
        self.clientVersion = clientVersion
        self.os = os
        self.address = address
        self.onlineSecs = onlineSecs
        self.idleSecs = idleSecs
        self.bandwidth = bandwidth
        self.fromClient = fromClient
        self.fromServer = fromServer
        self.registered = registered
        self.transport = transport
    }
}

public struct PluginData: Equatable, Sendable {
    public var sender: SessionID
    public var dataId: String
    public var data: Data
    public init(sender: SessionID, dataId: String, data: Data) {
        self.sender = sender
        self.dataId = dataId
        self.data = data
    }
}

public struct KeyLinkCode: Equatable, Sendable {
    public var code: String
    /// Ms since epoch.
    public var expiresAt: Double
    public init(code: String, expiresAt: Double) {
        self.code = code
        self.expiresAt = expiresAt
    }
}

// MARK: - Server events (what the engine emits after mapping)

/// The 'sync' snapshot: the world after a (re)connect.
public struct SyncSnapshot: Equatable, Sendable {
    /// Your session id.
    public var session: SessionID
    public var welcomeText: String
    public var rootPermissions: UInt32
    public var config: ServerConfig
    /// Parents before children.
    public var channels: [Channel]
    public var users: [User]
    public var version: UInt64
    public init(
        session: SessionID, welcomeText: String, rootPermissions: UInt32, config: ServerConfig, channels: [Channel],
        users: [User], version: UInt64
    ) {
        self.session = session
        self.welcomeText = welcomeText
        self.rootPermissions = rootPermissions
        self.config = config
        self.channels = channels
        self.users = users
        self.version = version
    }
}

/// Everything the server tells the UI. `version` is the delta's
/// state_version (strictly increasing; the reducer drops stale ones).
public enum ServerEvent: Equatable, Sendable {
    case sync(SyncSnapshot)
    /// The complete configuration again after an admin changed a setting:
    /// welcomeText set when it changed ("" = none now).
    case config(ServerConfig, welcomeText: String?, actor: SessionID?)
    case channelState(ChannelDelta, actor: SessionID, version: UInt64)
    case channelRemoved(ChannelID, actor: SessionID, version: UInt64)
    /// A session seen for the first time is a join and carries every field.
    case userState(UserDelta, actor: SessionID, version: UInt64)
    case userRemoved(SessionID, reason: RemoveReason, actor: SessionID, message: String, version: UInt64)
    case text(TextMessage)
    case permission(channel: ChannelID, permissions: UInt32, flush: Bool)
    case acl(AclState)
    case queryUsers(ids: [UserID], names: [String])
    case banList([Ban])
    case userList([RegisteredUser])
    case userStats(UserStats)
    case pluginData(PluginData)
    case keyLinkCode(KeyLinkCode)
    case keys([String])
    case screenShareStarted(shareId: UInt32)
    case keyframeRequest(shareId: UInt32, layer: UInt32)
}
