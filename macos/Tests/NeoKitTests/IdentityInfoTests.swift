// Lane 3.4: identity, encryption details, server and user info.

import Foundation
import NeoProto
import Testing

@testable import NeoKit

/// The fake world synced as "Zed" (session 1, in Lobby), edited.
private func synced(root: UInt32 = Perm.all, _ edit: (inout AppState) -> Void = { _ in }) -> AppState {
    var s = Reducer.reduce(AppState(), .event(.sync(SyncSnapshot(
        session: 1, welcomeText: "", rootPermissions: root, config: FakeEngine.config,
        channels: FakeEngine.channels(), users: FakeEngine.users(selfName: "Zed"), version: 1))))
    edit(&s)
    return s
}

@Suite("Info formatting (web ports)")
struct InfoFormatTests {
    @Test func spanAsTheWebSaysIt() {
        #expect(InfoFormat.span(ms: 0) == "0 s")
        #expect(InfoFormat.span(ms: 59_400) == "59 s")
        #expect(InfoFormat.span(ms: 300_000) == "5 min")
        #expect(InfoFormat.span(ms: 3_600_000) == "1 h")
        #expect(InfoFormat.span(ms: 3_600_000 + 20 * 60_000) == "1 h 20 min")
        #expect(InfoFormat.span(ms: 72 * 3_600_000) == "3 days")
        #expect(InfoFormat.span(ms: -5) == "0 s")
    }

    @Test func durationAndSizes() {
        #expect(InfoFormat.duration(secs: 9) == "9 s")
        #expect(InfoFormat.duration(secs: 192) == "3 min 12 s")
        #expect(InfoFormat.duration(secs: 3900) == "1 h 5 min")
        #expect(InfoFormat.kib(131_072) == "128 KiB")
        #expect(InfoFormat.kib(1 << 20) == "1 MiB")
        #expect(InfoFormat.kib(3 << 19) == "1.5 MiB")
    }

    @Test func fingerprintsAndLoss() {
        #expect(InfoFormat.fingerprint("0a1bff") == "0A:1B:FF")
        #expect(InfoFormat.fingerprint("xyz") == "xyz")
        #expect(InfoFormat.fingerprint("abc") == "abc")  // odd length: as is
        let g = InfoFormat.grouped(String(repeating: "ab", count: 32))
        #expect(g.split(separator: "\n").count == 2)
        #expect(g.hasPrefix("abab abab"))
        #expect(InfoFormat.lossPercent(recv: 0, lost: 0) == "–")
        #expect(InfoFormat.lossPercent(recv: 997, lost: 3) == "0.3 %")
    }
}

@Suite("Server info")
struct ServerInfoTests {
    @Test func fromLibneosProto() {
        var p = Libneo_V1_ServerInfo()
        p.name = "neo"
        p.version = "1.2.3"
        p.infoProtocol = 1
        p.sessionProtocol = 2
        p.passwordRequired = true
        p.maxUsers = 50
        p.webtransportURL = "https://h:8443/neo/v1"
        p.hasRelay_p = true
        p.certHashes = [Data(repeating: 0xab, count: 32)]
        p.certNotAfterUnix = 1_900_000_000
        let i = ServerInfoSummary(p)
        #expect(i.certHashes == [Data(repeating: 0xab, count: 32).base64EncodedString()])
        #expect(i.certNotAfter == 1_900_000_000_000)
        #expect(i.hasRelay && i.passwordRequired && i.sessionProtocol == 2)
        p.certNotAfterUnix = 0
        #expect(ServerInfoSummary(p).certNotAfter == nil)
    }

    @Test func rowsAsTheWebDialog() {
        let now: Double = 1_800_000_000_000
        let info = ServerInfoSummary(
            name: "neo", version: "1.2.3", maxUsers: 0, webtransportURL: "https://h:8443/neo/v1", certHashes: ["AAA=", "BBB="],
            certNotAfter: now + 3 * 24 * 3_600_000)
        var c = ServerConfig()
        c.maxUsers = 20
        let rows = ServerInfoRows.server(info, online: 4, config: c, now: now)
        let v = { (k: String) in rows.first { $0.label == k }?.value }
        #expect(v("Online") == "4 / 20")
        #expect(v("Password") == "none")
        #expect(v("Certificate")?.hasPrefix("self-signed, pinned by hash · expires in 3 days") == true)
        #expect(v("Current hash") == "AAA=" && v("Next hash") == "BBB=")
        #expect(rows.first { $0.label == "Address" }?.copyable == true)
        let ca = ServerInfoRows.server(ServerInfoSummary(name: "n", version: "v", maxUsers: 9), online: 1, config: nil, now: now)
        #expect(ca.first { $0.label == "Certificate" }?.value == "CA-signed")
        #expect(ca.first { $0.label == "Online" }?.value == "1 / 9")

        #expect(ServerInfoRows.title(config: nil, info: nil) == "Server")
        #expect(ServerInfoRows.title(config: c, info: info) == "neo")
        #expect(ServerInfoRows.subtitle(info) == "mumble-neo 1.2.3 · protocol 1")
    }

    @Test func limits() {
        var c = FakeEngine.config
        c.channelNestingLimit = 0
        c.maxListenersPerUser = 0
        c.suggestPushToTalk = true
        let rows = ServerInfoRows.limits(c)
        let v = { (k: String) in rows.first { $0.label == k }?.value }
        #expect(v("Channel depth") == "∞")
        #expect(v("Listeners") == "unlimited")
        #expect(v("Suggests") == "push to talk")
        #expect(v("Bandwidth")?.hasSuffix("kbit/s per speaker") == true)
    }

    @Test @MainActor func theFakeEngineKnowsItOnlyWhileConnected() {
        var o = FakeEngineOptions()
        o.script = false
        let clock = ManualScheduler()
        let engine = FakeEngine(options: o, scheduler: clock)
        #expect(engine.serverInfo == nil)
        engine.connect(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        #expect(engine.serverInfo?.name == "Fake Server")
    }
}

@Suite("Encryption details")
struct EncryptionInfoTests {
    @Test func classicRowsAudienceFirst() {
        // Frank (classic) is in Gaming; Zed is in Lobby: not in the audience.
        var s = synced()
        var rows = EncryptionInfo.rows(s)
        #expect(rows.map(\.user.name) == ["Frank"])
        #expect(rows[0].via == nil && rows[0].tag == "not in your audience")
        #expect(rows[0].whereText == "In Root / Gaming")
        #expect(EncryptionInfo.description(s) == "Voice in this channel is end-to-end encrypted.")

        // Zed moves to Music, linked to Gaming: Frank can hear.
        s = synced { $0.users[1]?.channel = 4 }
        rows = EncryptionInfo.rows(s)
        #expect(rows[0].via == .linked && rows[0].tag == "can hear you")
        #expect(rows[0].whereText == "In Root / Gaming, linked to this channel")
        #expect(EncryptionInfo.description(s) == "Voice in this channel is not end-to-end encrypted.")

        // A second classic user listening to Lobby comes first while Zed is in Lobby.
        s = synced {
            $0.users[3]?.bridged = true
            $0.users[3]?.channel = 5
            $0.users[3]?.listening = [1]
        }
        rows = EncryptionInfo.rows(s)
        #expect(rows.map(\.user.name) == ["Bob", "Frank"])
        #expect(rows[0].whereText == "Listening to Root / Lobby")
    }

    @Test func noClassicUsers() {
        let s = synced { $0.users[6]?.bridged = false }
        #expect(EncryptionInfo.rows(s).isEmpty)
    }
}

@Suite("User info")
struct UserInfoTests {
    func stats(recv: UInt32, lost: UInt32, srecv: UInt32, slost: UInt32, rtt: Float = 20, bw: UInt32 = 40_000) -> UserStats {
        UserStats(
            session: 2, fingerprint: "ab", clientName: "c", clientVersion: "1", os: "x", onlineSecs: 60, idleSecs: 0, bandwidth: bw,
            fromClient: PingStats(dgramRecv: recv, dgramLost: lost, dgramLate: 0, dgramReordered: 0, rttMs: rtt, rttVarMs: 1),
            fromServer: UserStats.FromServer(dgramRecv: srecv, dgramLost: slost, quicRttUs: 15_000), registered: true)
    }

    @Test func historyComputesLossPerInterval() {
        var h = UserStatsHistory(capacity: 3)
        h.add(stats(recv: 100, lost: 0, srecv: 100, slost: 0), at: 0)
        #expect(h.samples[0].lossToClient == nil)  // no interval yet
        #expect(h.samples[0].pingMs == 20 && h.samples[0].serverPingMs == 15 && h.samples[0].kbps == 40)
        h.add(stats(recv: 190, lost: 10, srecv: 200, slost: 0), at: 2)
        #expect(h.samples[1].lossToClient == 10)
        #expect(h.samples[1].lossToServer == 0)
        // A reconnect resets the counters: no loss figure for that interval.
        h.add(stats(recv: 5, lost: 0, srecv: 5, slost: 0), at: 4)
        #expect(h.samples[2].lossToClient == nil)
        h.add(stats(recv: 10, lost: 0, srecv: 10, slost: 0), at: 6)
        #expect(h.samples.count == 3 && h.samples.first?.t == 2)
    }

    @Test func rowsAndFlags() {
        let s = stats(recv: 997, lost: 3, srecv: 10, slost: 0)
        let packets = UserInfoModel.packetRows(s)
        #expect(packets.first { $0.0 == "Lost" }?.1 == "3 (0.3 %)")
        #expect(packets.first { $0.0 == "Ping" }?.1 == "20.0 ms ± 1.0")
        #expect(packets.first { $0.0 == "Ping" }?.2 == "15.0 ms")
        #expect(packets.first { $0.0 == "Late" }?.2 == "–")
        var u = User(session: 2, userId: 7, name: "A", channel: 1)
        let id = UserInfoModel.identityRows(s, user: u)
        #expect(id.first { $0.label == "Registered" }?.value == "yes (#7)")
        #expect(id.first { $0.label == "Address" } == nil)
        #expect(UserInfoModel.connectionRows(s).first { $0.label == "Bandwidth" }?.value == "40.0 kbit/s")
        u.mute = true
        u.prioritySpeaker = true
        #expect(UserInfoModel.flags(u) == ["server muted", "priority speaker"])
    }

    @Test @MainActor func pollsTheEngine() async {
        let (model, _, clock) = makeModel()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        let m = UserInfoModel(model: model, session: 2)
        #expect(m.name == "Alice")
        await m.refresh()
        await m.refresh()
        #expect(m.stats?.clientName == "mumble-neo-web")
        #expect(m.history.samples.count == 2)
        #expect(m.error == nil)
        let gone = UserInfoModel(model: model, session: 99)
        #expect(gone.name == "session 99")
        await gone.refresh()
        #expect(gone.stats == nil)
    }
}

@MainActor
private func makeModel() -> (AppModel, FakeEngine, ManualScheduler) {
    var o = FakeEngineOptions()
    o.script = false
    let clock = ManualScheduler()
    let engine = FakeEngine(options: o, scheduler: clock)
    let storage = MemoryStorage()
    let model = AppModel(
        engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
    return (model, engine, clock)
}

@Suite("Identity dialog")
@MainActor
struct IdentityModelTests {
    @Test func registerThenLinkCodeAndKeys() async {
        let (model, _, clock) = makeModel()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        let m = IdentityModel(model: model)
        #expect(!m.registered)
        #expect(m.accountLine == "not registered")
        await m.loadKeys()
        #expect(m.keys == nil)  // nothing to list while unregistered

        await m.register()
        #expect(m.registered)
        #expect(m.accountLine.hasPrefix("registered as Zed (#"))
        #expect(model.toasts.last?.message.hasPrefix("You are registered") == true)

        await m.loadKeys()
        #expect(m.keys == [FakeEngine.fingerprint])
        #expect(!m.canRemove)  // the last key

        await m.createCode()
        let code = try! #require(m.code)
        #expect(code.code == "FAKE-1234-5678")
        #expect(m.codeLeft(now: code.expiresAt - 5000) == 5000)
        #expect(m.codeLeft(now: code.expiresAt + 1) == 0)
    }

    @Test func removeAsksFirst() async {
        let (model, _, clock) = makeModel()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        let m = IdentityModel(model: model)
        await m.register()
        await m.loadKeys()
        let fp = FakeEngine.fingerprint
        // identity() is async in AppModel's init; give it a turn.
        for _ in 0..<10 where model.identity == nil { await Task.yield() }
        #expect(m.removeLabel(fp) == "Remove")
        await m.pressRemove(fp)
        #expect(m.confirmKey == fp)
        #expect(m.removeLabel(fp) == "Sign this \(ClientIdentity.device()) out?")
        await m.pressRemove(fp)  // the fake refuses the last key
        #expect(m.confirmKey == nil)
        #expect(m.keys == [fp])
        #expect(model.toasts.last?.kind == .error)
    }

    @Test func selfRegisterPermission() async {
        let (model, _, clock) = makeModel()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        let m = IdentityModel(model: model)
        #expect(m.canSelfRegister == true)  // the sync carries root's permissions
    }
}

@Suite("Admin token")
struct AdminTokenTests {
    @Test func reachesLibneo() {
        let o = LiveEngine.coreOptions(ConnectOptions(address: " h:1 ", name: "boss", adminToken: "tok", linkCode: nil))
        #expect(o.adminToken == "tok")
        #expect(o.linkCode == "")
        #expect(LiveEngine.coreOptions(ConnectOptions(address: "h", name: "x")).adminToken == "")
    }
}
