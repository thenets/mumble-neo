// The app state and its reducer: a pure function over connection status
// changes and server events. A port of web/src/state/reducer.ts. A sync
// snapshot replaces the world; deltas upsert or remove one channel or user.
// Talking, the mic level and the engine stats live apart (AppModel) so they
// never touch this state.

import Foundation

public struct AppState: Equatable, Sendable {
    /// Keep the scrollback bounded: a long-lived window must not grow without limit.
    public static let maxChatLines = 400

    public var status: ConnectionStatus = .idle
    /// A sync arrived since the last connect(): the workspace is showing.
    public var synced = false
    public var session: SessionID?
    public var config: ServerConfig?
    public var welcomeText = ""
    public var channels: [ChannelID: Channel] = [:]
    public var users: [SessionID: User] = [:]
    /// Your permissions per channel, as far as the server told us (Cached bit stripped).
    public var permissions: [ChannelID: UInt32] = [:]
    /// Bumped by every PermissionInfo{flush}: a query answered across one is stale.
    public var permEpoch = 0
    /// state_version of the last applied delta.
    public var version: UInt64 = 0
    public var chat: [ChatLine] = []
    public var chatSeq = 0
    /// The error that sent us back to the join screen.
    public var joinError: ClientError?

    public init() {}

    public var selfUser: User? { session.flatMap { users[$0] } }
}

public enum AppAction: Equatable, Sendable {
    case status(ConnectionStatus)
    case event(ServerEvent)
    /// A line you sent (the server does not echo your own text back).
    case chat(ChatLine)
    case system(String)
    case permission(channel: ChannelID, permissions: UInt32)
    /// connect() was called: forget the last join error.
    case connecting
}

public enum Reducer {
    /// The clock the reducer stamps lines with (ms since the epoch); tests replace it.
    nonisolated(unsafe) public static var now: @Sendable () -> Double = { Date().timeIntervalSince1970 * 1000 }

    public static func pushChat(_ state: inout AppState, _ line: ChatLine) {
        let id = state.chatSeq + 1
        if state.chat.count >= AppState.maxChatLines {
            state.chat.removeFirst(state.chat.count - AppState.maxChatLines + 1)
        }
        var l = line
        l.id = id
        state.chat.append(l)
        state.chatSeq = id
    }

    public static func systemLine(_ state: inout AppState, _ text: String) {
        pushChat(&state, ChatLine(from: "", fromSession: 0, text: text, scope: .system, at: now()))
    }

    public static func reduce(_ state: AppState, _ action: AppAction) -> AppState {
        var s = state
        apply(&s, action)
        return s
    }

    public static func apply(_ s: inout AppState, _ action: AppAction) {
        switch action {
        case .status(let st): applyStatus(&s, st)
        case .event(let e): applyEvent(&s, e)
        case .chat(let line): pushChat(&s, line)
        case .system(let text): systemLine(&s, text)
        case let .permission(channel, permissions): s.permissions[channel] = permissions & ~Perm.cached
        case .connecting: s.joinError = nil
        }
    }

    private static func clearWorld(_ s: inout AppState) {
        s.synced = false
        s.session = nil
        s.config = nil
        s.welcomeText = ""
        s.channels = [:]
        s.users = [:]
        s.permissions = [:]
        s.version = 0
    }

    static func applyStatus(_ s: inout AppState, _ status: ConnectionStatus) {
        switch status {
        case .idle(let error):
            // Back to the join screen: the world is gone, the reason stays.
            clearWorld(&s)
            s.status = status
            s.joinError = error
            s.chat = []
        default:
            // Reconnecting keeps the (stale) world under the banner.
            s.status = status
        }
    }

    static func isStale(_ s: AppState, _ version: UInt64) -> Bool { version > 0 && version <= s.version }

    static func nameOf(_ s: AppState, _ session: SessionID) -> String {
        if session == 0 { return "the server" }
        return s.users[session]?.name ?? "#\(session)"
    }

    static func applyEvent(_ s: inout AppState, _ e: ServerEvent) {
        switch e {
        case .sync(let snap):
            let reconnected = s.synced
            let previousWelcome = s.welcomeText
            s.synced = true
            s.session = snap.session
            s.config = snap.config
            s.welcomeText = snap.welcomeText
            s.channels = Dictionary(snap.channels.map { ($0.id, normalize($0)) }, uniquingKeysWith: { _, b in b })
            s.users = Dictionary(snap.users.map { ($0.session, normalize($0)) }, uniquingKeysWith: { _, b in b })
            s.permissions = [rootChannel: snap.rootPermissions & ~Perm.cached]
            s.permEpoch += 1
            s.version = snap.version
            s.joinError = nil
            if reconnected { systemLine(&s, "Reconnected.") }
            // The welcome text opens the chat once per join; a reconnect
            // repeats it only when the server changed it meanwhile.
            if !snap.welcomeText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && (!reconnected || snap.welcomeText != previousWelcome)
            {
                pushChat(&s, ChatLine(from: "server", fromSession: 0, text: snap.welcomeText, scope: .system, at: now(), welcome: true))
            }
        case let .config(config, welcomeText, _):
            s.config = config
            if let w = welcomeText, w != s.welcomeText {
                s.welcomeText = w
                if !w.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    pushChat(&s, ChatLine(from: "server", fromSession: 0, text: w, scope: .system, at: now(), welcome: true))
                }
            }
        case let .channelState(delta, _, version):
            if isStale(s, version) { return }
            upsertChannel(&s.channels, delta)
            s.version = max(s.version, version)
        case let .channelRemoved(id, _, version):
            if isStale(s, version) { return }
            s.version = max(s.version, version)
            guard s.channels[id] != nil else { return }
            let gone = Set(Tree.subtree(s.channels, id))
            for g in gone { s.channels[g] = nil }
            for (cid, ch) in s.channels where ch.links.contains(where: gone.contains) {
                s.channels[cid]?.links = ch.links.filter { !gone.contains($0) }
            }
            for g in gone { s.permissions[g] = nil }
        case let .userState(delta, _, version):
            if isStale(s, version) { return }
            let known = s.users[delta.session] != nil
            s.users[delta.session] = applyUserDelta(s.users[delta.session], delta)
            s.version = max(s.version, version)
            if !known && s.synced && delta.session != s.session {
                systemLine(&s, "\(delta.name ?? "#\(delta.session)") connected.")
            }
        case let .userRemoved(session, reason, actor, message, version):
            if isStale(s, version) { return }
            let who = s.users[session]
            let by = actor != 0 ? " by \(nameOf(s, actor))" : ""
            s.users[session] = nil
            s.version = max(s.version, version)
            if let who, session != s.session {
                let why = message.isEmpty ? "" : ": \(message)"
                let text =
                    switch reason {
                    case .kicked: "\(who.name) was kicked\(by)\(why)."
                    case .banned: "\(who.name) was banned\(by)\(why)."
                    default: "\(who.name) disconnected."
                    }
                systemLine(&s, text)
            }
        case .text(let m):
            let scope: ChatLine.Scope = !m.channels.isEmpty ? .channel : !m.trees.isEmpty ? .tree : .direct
            // A direct line is filed under the other party: the sender, or for
            // your own (echoed) line, the first recipient.
            let targetId: UInt32? =
                switch scope {
                case .channel: m.channels.first
                case .tree: m.trees.first
                default: m.actor == s.session ? m.sessions.first : m.actor
                }
            // A direct line's conversation follows the person, not the session.
            let peer = scope == .direct ? targetId.flatMap { s.users[$0] }.map(ChatPeer.key) : nil
            pushChat(
                &s,
                ChatLine(
                    from: m.actor == 0 ? "server" : nameOf(s, m.actor), fromSession: m.actor, text: m.message,
                    scope: scope, targetId: targetId, at: now(), attachments: m.attachments, peer: peer,
                    outgoing: s.session != nil && m.actor == s.session))
        case let .permission(channel, permissions, flush):
            if !flush {
                s.permissions[channel] = permissions & ~Perm.cached
                return
            }
            // Flush: drop every cached mask (root too: it may be stale), then
            // record the one the flush carries. A real mask always has Cached
            // set on the wire, so 0 is a bare flush with no mask at all.
            s.permissions = [:]
            if permissions != 0 { s.permissions[channel] = permissions & ~Perm.cached }
            s.permEpoch += 1
        default:
            // Typed replies (acl, banList, userList, userStats, ...) belong to
            // the dialogs that asked for them.
            return
        }
    }

    static func normalize(_ c: Channel) -> Channel {
        var out = c
        var seen = Set<ChannelID>()
        out.links = c.links.filter { $0 != c.id && seen.insert($0).inserted }
        if out.descriptionHash?.isEmpty == true { out.descriptionHash = nil }
        return out
    }

    static func normalize(_ u: User) -> User {
        var out = u
        var seen = Set<ChannelID>()
        out.listening = u.listening.filter { seen.insert($0).inserted }
        if out.avatarHash?.isEmpty == true { out.avatarHash = nil }
        if out.commentHash?.isEmpty == true { out.commentHash = nil }
        // User id 0 is no registration (neo.proto UserState.user_id: "unset, or cleared to 0").
        if out.userId == 0 { out.userId = nil }
        return out
    }

    /// Apply a channel delta; links are symmetric, so the other side is updated too.
    public static func upsertChannel(_ channels: inout [ChannelID: Channel], _ d: ChannelDelta) {
        let prev = channels[d.id]
        var next = prev ?? Channel(id: d.id, parent: d.id == rootChannel ? nil : rootChannel, name: "")
        if let x = d.parent { next.parent = x }
        if let x = d.name { next.name = x }
        if let x = d.description { next.description = x }
        if let x = d.descriptionHash { next.descriptionHash = x }
        if let x = d.position { next.position = x }
        if let x = d.temporary { next.temporary = x }
        if let x = d.maxUsers { next.maxUsers = x }
        if let x = d.links { next.links = x }
        if let x = d.canEnter { next.canEnter = x }
        if let x = d.enterRestricted { next.enterRestricted = x }
        if d.id == rootChannel { next.parent = nil }
        let before = prev?.links ?? []
        var links = next.links
        for l in d.linksAdd ?? [] where !links.contains(l) { links.append(l) }
        let remove = Set(d.linksRemove ?? [])
        links.removeAll { remove.contains($0) || $0 == next.id }
        next.links = links
        next = normalize(next)
        channels[next.id] = next
        // Mirror the change on the other side of each link.
        for l in next.links where !before.contains(l) {
            if var other = channels[l], !other.links.contains(next.id) {
                other.links.append(next.id)
                channels[l] = other
            }
        }
        for l in before where !next.links.contains(l) {
            if var other = channels[l], other.links.contains(next.id) {
                other.links.removeAll { $0 == next.id }
                channels[l] = other
            }
        }
    }

    public static func applyUserDelta(_ prev: User?, _ d: UserDelta) -> User {
        var u = prev ?? User(session: d.session, name: "", channel: rootChannel)
        if let x = d.userId { u.userId = x }
        if let x = d.name { u.name = x }
        if let x = d.channel { u.channel = x }
        if let x = d.mute { u.mute = x }
        if let x = d.deaf { u.deaf = x }
        if let x = d.suppress { u.suppress = x }
        if let x = d.selfMute { u.selfMute = x }
        if let x = d.selfDeaf { u.selfDeaf = x }
        if let x = d.prioritySpeaker { u.prioritySpeaker = x }
        if let x = d.recording { u.recording = x }
        if case .some(let share) = d.screenShare { u.screenShare = share }
        if case .some(let cam) = d.camera { u.camera = cam }
        if let x = d.comment { u.comment = x }
        if let x = d.commentHash { u.commentHash = x }
        if let x = d.avatarHash { u.avatarHash = x }
        if let x = d.fingerprint { u.fingerprint = x }
        if let x = d.bridged { u.bridged = x }
        if let x = d.listening { u.listening = x }
        if let x = d.pluginIdentity { u.pluginIdentity = x }
        if d.listeningAdd != nil || d.listeningRemove != nil {
            var list = u.listening
            for c in d.listeningAdd ?? [] where !list.contains(c) { list.append(c) }
            let remove = Set(d.listeningRemove ?? [])
            list.removeAll { remove.contains($0) }
            u.listening = list
        }
        if let lv = d.listeningVolume { u.listeningVolume = (u.listeningVolume ?? [:]).merging(lv) { _, b in b } }
        return normalize(u)
    }

    // MARK: - Permission selectors (web state/app.ts)

    /// Your permission mask in a channel: what the server told us, else the
    /// root mask for root-only bits and the defaults for the rest. Unknown is
    /// optimistic on purpose: the server has the last word.
    public static func permsIn(_ s: AppState, _ channel: ChannelID) -> UInt32 {
        let root = s.permissions[rootChannel] ?? Perm.defaults
        guard let own = s.permissions[channel] else { return root }
        return (own & ~Perm.rootOnly) | (root & Perm.rootOnly)
    }

    public static func can(_ s: AppState, _ channel: ChannelID, _ perm: UInt32) -> Bool {
        let mask = (perm & Perm.rootOnly) == perm ? (s.permissions[rootChannel] ?? Perm.defaults) : permsIn(s, channel)
        return mask & perm == perm
    }

    public static func permissionKnown(_ s: AppState, _ channel: ChannelID) -> Bool { s.permissions[channel] != nil }
}
