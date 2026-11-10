import Foundation
import Testing

@testable import NeoKit

private func chans(_ list: [Channel]) -> [ChannelID: Channel] {
    Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
}
private func users(_ list: [User]) -> [SessionID: User] {
    Dictionary(list.map { ($0.session, $0) }, uniquingKeysWith: { _, b in b })
}
private func names(_ nodes: [TreeNode]) -> [String] { nodes.map(\.channel.name) }

@Suite("Tree")
struct TreeTests {
    @Test func nestsChannelsByPositionThenNameWithUsers() {
        let t = Tree.build(chans(FakeEngine.channels()), users(FakeEngine.users(selfName: "Zed")))
        #expect(t.root?.channel.name == "Root")
        #expect(names(t.root!.children) == ["Lobby", "Gaming", "Music", "Admins"])
        #expect(names(t.root!.children[1].children) == ["AFK"])
        #expect(t.root!.children[0].users.map(\.name) == ["Alice", "Bob", "Zed"])
        #expect(t.root!.children[1].children[0].depth == 2)
        #expect(t.orphans.isEmpty)
    }

    @Test func listsListenersUnderTheChannelTheyListenTo() {
        var us = FakeEngine.users(selfName: "Zed")
        us[0].listening = [4, 1]  // 1 is their own channel: ignored
        let t = Tree.build(chans(FakeEngine.channels()), users(us))
        let music = t.root!.children.first { $0.channel.name == "Music" }!
        #expect(music.listeners.map(\.name) == ["Zed"])
        #expect(t.root!.children[0].listeners.isEmpty)
    }

    @Test func usersOfAnUnknownChannelGoToTheRoot() {
        var u = FakeEngine.users(selfName: "Zed")[0]
        u.channel = 777
        let t = Tree.build(chans(FakeEngine.channels()), users([u]))
        #expect(t.root!.users.map(\.name) == ["Zed"])
    }

    @Test func survivesCyclesAndMissingParents() {
        var list = FakeEngine.channels()
        let base = list[1]
        func ch(_ id: ChannelID, _ parent: ChannelID, _ name: String) -> Channel {
            var c = base
            c.id = id
            c.parent = parent
            c.name = name
            return c
        }
        list += [ch(10, 11, "A"), ch(11, 10, "B"), ch(12, 99, "Lost"), ch(13, 13, "Self")]
        let t = Tree.build(chans(list), [:])
        let all = t.flattened.map(\.channel.name).sorted()
        #expect(all == ["A", "AFK", "Admins", "B", "Gaming", "Lobby", "Lost", "Music", "Root", "Self"])
        #expect(names(t.orphans).first == "Lost")
    }

    @Test func walksAncestorsAndSubtreesWithCycleGuards() {
        var list = FakeEngine.channels()
        var a = list[1]
        a.id = 10
        a.parent = 11
        a.name = "A"
        var b = list[1]
        b.id = 11
        b.parent = 10
        b.name = "B"
        list += [a, b]
        let m = chans(list)
        #expect(Tree.ancestors(m, 3) == [2, 0])
        #expect(Tree.ancestors(m, 10) == [11])
        #expect(Tree.subtree(m, 2).sorted() == [2, 3])
        #expect(Tree.subtree(m, 10).sorted() == [10, 11])
        #expect(Tree.isWithin(m, 3, 2))
        #expect(!Tree.isWithin(m, 2, 3))
        #expect(Tree.channelPath(m, 3) == "Root / Gaming / AFK")
    }

    @Test func refusesImpossibleReparents() {
        let m = chans(FakeEngine.channels())
        #expect(!Tree.canReparent(m, 2, 3))
        #expect(!Tree.canReparent(m, 2, 2))
        #expect(!Tree.canReparent(m, 0, 1))
        #expect(Tree.canReparent(m, 3, 0))
        #expect(!Tree.canReparent(m, 3, 2))
    }

    @Test func memberOrderPutsYourselfLast() {
        let list = FakeEngine.users(selfName: "Alex")
        let me = list.first { $0.name == "Alex" }!.session
        let order = list.sorted(by: Tree.memberOrder(selfSession: me)).map(\.name)
        #expect(order.last == "Alex")
        #expect(Array(order.dropLast()) == ["Alice", "Bob", "Carol", "Dave", "Frank"])
        #expect(list.sorted(by: Tree.memberOrder(selfSession: nil)).first?.name == "Alex")
    }
}

@Suite("Classic clients")
struct ClassicTests {
    func state(selfIn channel: ChannelID) -> AppState {
        var users = FakeEngine.users(selfName: "Zed")
        users[0].channel = channel
        return Reducer.reduce(AppState(), .event(.sync(SyncSnapshot(
            session: 1, welcomeText: "", rootPermissions: Perm.all, config: FakeEngine.config,
            channels: FakeEngine.channels(), users: users, version: 1))))
    }

    @Test func audienceIncludesHereLinkedAndListening() {
        #expect(Classic.audience(state(selfIn: 1)).isEmpty)
        #expect(Classic.audience(state(selfIn: 2)).map(\.name) == ["Frank"])
        // Music is linked to Gaming, where Frank is.
        #expect(Classic.audience(state(selfIn: 4)).map(\.name) == ["Frank"])
        var s = state(selfIn: 1)
        s.users[6]?.channel = 5
        s.users[6]?.listening = [1]
        let closure = Classic.linkClosure(s.channels, 1)
        #expect(Classic.via(s.users[6]!, here: 1, closure: closure) == .listening)
        #expect(Classic.audience(s).map(\.name) == ["Frank"])
        #expect(Classic.users(s).map(\.name) == ["Frank"])
    }

    @Test func linkClosureFollowsOneSidedLinks() {
        var m = Dictionary(uniqueKeysWithValues: FakeEngine.channels().map { ($0.id, $0) })
        m[4]?.links = []
        #expect(Classic.linkClosure(m, 4) == [2, 4])
    }
}
