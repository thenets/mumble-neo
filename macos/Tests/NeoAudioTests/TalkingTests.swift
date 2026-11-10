// Talking: the store (port of web/src/state/talking.test.ts), the tracker
// (web/src/engine/core.ts talkOn/talkOff, as core.test.ts pins it) and the
// lock-free board between them.
@testable import NeoAudio
import Testing

@MainActor
@Suite("talking store")
struct TalkingStoreTests {
    @Test func notifiesOnlyTheSessionThatChangedAndOnlyOnARealEdge() {
        let t = TalkingStore()
        var two = 0, three = 0, any = 0
        _ = t.subscribe(2) { two += 1 }
        _ = t.subscribe(3) { three += 1 }
        _ = t.subscribeAll { any += 1 }
        #expect(t.set(2, talking: true))
        #expect(!t.set(2, talking: true))
        #expect(two == 1)
        #expect(three == 0)
        #expect(any == 1)
        #expect(t.get(2) == .normal)
        t.set(2, talking: true, context: .whisper)
        #expect(two == 2)
        #expect(t.get(2) == .whisper)
        t.set(3, talking: false)
        #expect(three == 0)
        t.set(2, talking: false)
        #expect(t.get(2) == nil)
        #expect(two == 3)
    }

    @Test func aBurstOfEdgesForOneSpeakerNeverTouchesAnotherSubscriber() {
        let t = TalkingStore()
        var other = 0
        _ = t.subscribe(9) { other += 1 }
        for i in 0..<500 { t.set(4, talking: i % 2 == 0) }
        #expect(other == 0)
    }

    @Test func allIsASnapshotAndClearNotifiesEachTalker() {
        let t = TalkingStore()
        t.set(1, talking: true)
        t.set(2, talking: true, context: .shout)
        let snap = t.all
        #expect(snap == [1: .normal, 2: .shout])
        var one = 0
        _ = t.subscribe(1) { one += 1 }
        t.clear()
        #expect(one == 1)
        #expect(t.all.isEmpty)
        #expect(snap.count == 2)
    }

    @Test func unsubscribeStopsNotifications() {
        let t = TalkingStore()
        var f = 0
        let off = t.subscribe(1) { f += 1 }
        off()
        t.set(1, talking: true)
        #expect(f == 0)
    }

    @Test func applyTurnsASnapshotIntoEdges() {
        let t = TalkingStore()
        var e = t.apply([5: .normal, 6: .whisper])
        #expect(Set(e.map(\.session)) == [5, 6])
        #expect(t.apply([5: .normal, 6: .whisper]).isEmpty)
        e = t.apply([6: .shout])
        #expect(e.contains(.init(session: 5, on: false, context: .normal)))
        #expect(e.contains(.init(session: 6, on: true, context: .shout)))
    }
}

@Suite("talking tracker")
struct TalkingTrackerTests {
    final class Box { var edges: [TalkingTracker.Edge] = [] }

    @Test func edgesWithContextEndOnTerminatorOrTimeout() {
        let b = Box()
        let t = TalkingTracker { b.edges.append($0) }
        t.frame(session: 50, context: .whisper, seq: 10, terminator: false, now: 0)
        t.frame(session: 50, context: .whisper, seq: 12, terminator: false, now: 20)
        #expect(b.edges == [.init(session: 50, on: true, context: .whisper)])
        t.frame(session: 50, context: .whisper, seq: 14, terminator: true, now: 40)
        #expect(b.edges.last == .init(session: 50, on: false, context: .whisper))
        t.frame(session: 51, context: .normal, seq: 1, terminator: false, now: 100)
        #expect(b.edges.last == .init(session: 51, on: true, context: .normal))
        t.tick(now: 349)
        #expect(b.edges.last?.on == true)
        t.tick(now: 351) // > 250 ms without a frame
        #expect(b.edges.last == .init(session: 51, on: false, context: .normal))
    }

    @Test func aStragglerAfterTheTerminatorDoesNotLightItAgain() {
        let b = Box()
        let t = TalkingTracker { b.edges.append($0) }
        t.frame(session: 50, context: .normal, seq: 10, terminator: false, now: 0)
        t.frame(session: 50, context: .normal, seq: 14, terminator: true, now: 10)
        t.frame(session: 50, context: .normal, seq: 12, terminator: false, now: 15)
        #expect(b.edges.last == .init(session: 50, on: false, context: .normal))
        t.frame(session: 50, context: .normal, seq: 300, terminator: false, now: 30)
        #expect(b.edges.last == .init(session: 50, on: true, context: .normal))
    }

    @Test func clearPutsEveryoneOut() {
        let b = Box()
        let t = TalkingTracker { b.edges.append($0) }
        t.frame(session: 1, context: .normal, seq: 0, terminator: false, now: 0)
        t.frame(session: 2, context: .normal, seq: 0, terminator: false, now: 0)
        t.clear()
        #expect(b.edges.filter { !$0.on }.count == 2)
    }

    @Test func boardSnapshot() {
        let board = TalkingBoard(slots: 8)
        board.set(slot: 3, session: 77, talking: true, context: .shout)
        board.set(slot: 5, session: 78, talking: true, context: .normal)
        #expect(board.snapshot() == [77: .shout, 78: .normal])
        board.set(slot: 3, session: 77, talking: false, context: .shout)
        #expect(board.snapshot() == [78: .normal])
        board.clearAll()
        #expect(board.snapshot().isEmpty)
    }
}
