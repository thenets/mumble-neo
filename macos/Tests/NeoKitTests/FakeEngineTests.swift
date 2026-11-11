import Foundation
import Testing

@testable import NeoKit

@MainActor
func connectedFake(_ options: FakeEngineOptions = { var o = FakeEngineOptions(); o.script = false; return o }(), name: String = "Zed")
    -> (FakeEngine, ManualScheduler, [EngineEvent], EngineSubscription, () -> [EngineEvent])
{
    let clock = ManualScheduler()
    let engine = FakeEngine(options: options, scheduler: clock)
    final class Log { var events: [EngineEvent] = [] }
    let log = Log()
    let sub = engine.subscribe { log.events.append($0) }
    engine.connect(ConnectOptions(address: "fake:1", name: name))
    clock.advance(1000)
    return (engine, clock, log.events, sub, { log.events })
}

@Suite("FakeEngine")
@MainActor
struct FakeEngineTests {
    @Test func walksThePhasesThenSyncs() {
        let (engine, _, events, sub, _) = connectedFake()
        _ = sub
        let phases = events.compactMap { e -> String? in if case .status(let s) = e { s.phase.rawValue } else { nil } }
        #expect(phases == ["fetching-info", "connecting", "authenticating", "syncing", "connected"])
        guard let snap = events.lazy.compactMap({ e -> SyncSnapshot? in if case .server(.sync(let s)) = e { s } else { nil } }).first else {
            Issue.record("no sync")
            return
        }
        #expect(snap.users.map(\.name).contains("Zed"))
        #expect(snap.channels.count == 6)
        #expect(engine.micStatus.state == .open)
    }

    @Test func refusesTakenNamesAndFailures() {
        let (_, _, events, sub, _) = connectedFake(name: "alice")
        _ = sub
        guard case .status(.idle(let err?))? = events.last else {
            Issue.record("expected idle with an error, got \(String(describing: events.last))")
            return
        }
        #expect(err.code == .nameTaken && err.field == .name)
    }

    @Test func appliesCommandsLikeTheServer() {
        let (engine, _, _, sub, log) = connectedFake()
        _ = sub
        #expect(engine.sendNow(.userState(UserStateChange(channel: 5))) == .failure(CommandError(code: .permissionDenied, message: "permission denied: Enter", permission: Perm.enter, channel: 5)))
        #expect(engine.sendNow(.userState(UserStateChange(channel: 2))) == .success(.none))
        #expect(engine.snapshotUsers.first { $0.session == 1 }?.channel == 2)
        guard case .success(.channel(let id)) = engine.sendNow(.channelCreate(parent: 2, name: "New")) else {
            Issue.record("create failed")
            return
        }
        #expect(engine.sendNow(.channelCreate(parent: 2, name: "bad/name")) == .failure(CommandError(code: .invalidChannelName, message: "invalid channel name")))
        #expect(engine.sendNow(.channelRemove(channel: 0)) == .failure(CommandError(code: .permissionDenied, message: "cannot remove that channel")))
        #expect(engine.sendNow(.channelRemove(channel: id)) == .success(.none))
        #expect(engine.sendNow(.kick(session: 3, reason: "spam")) == .success(.none))
        #expect(engine.snapshotUsers.allSatisfy { $0.session != 3 })
        #expect(engine.sendNow(.register()) == .success(.session(1)))
        #expect(engine.sendNow(.register()) == .failure(CommandError(code: .conflict, message: "already registered")))
        if case .success(.keyLinkCode(let k)) = engine.sendNow(.keyLinkCreate) { #expect(k.code == "FAKE-1234-5678") } else { Issue.record("no link code") }
        #expect(engine.sendNow(.voiceTarget(id: 31, targets: [])) == .failure(CommandError(code: .invalidArgument, message: "voice target id must be 1..30")))
        #expect(engine.sendNow(.text(channels: [2], message: "hi")) == .success(.none))
        #expect(engine.sentTexts == ["hi"])
        if case .success(.permission(let ch, let p)) = engine.sendNow(.permissionQuery(channel: 2)) {
            #expect(ch == 2 && p == Perm.all)
        } else {
            Issue.record("no permission reply")
        }
        // The deltas came through as events, with increasing versions.
        let versions = log().compactMap { e -> UInt64? in
            switch e {
            case .server(.userState(_, _, let v)), .server(.channelState(_, _, let v)), .server(.channelRemoved(_, _, let v)),
                .server(.userRemoved(_, _, _, _, let v)):
                v
            default: nil
            }
        }
        #expect(versions == versions.sorted() && Set(versions).count == versions.count && !versions.isEmpty)
    }

    @Test func aclsChangeYourPermissions() {
        let (engine, _, _, sub, _) = connectedFake()
        _ = sub
        let acl = AclState(channel: 2, inheritAcls: false, groups: [], acls: [AclEntry(group: "all", deny: Perm.speak)])
        #expect(engine.sendNow(.aclSet(acl)) == .success(.none))
        if case .success(.permission(_, let p)) = engine.sendNow(.permissionQuery(channel: 2)) {
            #expect(p == Perm.defaults & ~Perm.speak)
        } else {
            Issue.record("no reply")
        }
    }

    @Test func transmitTogglesSelfMuteAndDeaf() {
        let (engine, _, _, sub, _) = connectedFake()
        _ = sub
        engine.setTransmit(TransmitState(selfMute: true, selfDeaf: true))
        let me = engine.snapshotUsers.first { $0.session == 1 }!
        #expect(me.selfMute && me.selfDeaf)
    }

    @Test func reconnectsWithAFreshSnapshot() {
        let (engine, clock, _, sub, log) = connectedFake()
        _ = sub
        engine.simulateReconnect(ms: 3000)
        #expect(engine.status.phase == .reconnecting)
        clock.advance(3500)
        #expect(engine.status.phase == .connected)
        #expect(log().filter { if case .server(.sync) = $0 { true } else { false } }.count == 2)
    }

    @Test func tofuStopsUntilThePinComes() {
        let clock = ManualScheduler()
        var o = FakeEngineOptions()
        o.script = false
        o.requirePin = FakeEngine.certFingerprint
        let engine = FakeEngine(options: o, scheduler: clock)
        var asked: UntrustedCert?
        let sub = engine.subscribe { if case .untrustedCert(let u) = $0 { asked = u } }
        _ = sub
        engine.connect(ConnectOptions(address: "fake:1", name: "Zed"))
        clock.advance(1000)
        #expect(asked?.fingerprint == FakeEngine.certFingerprint)
        #expect(engine.status == .idle(error: ClientError(code: .certUntrusted, message: "The server's certificate is not trusted.", retriable: false, field: .address)))
        engine.connect(ConnectOptions(address: "fake:1", name: "Zed", pinnedCert: FakeEngine.certFingerprint))
        clock.advance(1000)
        #expect(engine.status.phase == .connected)
    }

    @Test func ambientScriptTalksJoinsAndChats() {
        var o = FakeEngineOptions()
        o.script = true
        let (_, clock, _, sub, log) = connectedFake(o)
        _ = sub
        clock.advance(700 * 22)
        let events = log()
        #expect(events.contains { if case .talking(2, true, _) = $0 { true } else { false } })
        #expect(events.contains { if case .server(.userState(let d, _, _)) = $0 { d.name == "Eve" } else { false } })
        #expect(events.contains { if case .server(.text(let t)) = $0 { t.message == "hey, can you hear me?" } else { false } })
        #expect(events.contains { if case .server(.userRemoved) = $0 { true } else { false } })
        #expect(events.contains { if case .level = $0 { true } else { false } })
    }

    @Test func notConnectedCommandsFail() async {
        let engine = FakeEngine(scheduler: ManualScheduler())
        #expect(await engine.send(.banListGet) == .failure(CommandError(code: .disconnected, message: "not connected")))
    }
}

@Suite("Dialogs")
struct DialogTests {
    @Test func oneAtATimeAndPrunedWhenTheirSubjectGoes() {
        var d = DialogState()
        d.open(.serverInfo)
        d.open(.userInfo(session: 3))
        #expect(d.current == .userInfo(session: 3))
        var s = Reducer.reduce(AppState(), .event(.sync(SyncSnapshot(
            session: 1, welcomeText: "", rootPermissions: Perm.all, config: FakeEngine.config,
            channels: FakeEngine.channels(), users: FakeEngine.users(selfName: "Zed"), version: 1))))
        d.prune(s)
        #expect(d.current == .userInfo(session: 3))
        s = Reducer.reduce(s, .event(.userRemoved(3, reason: .left, actor: 0, message: "", version: 2)))
        d.prune(s)
        #expect(d.current == nil)
        d.open(.acl(channel: 2))
        s = Reducer.reduce(s, .event(.channelRemoved(2, actor: 0, version: 3)))
        d.prune(s)
        #expect(d.current == nil)
        d.open(.serverInfo)
        d.prune(Reducer.reduce(s, .status(.idle)))
        #expect(d.current == nil)
    }

    @Test func kindsTitlesAndImplementedSet() {
        #expect(DialogRoute.channelEdit(channel: nil, parent: 2).title == "Create Channel")
        #expect(DialogRoute.channelEdit(channel: 3, parent: nil).title == "Edit Channel")
        #expect(DialogRoute.kickBan(session: 1, ban: true).kind == "kickBan")
        let implemented: [DialogRoute] = [.serverInfo, .encryption, .classicWarning, .localVolume(session: 2)]
        #expect(implemented.allSatisfy { $0.isImplemented })
        #expect(!DialogRoute.acl(channel: 1).isImplemented)
    }
}

@Suite("Talking and mentions")
struct TalkingTests {
    @Test func edgesOnly() {
        var t = TalkingState()
        let a = t.set(2, talking: true)
        let b = t.set(2, talking: true)
        let c = t.set(2, talking: true, context: .whisper)
        #expect(a && !b && c)
        #expect(t.context(2) == .whisper)
        let d = t.set(2, talking: false)
        let e = t.set(2, talking: false)
        #expect(d && !e)
    }

    @Test func mentions() {
        #expect(Mentions.mentions("hey @alex, look", name: "Alex"))
        #expect(!Mentions.mentions("hey @alexander", name: "alex"))
        // The web's rule: the "@" is optional, word boundaries are letters and numbers.
        #expect(Mentions.mentions("hey alex", name: "alex"))
        #expect(!Mentions.mentions("alexa, play", name: "alex"))
        #expect(!Mentions.mentions("hi 2alex", name: "alex"))
        #expect(Mentions.partial(in: "hi @al", cursor: 6)?.prefix == "al")
        #expect(Mentions.partial(in: "hi @al", cursor: 6)?.range == NSRange(location: 3, length: 3))
        #expect(Mentions.partial(in: "a@b", cursor: 3) == nil)
        #expect(Mentions.partial(in: "hi al", cursor: 5) == nil)
        #expect(Mentions.candidates("a", among: ["Bob", "alice", "Alex"]) == ["Alex", "alice"])
    }
}
