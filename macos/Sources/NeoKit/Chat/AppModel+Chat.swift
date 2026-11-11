// AppModel's chat bookkeeping: the unread inbox, the effects new lines set
// off (notifications and sounds, run by NeoApp), the join and leave cues,
// and keeping a direct conversation open across a reconnect.

import Foundation

extension AppModel {
    /// The conversation on screen.
    public var activeConversation: Conversation? {
        switch chatTarget {
        case .channel, .tree: return .room
        case .user(let s): return state.users[s].map { .direct(ChatPeer.key($0)) }
        }
    }

    /// A person's direct conversation.
    public func conversation(with session: SessionID) -> Conversation? {
        state.users[session].map { .direct(ChatPeer.key($0)) }
    }

    /// Unread direct lines from this person.
    public func unreadDirect(_ session: SessionID) -> Int {
        conversation(with: session).map { inbox.unread.count($0) } ?? 0
    }

    /// The people with a direct conversation to offer in the chat header:
    /// those online you have exchanged direct lines with, plus the one on
    /// screen. In name order.
    public var directPeople: [User] {
        var keys = Set<String>()
        for l in state.chat where l.scope == .direct {
            if case .direct(let k)? = ChatPeer.conversation(of: l) { keys.insert(k) }
        }
        let active: SessionID? = if case .user(let s) = chatTarget { s } else { nil }
        return state.users.values
            .filter { $0.session != state.session && ($0.session == active || keys.contains(ChatPeer.key($0))) }
            .sorted(by: Tree.userOrder)
    }

    /// Show a conversation (a notification's click): the channel chat, or
    /// the direct one with whoever holds that key now. False when they are gone.
    @discardableResult
    public func openConversation(_ c: Conversation) -> Bool {
        switch c {
        case .room:
            if case .user = chatTarget { chatTarget = .channel }
            return true
        case .direct(let key):
            guard let u = state.users.values.first(where: { $0.session != state.session && ChatPeer.key($0) == key }) else { return false }
            chatTarget = .user(u.session)
            return true
        }
    }

    /// Recount what is unread and run what the new lines set off.
    public func refreshChat() {
        let s = settings.settings
        let effects = inbox.update(ChatInbox.Context(
            chat: state.chat, selfSession: state.session, selfName: selfUser?.name, active: activeConversation,
            focused: windowFocused, notifySound: s.notifySound))
        for e in effects { onChatEffect?(e) }
    }

    /// After every reducer step (AppModel.dispatch).
    func chatDidChange(_ a: AppAction, before: AppState) {
        if case .status(.idle) = a {
            inbox.reset(chatSeq: state.chatSeq)
            return
        }
        if case .event(let ev) = a {
            switch ev {
            case .sync:
                // A reconnect renumbers the sessions: keep the direct
                // conversation on screen with the same person, when they are back.
                if case .user(let old) = chatTarget, let u = before.users[old] {
                    let key = ChatPeer.key(u)
                    let again = state.users.values.first { $0.session != state.session && ChatPeer.key($0) == key }
                    chatTarget = again.map { .user($0.session) } ?? .channel
                }
                if selectedUser.map({ state.users[$0] == nil }) == true { selectedUser = nil }
            case .userState, .userRemoved:
                if settings.settings.presenceSound, let cue = Presence.cue(before, state) { onChatEffect?(.sound(cue)) }
            default: break
            }
        }
        if state.chatSeq != before.chatSeq || state.session != before.session { refreshChat() }
    }
}
