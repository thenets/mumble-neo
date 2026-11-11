// Which dialog is open. A port of web/src/state/dialogs.ts: one dialog at a
// time, opening another replaces it. The UI shows the route as a sheet
// (NeoUI DialogHost); `.classicWarning` and `.localVolume` are native
// additions (the web shows the first inline and the second as a popover).

import Foundation

public enum DialogRoute: Equatable, Hashable, Sendable, Identifiable {
    /// Create (parent set, channel nil) or edit (channel set) a channel.
    case channelEdit(channel: ChannelID?, parent: ChannelID?)
    case channelLink(channel: ChannelID)
    case acl(channel: ChannelID)
    case kickBan(session: SessionID, ban: Bool)
    case banList
    case registeredUsers
    case userInfo(session: SessionID)
    /// Edit a comment: yours when session is nil.
    case comment(session: SessionID?)
    case avatar
    case voiceTargets
    case serverInfo
    case identity
    /// In-call encryption details: is your channel end-to-end encrypted, who uses a classic client.
    case encryption
    case serverStatus
    /// Why your channel is not end-to-end encrypted (the classic users in your audience).
    case classicWarning
    /// Local volume and mute for one user.
    case localVolume(session: SessionID)

    public var id: Self { self }

    /// The web's DialogKind name (tests and logs).
    public var kind: String {
        switch self {
        case .channelEdit: "channelEdit"
        case .channelLink: "channelLink"
        case .acl: "acl"
        case .kickBan: "kickBan"
        case .banList: "banList"
        case .registeredUsers: "registeredUsers"
        case .userInfo: "userInfo"
        case .comment: "comment"
        case .avatar: "avatar"
        case .voiceTargets: "voiceTargets"
        case .serverInfo: "serverInfo"
        case .identity: "identity"
        case .encryption: "encryption"
        case .serverStatus: "serverStatus"
        case .classicWarning: "classicWarning"
        case .localVolume: "localVolume"
        }
    }

    /// Whether this build draws the dialog itself; the rest show a stub
    /// until Phase 3 (and later milestones) fill them.
    public var isImplemented: Bool {
        switch self {
        case .serverInfo, .encryption, .classicWarning, .localVolume, .identity, .userInfo: true
        case .voiceTargets: true  // lane 3.3
        default: false
        }
    }

    /// The dialog's title.
    public var title: String {
        switch self {
        case .channelEdit(let channel, _): channel == nil ? "Create Channel" : "Edit Channel"
        case .channelLink: "Link Channels"
        case .acl: "Access Control"
        case .kickBan(_, let ban): ban ? "Ban User" : "Kick User"
        case .banList: "Ban List"
        case .registeredUsers: "Registered Users"
        case .userInfo: "User Information"
        case .comment(let session): session == nil ? "Edit Comment" : "Comment"
        case .avatar: "Change Avatar"
        case .voiceTargets: "Voice Targets"
        case .serverInfo: "Server Information"
        case .identity: "Identity and Linked Devices"
        case .encryption: "Encryption Details"
        case .serverStatus: "Server Status"
        case .classicWarning: "Not End-to-End Encrypted"
        case .localVolume: "Local Volume"
        }
    }
}

/// One dialog at a time (web dialogStore).
public struct DialogState: Equatable, Sendable {
    public private(set) var current: DialogRoute?
    public init() {}
    /// Open a dialog, replacing any open one.
    public mutating func open(_ d: DialogRoute) { current = d }
    public mutating func close() { current = nil }
    /// A dialog about a user or channel that is gone closes by itself.
    public mutating func prune(_ s: AppState) {
        guard let d = current else { return }
        let gone: Bool =
            switch d {
            case .kickBan(let session, _), .userInfo(let session), .localVolume(let session): s.users[session] == nil
            case .comment(let session?): s.users[session] == nil
            case .channelEdit(let channel?, _), .channelLink(let channel), .acl(let channel): s.channels[channel] == nil
            default: false
            }
        if gone || !s.synced { current = nil }
    }
}
