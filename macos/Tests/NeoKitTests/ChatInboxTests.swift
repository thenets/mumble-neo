import Foundation
import Testing

@testable import NeoKit

@Suite("Chat: mentions")
struct MentionTests {
    @Test func rangesIncludeTheAtSign() {
        let t = "hi @Zed and zed"
        let r = Mentions.ranges(of: "zed", in: t)
        #expect(r.map { String(t[$0]) } == ["@Zed", "zed"])
        #expect(Mentions.ranges(of: "zed", in: "zedd zed_x").map { _ in 1 }.count == 1)  // "_" is a boundary, as on the web
        #expect(Mentions.ranges(of: " ", in: "a b").isEmpty)
    }

    @Test func highlightsYourNameBareAndOthersWithTheAt() {
        let t = "Zed: ask @Ann Lee, not Ann"
        let h = Mentions.highlights(in: t, names: ["Ann", "Ann Lee", "Bob"], selfName: "Zed")
        #expect(h.map { String(t[$0.range]) } == ["Zed", "@Ann Lee"])
        #expect(h.map(\.kind) == [.you, .someone])
    }
}

@Suite("Chat: inbox")
struct ChatInboxTests {
    static let me: SessionID = 1
    var seq = 0

    mutating func line(_ from: SessionID, _ text: String, _ scope: ChatLine.Scope = .channel, target: UInt32? = 1, peer: String? = nil) -> ChatLine {
        seq += 1
        return ChatLine(id: seq, from: from == Self.me ? "Zed" : "P\(from)", fromSession: from, text: text, scope: scope, targetId: target, at: 0, peer: peer)
    }

    func ctx(_ chat: [ChatLine], active: Conversation? = .room, focused: Bool, sound: Bool = true) -> ChatInbox.Context {
        ChatInbox.Context(chat: chat, selfSession: Self.me, selfName: "Zed", active: active, focused: focused, notifySound: sound)
    }

    @Test mutating func countsWhileAwayAndClearsWhatComesOnScreen() {
        var inbox = ChatInbox()
        var chat = [line(0, "welcome", .system), line(Self.me, "mine"), line(2, "hello")]
        #expect(inbox.update(ctx(chat, focused: true)).isEmpty)
        #expect(inbox.unread.total == 0)

        chat += [line(2, "one", target: 1), line(3, "two", target: 5), line(4, "psst", .direct, target: 4, peer: "fp:44")]
        let effects = inbox.update(ctx(chat, focused: false))
        #expect(inbox.unread.count(.room) == 2)
        #expect(inbox.unread.channels == [1: 1, 5: 1])
        #expect(inbox.unread.count(.direct("fp:44")) == 1)
        #expect(inbox.unread.total == 3)
        // One notification (the direct line), one sound for the batch.
        #expect(effects.count == 2)
        guard case .notify(let n) = effects[0] else {
            Issue.record("expected a notification first")
            return
        }
        #expect(n.kind == .direct && n.from == "P4" && n.conversation == .direct("fp:44"))
        #expect(effects[1] == .sound(.message))

        // Focus back on the channel: its lines are read, the direct one is not.
        #expect(inbox.update(ctx(chat, focused: true)).isEmpty)
        #expect(inbox.unread.total == 1)
        #expect(inbox.unread.channels.isEmpty)
        // Opening the direct conversation reads it.
        _ = inbox.update(ctx(chat, active: .direct("fp:44"), focused: true))
        #expect(inbox.unread.total == 0)
    }

    @Test mutating func mentionsNotifyAndMark() {
        var inbox = ChatInbox()
        let chat = [line(2, "hey zed, look"), line(2, "unrelated"), line(Self.me, "@Zed talking to myself")]
        let effects = inbox.update(ctx(chat, focused: false, sound: false))
        #expect(effects.count == 1)
        if case .notify(let n)? = effects.first { #expect(n.kind == .mention && n.lineId == 1) }
        #expect(inbox.unread.mentioned == [.room])
        #expect(inbox.unread.count(.room) == 2)
    }

    @Test mutating func focusedSaysNothingAndOldLinesNeverRingAgain() {
        var inbox = ChatInbox()
        var chat = [line(2, "a", .direct, peer: "fp:2")]
        #expect(inbox.update(ctx(chat, focused: true)).isEmpty)  // focused: no notification, though unread
        #expect(inbox.unread.total == 1)
        #expect(inbox.update(ctx(chat, focused: false)).isEmpty)  // losing focus does not replay it
        chat.append(line(Self.me, "reply", .direct, peer: "fp:2"))
        #expect(inbox.update(ctx(chat, focused: false)).isEmpty)  // your own line
    }

    @Test mutating func resetForgetsEverything() {
        var inbox = ChatInbox()
        let chat = [line(2, "a"), line(3, "b")]
        _ = inbox.update(ctx(chat, focused: false))
        #expect(inbox.unread.total == 2)
        inbox.reset(chatSeq: seq)
        #expect(inbox.unread.total == 0)
        // The chat was cleared with it; new lines count from here.
        let next = [line(2, "c")]
        _ = inbox.update(ctx(next, active: nil, focused: false))
        #expect(inbox.unread.total == 1)
    }
}

@Suite("Chat: presence and sounds")
struct PresenceAndSoundTests {
    func state(_ users: [(SessionID, ChannelID)], synced: Bool = true) -> AppState {
        var s = AppState()
        s.synced = synced
        s.session = 1
        for (sess, ch) in users { s.users[sess] = User(session: sess, name: "u\(sess)", channel: ch) }
        return s
    }

    @Test func cues() {
        let base = state([(1, 0), (2, 3)])
        #expect(Presence.cue(base, state([(1, 0), (2, 0)])) == .join)
        #expect(Presence.cue(state([(1, 0), (2, 0)]), base) == .leave)
        #expect(Presence.cue(state([(1, 0), (2, 0)]), state([(1, 0)])) == .leave)  // disconnected
        #expect(Presence.cue(base, state([(1, 3), (2, 3)])) == nil)  // you moved
        #expect(Presence.cue(state([(1, 0)], synced: false), state([(1, 0), (2, 0)])) == nil)
        #expect(Presence.cue(state([(1, 0), (3, 0)]), state([(1, 0), (2, 0)])) == .join)  // join wins
    }

    @Test func soundsMatchTheWebTones() {
        let rate = 44_100.0
        let beep = ChatSounds.samples(.message, rate: rate)
        #expect(beep.count == Int(0.2 * rate))
        let peak = beep.map { abs($0) }.max() ?? 0
        #expect(peak > 0.07 && peak <= 0.08)
        // Faded out by the end of its step.
        #expect(beep.suffix(200).map { abs($0) }.max()! < 0.001)
        let join = ChatSounds.samples(.join, rate: rate)
        #expect(join.count == 2 * Int((0.11 * rate).rounded()))
        #expect(ChatSounds.tones(.join).freqs == [587, 880] && ChatSounds.tones(.leave).freqs == [880, 587])

        let wav = ChatSounds.wav(beep)
        #expect(wav.count == 44 + beep.count * 2)
        #expect(String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
        #expect(String(decoding: wav[8..<16], as: UTF8.self) == "WAVEfmt ")
    }
}

@Suite("Chat: AppModel")
@MainActor
struct ChatModelTests {
    func make() -> (AppModel, FakeEngine, ManualScheduler) {
        var o = FakeEngineOptions()
        o.script = false
        let clock = ManualScheduler()
        let engine = FakeEngine(options: o, scheduler: clock)
        let storage = MemoryStorage()
        let model = AppModel(engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        return (model, engine, clock)
    }

    @Test func directLinesFollowThePersonAcrossARenumberingReconnect() {
        let (model, engine, _) = make()
        let alice = model.state.users[2]!
        engine.inject(.text(TextMessage(actor: 2, sessions: [FakeEngine.selfSession], message: "hi Zed")))
        model.chatTarget = .user(2)
        #expect(model.visibleChat.map(\.text) == ["hi Zed"])

        // The server comes back with new session numbers; Alice is 20 now.
        var users = model.state.users.values.map { u -> User in
            var u = u
            u.session = u.session == 2 ? 20 : u.session + 30
            return u
        }
        users.removeAll { $0.session == 33 }
        engine.inject(.sync(SyncSnapshot(
            session: FakeEngine.selfSession + 30, welcomeText: "", rootPermissions: 0, config: model.state.config ?? ServerConfig(),
            channels: Array(model.state.channels.values), users: users, version: 1)))
        #expect(model.state.users[20]?.fingerprint == alice.fingerprint)
        #expect(model.chatTarget == .user(20))
        #expect(model.visibleChat.map(\.text) == ["hi Zed"])
        #expect(model.state.chat.contains { $0.text == "Reconnected." })
    }

    @Test func unreadEffectsAndPresence() {
        let (model, engine, _) = make()
        var effects: [ChatEffect] = []
        model.onChatEffect = { effects.append($0) }
        model.windowFocused = false
        engine.inject(.text(TextMessage(actor: 3, sessions: [FakeEngine.selfSession], message: "psst")))
        engine.inject(.text(TextMessage(actor: 2, channels: [1], message: "@Zed you there?")))
        #expect(model.inbox.unread.total == 2)
        #expect(model.unreadDirect(3) == 1)
        #expect(model.directPeople.map(\.name) == ["Bob"])
        let kinds = effects.compactMap { if case .notify(let n) = $0 { n.kind } else { nil } }
        #expect(kinds == [.direct, .mention])
        #expect(effects.filter { $0 == .sound(.message) }.count == 2)

        // Back in the window: the channel chat on screen is read.
        model.windowFocused = true
        #expect(model.inbox.unread.total == 1)
        model.chatTarget = .user(3)
        #expect(model.inbox.unread.total == 0)

        // Carol (channel 2) comes into yours: the join cue.
        effects = []
        engine.inject(.userState(UserDelta(session: 4, channel: 1), actor: 4, version: 50))
        #expect(effects == [.sound(.join)])
        model.settings.update { $0.presenceSound = false }
        engine.inject(.userState(UserDelta(session: 4, channel: 2), actor: 4, version: 51))
        #expect(effects == [.sound(.join)])
    }

    @Test func yourOwnLinesStayReadAfterARenumberingReconnect() async {
        let (model, engine, _) = make()
        #expect(await model.sendChat("mine", to: .channel).value)
        #expect(await model.sendChat("mine too", to: .user(2)).value)
        model.windowFocused = false
        let users = model.state.users.values.map { u -> User in
            var u = u
            u.session += 40
            return u
        }
        engine.inject(.sync(SyncSnapshot(
            session: FakeEngine.selfSession + 40, welcomeText: "", rootPermissions: 0, config: model.state.config ?? ServerConfig(),
            channels: Array(model.state.channels.values), users: users, version: 1)))
        #expect(model.inbox.unread.total == 0)
    }

    @Test func sendingADirectMessageFilesItUnderThePerson() async {
        let (model, _, _) = make()
        let ok = await model.sendChat("hello Bob", to: .user(3)).value
        #expect(ok)
        let l = model.state.chat.last!
        #expect(l.scope == .direct && l.peer == ChatPeer.key(model.state.users[3]!))
        model.chatTarget = .user(3)
        #expect(model.visibleChat.map(\.text) == ["hello Bob"])
        #expect(model.inbox.unread.total == 0)
        model.disconnect()
        #expect(model.state.chat.isEmpty && model.inbox.unread.total == 0)
    }
}
