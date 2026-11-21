// Every request the UI can make of the server, and how each maps to a
// neo.v1.ClientMessage. A port of web/src/contracts/commands.ts plus the
// command half of web/src/engine/mapping.ts (toClientMessage, commandResult).
//
// The case names are exactly the ClientMessage oneof cases they map to
// (CommandsTests checks the set against neo.proto's). The handshake
// (hello, authenticate), ping and E2EE are the core's own business; blobs go
// through the engine's blob calls.

import Foundation
import NeoProto

public struct VoiceTargetEntry: Equatable, Sendable {
    public var sessions: [SessionID]
    public var channel: ChannelID?
    /// Restrict the channel's users to this group.
    public var group: String
    public var links: Bool
    public var children: Bool
    public init(sessions: [SessionID] = [], channel: ChannelID? = nil, group: String = "", links: Bool = false, children: Bool = false) {
        self.sessions = sessions
        self.channel = channel
        self.group = group
        self.links = links
        self.children = children
    }
}

/// Change your own state (session nil / 0) or, with permission, another's.
public struct UserStateChange: Equatable, Sendable {
    public var session: SessionID?
    public var channel: ChannelID?
    public var mute: Bool?
    public var deaf: Bool?
    public var suppress: Bool?
    public var selfMute: Bool?
    public var selfDeaf: Bool?
    public var prioritySpeaker: Bool?
    public var recording: Bool?
    /// "" clears; long comments go through a blob.
    public var comment: String?
    public var resetAvatar: Bool?
    public var listeningAdd: [ChannelID]?
    public var listeningRemove: [ChannelID]?
    public var listeningVolume: [ChannelID: Float]?
    public var pluginContext: Data?
    public var pluginIdentity: String?

    public init(
        session: SessionID? = nil, channel: ChannelID? = nil, mute: Bool? = nil, deaf: Bool? = nil,
        suppress: Bool? = nil, selfMute: Bool? = nil, selfDeaf: Bool? = nil, prioritySpeaker: Bool? = nil,
        recording: Bool? = nil, comment: String? = nil, resetAvatar: Bool? = nil, listeningAdd: [ChannelID]? = nil,
        listeningRemove: [ChannelID]? = nil, listeningVolume: [ChannelID: Float]? = nil, pluginContext: Data? = nil,
        pluginIdentity: String? = nil
    ) {
        self.session = session
        self.channel = channel
        self.mute = mute
        self.deaf = deaf
        self.suppress = suppress
        self.selfMute = selfMute
        self.selfDeaf = selfDeaf
        self.prioritySpeaker = prioritySpeaker
        self.recording = recording
        self.comment = comment
        self.resetAvatar = resetAvatar
        self.listeningAdd = listeningAdd
        self.listeningRemove = listeningRemove
        self.listeningVolume = listeningVolume
        self.pluginContext = pluginContext
        self.pluginIdentity = pluginIdentity
    }
}

/// The server-wide settings an admin may change (ServerConfigSet); nil = unchanged.
public struct ServerConfigChanges: Equatable, Sendable {
    public var serverName: String?
    public var maxUsers: UInt32?
    public var registeredOnly: Bool?
    public var maxBandwidth: UInt32?
    public var allowRecording: Bool?
    public var screenShareEnabled: Bool?
    public var cameraEnabled: Bool?
    public var textMessageLength: UInt32?
    public var maxAttachmentBytes: UInt32?
    public var maxAvatarBytes: UInt32?
    public var messageLimit: UInt32?
    public var messageBurst: UInt32?
    public var channelNestingLimit: UInt32?
    public var welcomeText: String?
    public init() {}
}

/// A setting of ServerConfigChanges by name; the raw value is its protocol name (resetFields).
public enum ServerConfigField: String, Equatable, Sendable, CaseIterable {
    case serverName = "server_name"
    case maxUsers = "max_users"
    case registeredOnly = "registered_only"
    case maxBandwidth = "max_bandwidth"
    case allowRecording = "allow_recording"
    case screenShareEnabled = "screen_share_enabled"
    case cameraEnabled = "camera_enabled"
    case textMessageLength = "text_message_length"
    case maxAttachmentBytes = "max_attachment_bytes"
    case maxAvatarBytes = "max_avatar_bytes"
    case messageLimit = "message_limit"
    case messageBurst = "message_burst"
    case channelNestingLimit = "channel_nesting_limit"
    case welcomeText = "welcome_text"
}

public enum ClientCommand: Equatable, Sendable {
    case userState(UserStateChange)
    case channelCreate(parent: ChannelID, name: String, description: String = "", position: Int32 = 0, temporary: Bool = false, maxUsers: UInt32 = 0)
    case channelUpdate(channel: ChannelID, parent: ChannelID? = nil, name: String? = nil, description: String? = nil, position: Int32? = nil, maxUsers: UInt32? = nil, linksAdd: [ChannelID] = [], linksRemove: [ChannelID] = [])
    case channelRemove(channel: ChannelID)
    case text(sessions: [SessionID] = [], channels: [ChannelID] = [], trees: [ChannelID] = [], message: String, attachments: [Data] = [])
    /// Define (or, with targets empty, clear) voice target id 1..30.
    case voiceTarget(id: UInt32, targets: [VoiceTargetEntry])
    case tokens([String])
    case permissionQuery(channel: ChannelID)
    case aclGet(channel: ChannelID)
    /// Replaces the channel's own groups and entries (inherited ones are ignored).
    case aclSet(AclState)
    case queryUsers(ids: [UserID] = [], names: [String] = [])
    /// banDurationS 0 = permanent (only with ban).
    case kick(session: SessionID, reason: String = "", ban: Bool = false, banDurationS: UInt32 = 0)
    case banListGet
    case banListSet([Ban])
    /// Register a connected user (yourself when session is nil).
    case register(session: SessionID? = nil)
    case userListGet
    case userListUpdate(userId: UserID, name: String? = nil, remove: Bool = false)
    case keyLinkCreate
    /// nil = your own account.
    case keyList(userId: UserID? = nil)
    case keyRemove(fingerprint: String)
    /// session nil = yourself.
    case userStatsGet(session: SessionID? = nil, statsOnly: Bool = false)
    case pluginData(receivers: [SessionID], dataId: String, data: Data)
    case screenShareStart(codec: String, width: UInt32, height: UInt32, framerate: UInt32, hasAudio: Bool, audioChannels: UInt32, layers: [ScreenShareLayer] = [], temporalLayers: UInt32 = 0)
    case screenShareUpdate(hasAudio: Bool)
    case screenShareStop
    case screenShareWatch(session: SessionID, watch: Bool)
    case serverConfigSet(ServerConfigChanges, reset: [ServerConfigField] = [])
    case serverStatusGet

    /// The ClientMessage oneof case name (as in neo.proto, camel-cased).
    public var type: String {
        switch self {
        case .userState: "userState"
        case .channelCreate: "channelCreate"
        case .channelUpdate: "channelUpdate"
        case .channelRemove: "channelRemove"
        case .text: "text"
        case .voiceTarget: "voiceTarget"
        case .tokens: "tokens"
        case .permissionQuery: "permissionQuery"
        case .aclGet: "aclGet"
        case .aclSet: "aclSet"
        case .queryUsers: "queryUsers"
        case .kick: "kick"
        case .banListGet: "banListGet"
        case .banListSet: "banListSet"
        case .register: "register"
        case .userListGet: "userListGet"
        case .userListUpdate: "userListUpdate"
        case .keyLinkCreate: "keyLinkCreate"
        case .keyList: "keyList"
        case .keyRemove: "keyRemove"
        case .userStatsGet: "userStatsGet"
        case .pluginData: "pluginData"
        case .screenShareStart: "screenShareStart"
        case .screenShareUpdate: "screenShareUpdate"
        case .screenShareStop: "screenShareStop"
        case .screenShareWatch: "screenShareWatch"
        case .serverConfigSet: "serverConfigSet"
        case .serverStatusGet: "serverStatusGet"
        }
    }

    /// Every command type (web COMMAND_TYPES), for exhaustiveness checks.
    public static let allTypes: [String] = [
        "userState", "channelCreate", "channelUpdate", "channelRemove", "text", "voiceTarget", "tokens",
        "permissionQuery", "aclGet", "aclSet", "queryUsers", "kick", "banListGet", "banListSet", "register",
        "userListGet", "userListUpdate", "keyLinkCreate", "keyList", "keyRemove", "userStatsGet", "pluginData",
        "screenShareStart", "screenShareUpdate", "screenShareStop", "screenShareWatch", "serverConfigSet",
        "serverStatusGet",
    ]
}

/// What a successful command resolves with (web CommandReplies).
public enum CommandReply: Equatable, Sendable {
    case none
    case channel(ChannelID)
    case permission(channel: ChannelID, permissions: UInt32)
    case acl(AclState)
    case queryUsers(ids: [UserID], names: [String])
    case bans([Ban])
    case session(SessionID)
    case users([RegisteredUser])
    case keyLinkCode(KeyLinkCode)
    case keys([String])
    case userStats(UserStats)
    case shareStarted(UInt32)
    /// The admin status reply, left as the wire message: its window is a later milestone.
    case serverStatus(Neo_V1_ServerStatus)
}

public typealias CommandResult = Result<CommandReply, CommandError>

// MARK: - app -> server

public enum CommandMapping {
    /// The permission mask on the wire (uint64) from the app's UInt32.
    public static func permToWire(_ v: UInt32) -> UInt64 { UInt64(v) }
    /// The app's mask from the wire: the low 32 bits hold every Mumble bit.
    public static func permFromWire(_ v: UInt64) -> UInt32 { UInt32(truncatingIfNeeded: v) }

    static func unixFromMs(_ ms: Double) -> Int64 { Int64((ms / 1000).rounded(.down)) }

    static func group(_ g: Group) -> Neo_V1_Group {
        var w = Neo_V1_Group()
        w.name = g.name
        w.inherited = g.inherited
        w.inherit = g.inherit
        w.inheritable = g.inheritable
        w.add = g.add
        w.remove = g.remove
        return w
    }

    static func aclEntry(_ a: AclEntry) -> Neo_V1_AclEntry {
        var w = Neo_V1_AclEntry()
        w.applyHere = a.applyHere
        w.applySubs = a.applySubs
        w.inherited = a.inherited
        w.grant = permToWire(a.grant)
        w.deny = permToWire(a.deny)
        if let u = a.userId { w.userID = u }
        if let g = a.group { w.group = g }
        return w
    }

    static func ban(_ b: Ban) -> Neo_V1_Ban {
        var w = Neo_V1_Ban()
        w.address = AddressText.bytes(b.address)
        w.maskBits = b.maskBits
        w.fingerprint = b.fingerprint ?? ""
        w.name = b.name
        w.reason = b.reason
        w.startUnix = unixFromMs(b.start)
        w.durationS = b.durationS
        return w
    }

    /// The ClientMessage (req left 0: the core assigns it) for a command.
    public static func clientMessage(_ cmd: ClientCommand) -> Neo_V1_ClientMessage {
        var m = Neo_V1_ClientMessage()
        switch cmd {
        case .userState(let c):
            var v = Neo_V1_UserStateChange()
            v.session = c.session ?? 0
            if let x = c.channel { v.channelID = x }
            if let x = c.mute { v.mute = x }
            if let x = c.deaf { v.deaf = x }
            if let x = c.suppress { v.suppress = x }
            if let x = c.selfMute { v.selfMute = x }
            if let x = c.selfDeaf { v.selfDeaf = x }
            if let x = c.prioritySpeaker { v.prioritySpeaker = x }
            if let x = c.recording { v.recording = x }
            if let x = c.comment { v.comment = x }
            if let x = c.resetAvatar { v.resetAvatar = x }
            if let x = c.listeningAdd { v.listeningAdd = x }
            if let x = c.listeningRemove { v.listeningRemove = x }
            if let x = c.listeningVolume { v.listeningVolume = x }
            if let x = c.pluginContext { v.pluginContext = x }
            if let x = c.pluginIdentity { v.pluginIdentity = x }
            m.userState = v
        case let .channelCreate(parent, name, description, position, temporary, maxUsers):
            var v = Neo_V1_ChannelCreate()
            v.parent = parent
            v.name = name
            v.description_p = description
            v.position = position
            v.temporary = temporary
            v.maxUsers = maxUsers
            m.channelCreate = v
        case let .channelUpdate(channel, parent, name, description, position, maxUsers, linksAdd, linksRemove):
            var v = Neo_V1_ChannelUpdate()
            v.channelID = channel
            if let x = parent { v.parent = x }
            if let x = name { v.name = x }
            if let x = description { v.description_p = x }
            if let x = position { v.position = x }
            if let x = maxUsers { v.maxUsers = x }
            v.linksAdd = linksAdd
            v.linksRemove = linksRemove
            m.channelUpdate = v
        case .channelRemove(let channel):
            var v = Neo_V1_ChannelRemove()
            v.channelID = channel
            m.channelRemove = v
        case let .text(sessions, channels, trees, message, attachments):
            var v = Neo_V1_TextMessageSend()
            v.sessions = sessions
            v.channelIds = channels
            v.treeIds = trees
            v.message = message
            v.attachments = attachments
            m.text = v
        case let .voiceTarget(id, targets):
            var v = Neo_V1_VoiceTargetSet()
            v.id = id
            v.targets = targets.map { t in
                var w = Neo_V1_VoiceTargetSet.Target()
                w.sessions = t.sessions
                if let c = t.channel { w.channelID = c }
                w.group = t.group
                w.links = t.links
                w.children = t.children
                return w
            }
            m.voiceTarget = v
        case .tokens(let tokens):
            var v = Neo_V1_TokensSet()
            v.tokens = tokens
            m.tokens = v
        case .permissionQuery(let channel):
            var v = Neo_V1_PermissionQuery()
            v.channelID = channel
            m.permissionQuery = v
        case .aclGet(let channel):
            var v = Neo_V1_AclGet()
            v.channelID = channel
            m.aclGet = v
        case .aclSet(let acl):
            var v = Neo_V1_AclSet()
            v.channelID = acl.channel
            v.inheritAcls = acl.inheritAcls
            v.groups = acl.groups.map(group)
            v.acls = acl.acls.map(aclEntry)
            m.aclSet = v
        case let .queryUsers(ids, names):
            var v = Neo_V1_QueryUsers()
            v.ids = ids
            v.names = names
            m.queryUsers = v
        case let .kick(session, reason, ban, banDurationS):
            var v = Neo_V1_Kick()
            v.session = session
            v.reason = reason
            v.ban = ban
            v.banDurationS = banDurationS
            m.kick = v
        case .banListGet:
            m.banListGet = Neo_V1_BanListGet()
        case .banListSet(let bans):
            var v = Neo_V1_BanListSet()
            v.bans = bans.map(ban)
            m.banListSet = v
        case .register(let session):
            var v = Neo_V1_RegisterUser()
            v.session = session ?? 0
            m.register = v
        case .userListGet:
            m.userListGet = Neo_V1_UserListGet()
        case let .userListUpdate(userId, name, remove):
            var v = Neo_V1_UserListUpdate()
            v.userID = userId
            if let n = name { v.name = n }
            v.remove = remove
            m.userListUpdate = v
        case .keyLinkCreate:
            m.keyLinkCreate = Neo_V1_KeyLinkCreate()
        case .keyList(let userId):
            var v = Neo_V1_KeyList()
            if let u = userId { v.userID = u }
            m.keyList = v
        case .keyRemove(let fingerprint):
            var v = Neo_V1_KeyRemove()
            v.fingerprint = fingerprint
            m.keyRemove = v
        case let .userStatsGet(session, statsOnly):
            var v = Neo_V1_UserStatsGet()
            v.session = session ?? 0
            v.statsOnly = statsOnly
            m.userStatsGet = v
        case let .pluginData(receivers, dataId, data):
            var v = Neo_V1_PluginDataSend()
            v.receivers = receivers
            v.dataID = dataId
            v.data = data
            m.pluginData = v
        case let .screenShareStart(codec, width, height, framerate, hasAudio, audioChannels, layers, temporalLayers):
            var v = Neo_V1_ScreenShareStart()
            v.codec = codec
            v.codedWidth = width
            v.codedHeight = height
            v.framerate = framerate
            v.hasAudio_p = hasAudio
            v.audioChannels = audioChannels
            v.layers = layers.map { l in
                var w = Neo_V1_ScreenShareLayer()
                w.width = l.width
                w.height = l.height
                w.bitrate = l.bitrate
                w.transcoded = false
                return w
            }
            v.temporalLayers = temporalLayers
            m.screenShareStart = v
        case .screenShareUpdate(let hasAudio):
            var v = Neo_V1_ScreenShareUpdate()
            v.hasAudio_p = hasAudio
            m.screenShareUpdate = v
        case .screenShareStop:
            m.screenShareStop = Neo_V1_ScreenShareStop()
        case let .screenShareWatch(session, watch):
            var v = Neo_V1_ScreenShareWatch()
            v.session = session
            v.watch = watch
            m.screenShareWatch = v
        case let .serverConfigSet(c, reset):
            var v = Neo_V1_ServerConfigSet()
            if let x = c.serverName { v.serverName = x }
            if let x = c.maxUsers { v.maxUsers = x }
            if let x = c.registeredOnly { v.registeredOnly = x }
            if let x = c.maxBandwidth { v.maxBandwidth = x }
            if let x = c.allowRecording { v.allowRecording = x }
            if let x = c.screenShareEnabled { v.screenShareEnabled = x }
            if let x = c.cameraEnabled { v.cameraEnabled = x }
            if let x = c.textMessageLength { v.textMessageLength = x }
            if let x = c.maxAttachmentBytes { v.maxAttachmentBytes = x }
            if let x = c.maxAvatarBytes { v.maxAvatarBytes = x }
            if let x = c.messageLimit { v.messageLimit = x }
            if let x = c.messageBurst { v.messageBurst = x }
            if let x = c.channelNestingLimit { v.channelNestingLimit = x }
            if let x = c.welcomeText { v.welcomeText = x }
            var seen = Set<ServerConfigField>()
            v.resetFields = reset.filter { seen.insert($0).inserted }.map(\.rawValue)
            m.serverConfigSet = v
        case .serverStatusGet:
            m.serverStatusGet = Neo_V1_ServerStatusGet()
        }
        return m
    }

    // MARK: - replies

    /// The CommandError for a Result with a non-OK code.
    public static func error(_ r: Neo_V1_Result) -> CommandError {
        let code = ResultCode(wire: r.code.rawValue) ?? .internal
        var e = CommandError(code: code, message: r.message.isEmpty ? code.rawValue : r.message)
        if r.permission != 0 { e.permission = permFromWire(r.permission) }
        if r.channelID != 0 { e.channel = r.channelID }
        if r.session != 0 { e.session = r.session }
        return e
    }

    /// The typed result of a command from its reply: a Result with an error
    /// code is that error; otherwise the reply must have the command's shape.
    public static func result(for cmd: ClientCommand, reply: Neo_V1_ServerMessage) -> CommandResult {
        if case .result(let r)? = reply.msg, r.code != .ok { return .failure(error(r)) }
        let unexpected = CommandResult.failure(
            CommandError(code: .internal, message: "Unexpected reply \(reply.msg.map { "\($0)".prefix(40) } ?? "none") to \(cmd.type)."))
        switch (cmd, reply.msg) {
        case (.permissionQuery, .permission(let p)?):
            return .success(.permission(channel: p.channelID, permissions: permFromWire(p.permissions)))
        case (.aclGet, .acl(let a)?):
            return .success(.acl(Mapping.aclState(a)))
        case (.queryUsers, .queryUsers(let q)?):
            return .success(.queryUsers(ids: q.ids, names: q.names))
        case (.banListGet, .banList(let b)?):
            return .success(.bans(b.bans.map(Mapping.ban)))
        case (.userListGet, .userList(let u)?):
            return .success(.users(u.users.map(Mapping.registeredUser)))
        case (.keyLinkCreate, .keyLinkCode(let k)?):
            return .success(.keyLinkCode(KeyLinkCode(code: k.code, expiresAt: Double(k.expiresUnix) * 1000)))
        case (.keyList, .keys(let k)?):
            return .success(.keys(k.fingerprints))
        case (.userStatsGet, .userStats(let s)?):
            return .success(.userStats(Mapping.userStats(s)))
        case (.serverStatusGet, .serverStatus(let s)?):
            return .success(.serverStatus(s))
        case (.screenShareStart, .screenShareStarted(let s)?):
            return .success(.shareStarted(s.shareID))
        case (.channelCreate, .result(let r)?):
            return .success(.channel(r.channelID))
        case (.register, .result(let r)?):
            return .success(.session(r.session))
        case (.permissionQuery, _), (.aclGet, _), (.queryUsers, _), (.banListGet, _), (.userListGet, _),
            (.keyLinkCreate, _), (.keyList, _), (.userStatsGet, _), (.serverStatusGet, _), (.screenShareStart, _),
            (.channelCreate, _), (.register, _):
            return unexpected
        case (_, .result?):
            return .success(.none)
        default:
            return unexpected
        }
    }
}
