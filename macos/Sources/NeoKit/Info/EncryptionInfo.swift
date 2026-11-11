// What the encryption details dialog says (a port of
// web/src/components/dialogs/EncryptionDialog.tsx): whether voice in your
// channel is end-to-end encrypted, every classic Mumble client on the server
// (those in your audience first, with how they reach it), and the texts.

import Foundation

public enum EncryptionInfo {
    /// The notice while your audience has no classic client.
    public static let e2eeNotice =
        "End-to-end encrypted (AES-256-GCM): the server relays voice without being able to listen. The keys go to the people in your channel, in channels linked to it, listening to it or whispered to; compare fingerprints to be sure who they are."

    /// The notice while it has one (after Classic.warning).
    public static let classicNotice =
        "What you say here, and what you hear from here, can be heard by the server process, its host and its operator."

    /// Under "Classic Mumble clients".
    public static let classicHint =
        "A classic Mumble client cannot encrypt end to end, so the server does it on their behalf: it can hear what they say and what they hear, and everything said where they can hear it."

    public static let noClassic = "Nobody on this server uses a classic Mumble client right now."

    /// The "Text and files" row.
    public static let textAndFiles =
        "Chat, comments, avatars and screen share video are not end-to-end encrypted, whoever is here."

    /// The dialog's one-line description.
    public static func description(_ s: AppState) -> String {
        Classic.audience(s).isEmpty
            ? "Voice in this channel is end-to-end encrypted." : "Voice in this channel is not end-to-end encrypted."
    }

    /// A classic user, how they reach your channel's audience (nil:
    /// elsewhere on the server) and where they are, in words.
    public struct ClassicRow: Equatable, Sendable, Identifiable {
        public var user: User
        public var via: Classic.Via?
        public var whereText: String
        public var id: SessionID { user.session }
        /// The row's tag.
        public var tag: String { via == nil ? "not in your audience" : "can hear you" }
    }

    /// Every classic user but yourself: your audience first, then the rest,
    /// each part sorted by name.
    public static func rows(_ s: AppState) -> [ClassicRow] {
        let me = s.selfUser
        let closure = me.map { Classic.linkClosure(s.channels, $0.channel) } ?? []
        let all = Classic.users(s).filter { $0.session != me?.session }.map { u -> ClassicRow in
            let via = me.flatMap { Classic.via(u, here: $0.channel, closure: closure) }
            let listened = u.listening.first(where: closure.contains)
            let path = { (c: ChannelID) in Tree.channelPath(s.channels, c) }
            let text: String =
                switch via {
                case .here?: "In this channel"
                case .linked?: "In \(path(u.channel)), linked to this channel"
                case .listening? where listened != nil: "Listening to \(path(listened!))"
                default: "In \(path(u.channel))"
                }
            return ClassicRow(user: u, via: via, whereText: text)
        }
        return all.filter { $0.via != nil } + all.filter { $0.via == nil }
    }
}
