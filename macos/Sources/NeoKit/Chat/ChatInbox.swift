// What is unread in the chat, and what a new line should set off: a
// notification, a sound. Pure and value-typed (AppModel holds one and runs
// its effects); a native take on the web's UnreadCounter
// (desktop/controller.ts) and useNotifySound (ChatPanel.tsx), per
// conversation instead of one count:
//
//   - a conversation is the channel chat (every channel and tree line) or a
//     direct conversation with one person, keyed by their fingerprint
//     (ChatPeer), so it outlives the session numbers a reconnect changes;
//   - a line is unread until its conversation is on screen in a focused
//     window. Your own lines and the server's notices never count;
//   - away from the window, a direct line or a line that mentions you is a
//     notification, and any counted line plays the message sound when the
//     setting is on (the web beeps only while the tab is hidden too).

import Foundation

/// One chat conversation.
public enum Conversation: Hashable, Sendable {
    /// Every channel and tree line (the transcript of "This channel").
    case room
    /// Direct lines with one person (their ChatPeer.key).
    case direct(String)
}

public enum ChatPeer {
    /// The key of a person's direct conversation: their identity fingerprint,
    /// or, for a client without one, their name.
    public static func key(_ u: User) -> String {
        if let fp = u.fingerprint, !fp.isEmpty { return "fp:" + fp.lowercased() }
        return "name:" + u.name.lowercased()
    }

    /// The conversation a line belongs to; nil for the server's notices.
    public static func conversation(of l: ChatLine) -> Conversation? {
        switch l.scope {
        case .system: return nil
        case .direct: return .direct(l.peer ?? "session:\(l.targetId ?? 0)")
        case .channel, .tree: return .room
        }
    }
}

/// What a new line asks of the desktop.
public enum ChatEffect: Equatable, Sendable {
    case notify(ChatNotice)
    case sound(ChatSound)
}

/// A notification: a direct message, or a mention of you, while away.
public struct ChatNotice: Equatable, Sendable {
    public enum Kind: String, Sendable { case direct, mention }
    public var kind: Kind
    public var from: String
    public var text: String
    public var conversation: Conversation
    public var lineId: Int

    public init(kind: Kind, from: String, text: String, conversation: Conversation, lineId: Int) {
        self.kind = kind
        self.from = from
        self.text = text
        self.conversation = conversation
        self.lineId = lineId
    }
}

/// The synthesised cues (ChatSounds, a port of the web's beep.ts).
public enum ChatSound: String, Sendable, CaseIterable {
    /// A message arrived while you were away.
    case message
    /// Someone came into your channel.
    case join
    /// Someone left your channel.
    case leave
}

/// Unread lines per conversation, and per channel for the sidebar.
public struct UnreadCounts: Equatable, Sendable {
    public var conversations: [Conversation: Int] = [:]
    /// The channel chat's unread lines by the channel they went to (a tree
    /// line counts for the channel it was sent from).
    public var channels: [ChannelID: Int] = [:]
    /// Conversations whose unread lines mention you.
    public var mentioned: Set<Conversation> = []

    public init() {}

    public var total: Int { conversations.values.reduce(0, +) }
    public func count(_ c: Conversation) -> Int { conversations[c] ?? 0 }
}

public struct ChatInbox: Equatable, Sendable {
    /// Per conversation, the newest line id seen.
    public private(set) var seen: [Conversation: Int] = [:]
    /// Lines up to here are seen everywhere (what was there at the last reset).
    public private(set) var floor = 0
    /// The newest line id already looked at for effects.
    public private(set) var processed = 0
    public private(set) var unread = UnreadCounts()

    public init() {}

    /// What update() needs from the app.
    public struct Context: Sendable {
        public var chat: [ChatLine]
        public var selfSession: SessionID?
        public var selfName: String?
        /// The conversation on screen; nil when none is.
        public var active: Conversation?
        /// The main window has focus: what is on screen is being read.
        public var focused: Bool
        public var notifySound: Bool

        public init(chat: [ChatLine], selfSession: SessionID?, selfName: String?, active: Conversation?, focused: Bool, notifySound: Bool) {
            self.chat = chat
            self.selfSession = selfSession
            self.selfName = selfName
            self.active = active
            self.focused = focused
            self.notifySound = notifySound
        }
    }

    /// Whether a line can be unread at all: someone else's message.
    public static func counts(_ l: ChatLine, selfSession: SessionID?) -> Bool {
        l.scope != .system && !l.welcome && !l.outgoing && (selfSession == nil || l.fromSession != selfSession)
    }

    /// Back on the join screen: nothing is unread, and the next lines start fresh.
    public mutating func reset(chatSeq: Int) {
        seen = [:]
        floor = chatSeq
        processed = max(processed, chatSeq)
        unread = UnreadCounts()
    }

    /// New lines, a new conversation on screen, focus gained or lost: mark
    /// what is being read, recount, and return what the new lines set off.
    public mutating func update(_ c: Context) -> [ChatEffect] {
        var effects: [ChatEffect] = []
        let newest = c.chat.last?.id ?? processed
        var counted = false
        for l in c.chat where l.id > processed {
            guard Self.counts(l, selfSession: c.selfSession), let conv = ChatPeer.conversation(of: l) else { continue }
            counted = true
            if c.focused { continue }
            if l.scope == .direct {
                effects.append(.notify(ChatNotice(kind: .direct, from: l.from, text: l.text, conversation: conv, lineId: l.id)))
            } else if let me = c.selfName, Mentions.mentions(l.text, name: me) {
                effects.append(.notify(ChatNotice(kind: .mention, from: l.from, text: l.text, conversation: conv, lineId: l.id)))
            }
        }
        processed = max(processed, newest)
        if c.focused, let active = c.active { seen[active] = max(seen[active] ?? floor, newest) }
        recount(c)
        if counted && !c.focused && c.notifySound { effects.append(.sound(.message)) }
        return effects
    }

    private mutating func recount(_ c: Context) {
        var u = UnreadCounts()
        for l in c.chat {
            guard Self.counts(l, selfSession: c.selfSession), let conv = ChatPeer.conversation(of: l),
                l.id > (seen[conv] ?? floor)
            else { continue }
            u.conversations[conv, default: 0] += 1
            if conv == .room, let ch = l.targetId { u.channels[ch, default: 0] += 1 }
            if let me = c.selfName, Mentions.mentions(l.text, name: me) { u.mentioned.insert(conv) }
        }
        unread = u
    }
}

/// Who came into or went out of your channel between two states, for the
/// join and leave cues; a port of web/src/state/presence.ts. Only other
/// people count: your own move, a (re)sync and anything before the first
/// sync stay quiet. A join wins when one change does both.
public enum Presence {
    public static func cue(_ prev: AppState, _ next: AppState) -> ChatSound? {
        guard prev.synced, next.synced, let me = next.session, prev.session == me,
            let mine = prev.users[me]?.channel, next.users[me]?.channel == mine
        else { return nil }
        for u in next.users.values where u.session != me && u.channel == mine && prev.users[u.session]?.channel != mine {
            return .join
        }
        for u in prev.users.values where u.session != me && u.channel == mine && next.users[u.session]?.channel != mine {
            return .leave
        }
        return nil
    }
}
