import Foundation
import Testing

@testable import NeoKit

private func synced(_ state: AppState = AppState(), welcome: String = "Hi") -> AppState {
    Reducer.reduce(
        state,
        .event(.sync(SyncSnapshot(
            session: 1, welcomeText: welcome, rootPermissions: Perm.all, config: FakeEngine.config,
            channels: FakeEngine.channels(), users: FakeEngine.users(selfName: "Zed"), version: 10))))
}

private let reconnecting = AppAction.status(
    .reconnecting(attempt: 1, retryAt: 0, lastError: ClientError(code: .closed, message: "x", retriable: true)))

private func ev(_ e: ServerEvent) -> AppAction { .event(e) }

@Suite("Reducer: snapshot")
struct ReducerSnapshotTests {
    @Test func replacesTheWorld() {
        let s = synced()
        #expect(s.synced)
        #expect(s.session == 1)
        #expect(s.users[1]?.name == "Zed")
        #expect(s.channels.count == 6)
        #expect(s.permissions[rootChannel] == Perm.all)
        #expect(s.version == 10)
        #expect(s.chat.map(\.text) == ["Hi"])
    }

    @Test func secondSnapshotReplacesEverythingAndLogsReconnected() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 99, name: "Ghost", channel: 1), actor: 0, version: 11)))
        s = Reducer.reduce(s, reconnecting)
        #expect(s.users[99] != nil)  // the stale world stays under the banner
        s = synced(s)
        #expect(s.users[99] == nil)
        #expect(s.version == 10)
        #expect(s.chat.last?.text == "Reconnected.")
        #expect(s.chat.filter { $0.text == "Hi" }.count == 1)
    }

    @Test func welcomeOpensTheChatOncePerJoin() {
        let s = synced(welcome: "**Hello** there")
        #expect(s.chat.count == 1)
        #expect(s.chat[0].scope == .system && s.chat[0].from == "server" && s.chat[0].welcome)
        #expect(synced(welcome: "  ").chat.isEmpty)
    }

    @Test func reconnectRepeatsTheWelcomeOnlyWhenChanged() {
        var s = synced(welcome: "Hi")
        s = synced(Reducer.reduce(s, reconnecting), welcome: "Hi")
        #expect(s.chat.filter(\.welcome).count == 1)
        s = synced(Reducer.reduce(s, reconnecting), welcome: "New rules")
        #expect(s.chat.map(\.text) == ["Hi", "Reconnected.", "Reconnected.", "New rules"])
        #expect(s.chat[3].welcome)
        s = Reducer.reduce(s, .status(.idle))
        s = synced(s, welcome: "New rules")
        #expect(s.chat.map(\.text) == ["New rules"])
    }

    @Test func idleClearsTheWorldAndKeepsTheError() {
        var s = synced()
        s = Reducer.reduce(s, .status(.idle(error: ClientError(code: .kicked, message: "You were kicked.", retriable: false))))
        #expect(!s.synced)
        #expect(s.users.isEmpty)
        #expect(s.joinError?.code == .kicked)
        s = Reducer.reduce(s, .connecting)
        #expect(s.joinError == nil)
    }
}

@Suite("Reducer: deltas")
struct ReducerDeltaTests {
    @Test func upsertsUsersMergingOnlyPresentFields() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 2, channel: 4, selfMute: true), actor: 2, version: 11)))
        let alice = s.users[2]!
        #expect(alice.channel == 4)
        #expect(alice.selfMute)
        #expect(alice.name == "Alice")
        #expect(alice.comment == "Usually around in the evening.")
    }

    @Test func addsAJoiningUserAndLogsIt() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 7, name: "Eve", channel: 1), actor: 0, version: 11)))
        #expect(s.users[7]?.name == "Eve")
        #expect(s.users[7]?.mute == false)
        #expect(s.users[7]?.listening == [])
        #expect(s.chat.last?.text == "Eve connected.")
    }

    @Test func listeningAddRemoveAndEmptyAvatarHash() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 1, avatarHash: Data([1]), listeningAdd: [2, 4]), actor: 1, version: 11)))
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 1, avatarHash: Data(), listeningRemove: [2]), actor: 1, version: 12)))
        #expect(s.users[1]?.listening == [4])
        #expect(s.users[1]?.avatarHash == nil)
    }

    @Test func userIdZeroIsUnregistered() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 7, userId: 0, name: "Guest", channel: 1), actor: 0, version: 11)))
        #expect(s.users[7]?.userId == nil)
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 7, userId: 12), actor: 0, version: 12)))
        #expect(s.users[7]?.userId == 12)
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 7, userId: 0), actor: 0, version: 13)))
        #expect(s.users[7]?.userId == nil)
    }

    @Test func removesUsersAndLogsKicksWithTheActor() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userRemoved(3, reason: .kicked, actor: 2, message: "spam", version: 11)))
        #expect(s.users[3] == nil)
        #expect(s.chat.last?.text == "Bob was kicked by Alice: spam.")
    }

    @Test func ignoresStaleOrDuplicateDeltas() {
        var s = synced()
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 2, channel: 4), actor: 2, version: 11)))
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 2, channel: 2), actor: 2, version: 11)))
        s = Reducer.reduce(s, ev(.userState(UserDelta(session: 2, channel: 3), actor: 2, version: 5)))
        #expect(s.users[2]?.channel == 4)
    }

    @Test func upsertsChannelsAndKeepsLinksSymmetric() {
        var s = synced()
        s = Reducer.reduce(s, ev(.channelState(ChannelDelta(id: 1, linksAdd: [5]), actor: 1, version: 11)))
        #expect(s.channels[1]?.links == [5])
        #expect(s.channels[5]?.links == [1])
        s = Reducer.reduce(s, ev(.channelState(ChannelDelta(id: 5, linksRemove: [1]), actor: 1, version: 12)))
        #expect(s.channels[1]?.links == [])
        #expect(s.channels[5]?.links == [])
    }

    @Test func createsAChannelAndRenamesIt() {
        var s = synced()
        s = Reducer.reduce(s, ev(.channelState(ChannelDelta(id: 50, parent: 2, name: "New"), actor: 1, version: 11)))
        #expect(s.channels[50]?.parent == 2)
        #expect(s.channels[50]?.name == "New")
        #expect(s.channels[50]?.links == [])
        #expect(s.channels[50]?.canEnter == true)
        s = Reducer.reduce(s, ev(.channelState(ChannelDelta(id: 50, name: "Renamed"), actor: 1, version: 12)))
        #expect(s.channels[50]?.parent == 2)
        #expect(s.channels[50]?.name == "Renamed")
    }

    @Test func removingAChannelRemovesItsSubtreeLinksAndPermissions() {
        var s = synced()
        s = Reducer.reduce(s, .permission(channel: 3, permissions: 1))
        s = Reducer.reduce(s, ev(.channelRemoved(2, actor: 1, version: 11)))
        #expect(s.channels[2] == nil)
        #expect(s.channels[3] == nil)  // AFK was under Gaming
        #expect(s.channels[4]?.links == [])
        #expect(s.permissions[3] == nil)
    }

    @Test func flushDropsEveryCachedMaskThenRecordsTheOneItCarries() {
        var s = synced()
        let epoch = s.permEpoch
        s = Reducer.reduce(s, .permission(channel: 2, permissions: 0xf))
        s = Reducer.reduce(s, ev(.permission(channel: 4, permissions: 0x3 | Perm.cached, flush: true)))
        #expect(s.permissions[2] == nil)
        #expect(s.permissions[rootChannel] == nil)
        #expect(s.permissions[4] == 0x3)
        #expect(s.permEpoch == epoch + 1)
    }

    @Test func flushCarryingTheRootMaskReplacesRoot() {
        var s = synced()
        s = Reducer.reduce(s, .permission(channel: 2, permissions: 0xf))
        s = Reducer.reduce(s, ev(.permission(channel: rootChannel, permissions: Perm.kick | Perm.cached, flush: true)))
        #expect(s.permissions[rootChannel] == Perm.kick)
        #expect(s.permissions[2] == nil)
    }

    @Test func bareFlushLeavesRootUnknownNotZero() {
        var s = synced()
        s = Reducer.reduce(s, ev(.permission(channel: rootChannel, permissions: 0, flush: true)))
        #expect(s.permissions[rootChannel] == nil)
    }

    @Test func stripsTheCachedBit() {
        var s = Reducer.reduce(
            AppState(),
            ev(.sync(SyncSnapshot(
                session: 1, welcomeText: "", rootPermissions: Perm.all | Perm.cached, config: FakeEngine.config,
                channels: FakeEngine.channels(), users: FakeEngine.users(selfName: "Zed"), version: 1))))
        #expect(s.permissions[rootChannel] == Perm.all)
        s = Reducer.reduce(s, ev(.permission(channel: 2, permissions: 0xf | Perm.cached, flush: false)))
        #expect(s.permissions[2] == 0xf)
        s = Reducer.reduce(s, .permission(channel: 3, permissions: 0x3 | Perm.cached))
        #expect(s.permissions[3] == 0x3)
    }

    @Test func permissionSelectorsUseRootForRootOnlyBits() {
        var s = synced()
        s = Reducer.reduce(s, .permission(channel: 2, permissions: Perm.enter))
        #expect(Reducer.can(s, 2, Perm.enter))
        #expect(!Reducer.can(s, 2, Perm.write))
        #expect(Reducer.can(s, 2, Perm.kick))  // root-only: from root's mask
        #expect(Reducer.can(s, 3, Perm.write))  // unknown: root's mask
        var empty = AppState()
        empty.permissions = [:]
        #expect(Reducer.can(empty, 1, Perm.speak))  // defaults
        #expect(!Reducer.can(empty, 1, Perm.kick))
    }
}

@Suite("Reducer: chat")
struct ReducerChatTests {
    @Test func filesTextByScope() {
        var s = synced()
        s = Reducer.reduce(s, ev(.text(TextMessage(actor: 2, channels: [1], message: "hey"))))
        s = Reducer.reduce(s, ev(.text(TextMessage(actor: 4, sessions: [1], message: "psst"))))
        s = Reducer.reduce(s, ev(.text(TextMessage(actor: 2, trees: [0], message: "all", attachments: [Data([9])]))))
        let a = s.chat[1]
        let b = s.chat[2]
        let c = s.chat[3]
        #expect(a.from == "Alice" && a.scope == .channel && a.targetId == 1 && a.text == "hey")
        #expect(b.from == "Carol" && b.scope == .direct && b.targetId == 4)
        #expect(c.scope == .tree && c.targetId == 0)
        #expect(c.attachments.count == 1)
    }

    @Test func capsTheLog() {
        var s = synced(welcome: "")
        for i in 0..<(AppState.maxChatLines + 25) { s = Reducer.reduce(s, .system("line \(i)")) }
        #expect(s.chat.count == AppState.maxChatLines)
        #expect(s.chat[0].text == "line 25")
        #expect(s.chat.last?.id == AppState.maxChatLines + 25)
    }
}

@Suite("Reducer: server settings")
struct ReducerConfigTests {
    @Test func resentConfigReplacesConfigAndANewWelcomeOpensInTheChat() {
        var s = synced(welcome: "Hi")
        var config = FakeEngine.config
        config.serverName = "Den"
        config.maxUsers = 3
        s = Reducer.reduce(s, ev(.config(config, welcomeText: "**New** welcome", actor: 2)))
        #expect(s.config == config)
        #expect(s.welcomeText == "**New** welcome")
        #expect(s.chat.last?.text == "**New** welcome" && s.chat.last?.welcome == true)
        #expect(s.version == 10)
    }

    @Test func leavesTheWelcomeAloneWithoutOne() {
        var s = synced(welcome: "Hi")
        let lines = s.chat.count
        var c = FakeEngine.config
        c.textMessageLength = 10
        s = Reducer.reduce(s, ev(.config(c, welcomeText: nil, actor: nil)))
        #expect(s.config?.textMessageLength == 10)
        #expect(s.welcomeText == "Hi")
        s = Reducer.reduce(s, ev(.config(FakeEngine.config, welcomeText: "Hi", actor: nil)))
        #expect(s.chat.count == lines)
        s = Reducer.reduce(s, ev(.config(FakeEngine.config, welcomeText: "", actor: nil)))
        #expect(s.welcomeText == "")
        #expect(s.chat.count == lines)
        s = synced(s, welcome: "")
        #expect(s.chat.filter(\.welcome).count == 1)
    }
}
