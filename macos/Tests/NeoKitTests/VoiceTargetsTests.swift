// Whisper and shout: the editor's helpers (web voiceTargets.ts and its
// tests), the transmit arbiter (web hotkeys.ts flush), AppModel's
// startWhisper / stopWhisper / whisperTo / shoutTo, and local volumes.

import Foundation
import Testing

@testable import NeoKit

@Suite("VoiceTargetEditing")
struct VoiceTargetEditingTests {
    typealias E = VoiceTargetEditing

    @Test func nextFreeIdAndKeyConflicts() {
        let list = [VoiceTargetBinding(id: 1, label: "a", key: "F5"), VoiceTargetBinding(id: 3, label: "b", key: "KeyQ")]
        #expect(E.nextFreeTargetId(list) == 2)
        #expect(E.nextFreeTargetId((1...30).map { VoiceTargetBinding(id: $0, label: "") }) == nil)
        #expect(E.keyConflict(list, id: 3, key: "F5") == 1)
        #expect(E.keyConflict(list, id: 1, key: "F5") == nil)
        #expect(E.keyConflict(list, id: 2, key: "") == nil)
    }

    @Test func splitsMixedEntries() {
        let mixed = StoredVoiceTarget(fingerprints: ["aa"], channel: 4, group: "admin", links: true)
        let split = E.splitEntries([mixed])
        #expect(split == [StoredVoiceTarget(fingerprints: ["aa"]), StoredVoiceTarget(channel: 4, group: "admin", links: true)])
        #expect(E.isPeople(split[0]) && !E.isPeople(split[1]))
        #expect(!E.isPeople(StoredVoiceTarget(currentChannel: true)))
    }

    @Test func cleansEntriesAndBindings() {
        #expect(E.cleanEntry(StoredVoiceTarget(fingerprints: [])) == nil)
        #expect(E.cleanEntry(StoredVoiceTarget(fingerprints: ["a", "b", "a"])) == StoredVoiceTarget(fingerprints: ["a", "b"]))
        #expect(E.cleanEntry(StoredVoiceTarget(channel: 3, group: "  ")) == StoredVoiceTarget(channel: 3))
        #expect(E.cleanEntry(StoredVoiceTarget(channel: 3, currentChannel: true, group: " ~in ")) == StoredVoiceTarget(currentChannel: true, group: "~in"))
        let cleaned = E.cleanBindings([
            VoiceTargetBinding(id: 5, label: "  ", targets: [StoredVoiceTarget(fingerprints: [])]),
            VoiceTargetBinding(id: 2, label: String(repeating: "x", count: 80), targets: [StoredVoiceTarget(children: true)]),
        ])
        #expect(cleaned.map(\.id) == [2, 5])
        #expect(cleaned[0].label.count == 64 && cleaned[0].targets.isEmpty)
        #expect(cleaned[1].label == "Target 5" && cleaned[1].targets.isEmpty)
    }

    @Test func kinds() {
        #expect(E.kind(VoiceTargetBinding(id: 1, label: "", targets: [StoredVoiceTarget(fingerprints: ["a"])])) == "people")
        #expect(E.kind(VoiceTargetBinding(id: 1, label: "", targets: [StoredVoiceTarget(currentChannel: true)])) == "shout")
        #expect(E.kind(VoiceTargetBinding(id: 1, label: "", targets: [StoredVoiceTarget(fingerprints: ["a"]), StoredVoiceTarget(channel: 2)])) == "people + shout")
    }

    /// web CommandBar.test whisperBinding: reuse the exact one, else the first free id.
    @Test func bindingReusesOrAdds() {
        let fp = StoredVoiceTarget(fingerprints: ["ab"])
        let list = [
            VoiceTargetBinding(id: 1, label: "both", targets: [fp, StoredVoiceTarget(channel: 2)]),
            VoiceTargetBinding(id: 3, label: "Ann", targets: [fp]),
        ]
        let r = E.binding(list, for: fp, label: "Ann again")
        #expect(r?.id == 3 && r?.bindings == list)
        let n = E.binding(list, for: StoredVoiceTarget(channel: 7), label: "Shout Lobby")
        #expect(n?.id == 2 && n?.bindings.map(\.id) == [1, 2, 3] && n?.bindings[1].label == "Shout Lobby")
        #expect(E.binding((1...30).map { VoiceTargetBinding(id: $0, label: "") }, for: fp, label: "x") == nil)
    }
}

@Suite("TransmitArbiter")
struct TransmitArbiterTests {
    @Test func theLastHeldTargetWinsAndTransmitsLikePTT() {
        var a = TransmitArbiter()
        #expect(a.output(micMode: .vad) == .init(pttDown: false, target: 0))
        a.press(2)
        a.press(5)
        #expect(a.output(micMode: .vad) == .init(pttDown: true, target: 5))
        a.release(5)
        #expect(a.output(micMode: .vad) == .init(pttDown: true, target: 2))
        a.release(nil)
        #expect(a.output(micMode: .vad) == .init(pttDown: false, target: 0))
    }

    @Test func aLatchedTargetTakesVoiceInTheNormalMode() {
        var a = TransmitArbiter()
        a.latched = 3
        #expect(a.output(micMode: .vad) == .init(pttDown: false, target: 3))
        a.press(4)
        #expect(a.output(micMode: .vad).target == 4)
        a.release(4)
        #expect(a.output(micMode: .ptt) == .init(pttDown: false, target: 3))
    }

    @Test func pushToTalkOnlyOutsideVAD() {
        var a = TransmitArbiter()
        a.ptt = true
        #expect(!a.output(micMode: .vad).pttDown)
        #expect(a.output(micMode: .ptt).pttDown)
        a.press(1)
        a.release(1)
        // Releasing a target key never cuts push to talk.
        #expect(a.output(micMode: .pttMute).pttDown)
        a.releaseAll()
        #expect(!a.output(micMode: .ptt).pttDown)
    }

    /// The audio diagnostics' loopback test (target 31, mic open) goes
    /// through the arbiter too: push to talk must not send voice back to the
    /// channel while it runs, a held voice-target key still wins, and
    /// releasing that key goes back to the loopback.
    @Test func theLoopbackTestHoldsTarget31() {
        var a = TransmitArbiter()
        a.loopback = true
        #expect(a.output(micMode: .vad) == .init(pttDown: true, target: 31))
        a.ptt = true
        #expect(a.output(micMode: .ptt) == .init(pttDown: true, target: 31))
        a.press(4)
        #expect(a.output(micMode: .ptt).target == 4)
        a.release(4)
        #expect(a.output(micMode: .ptt).target == 31)
        a.keep([])
        #expect(a.output(micMode: .ptt).target == 31, "a bindings change leaves the loopback on")
        a.loopback = false
        #expect(a.output(micMode: .ptt) == .init(pttDown: true, target: 0))
        a.loopback = true
        a.releaseAll()
        #expect(a.output(micMode: .vad) == .init(pttDown: false, target: 0), "the session ended")
    }

    @Test func keepDropsUnboundTargets() {
        var a = TransmitArbiter()
        a.press(1)
        a.press(2)
        a.keep([1])
        #expect(a.held == [1])
    }
}

@Suite("AppModel whisper")
@MainActor
struct AppModelWhisperTests {
    func connected() -> (AppModel, FakeEngine, ManualScheduler) {
        let clock = ManualScheduler()
        var o = FakeEngineOptions()
        o.script = false
        let engine = FakeEngine(options: o, scheduler: clock)
        let storage = MemoryStorage()
        let model = AppModel(
            engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        return (model, engine, clock)
    }

    func bind(_ model: AppModel, _ b: [VoiceTargetBinding]) {
        model.settings.update { $0.voiceTargets = b }
    }

    @Test func startAndStopWhisper() {
        let (model, engine, _) = connected()
        bind(model, [VoiceTargetBinding(id: 2, label: "Alice", key: "F5", targets: [StoredVoiceTarget(fingerprints: [model.state.users[2]!.fingerprint!])])])
        model.startWhisper(target: 2)
        #expect(engine.transmit.target == 2 && engine.transmit.pttDown == true)
        #expect(model.transmitTarget == 2)
        model.stopWhisper()
        #expect(engine.transmit.target == 0 && engine.transmit.pttDown == false)
        // An unbound id, or out of range, does nothing.
        model.startWhisper(target: 9)
        model.startWhisper(target: 31)
        #expect(engine.transmit.target == 0)
    }

    @Test func releasingAWhisperKeepsPushToTalk() {
        let (model, engine, _) = connected()
        model.settings.update { $0.micMode = .ptt }
        bind(model, [VoiceTargetBinding(id: 1, label: "x", targets: [StoredVoiceTarget(currentChannel: true)])])
        model.setPushToTalk(true)
        model.startWhisper(target: 1)
        model.stopWhisper(target: 1)
        #expect(engine.transmit.pttDown == true && engine.transmit.target == 0)
        model.setPushToTalk(false)
        #expect(engine.transmit.pttDown == false)
    }

    @Test func whisperToLatchesATargetForTheUser() async {
        let (model, engine, _) = connected()
        let alice = model.state.users[2]!
        let id = await model.whisperTo(2)
        #expect(id == 1)
        #expect(model.whisperTarget == 1 && engine.transmit.target == 1 && engine.transmit.pttDown == false)
        #expect(model.settings.settings.voiceTargets == [VoiceTargetBinding(id: 1, label: alice.name, targets: [StoredVoiceTarget(fingerprints: [alice.fingerprint!])])])
        // Defined on the server before the latch.
        #expect(engine.sentCommands.contains(.voiceTarget(id: 1, targets: [VoiceTargetEntry(sessions: [2])])))
        // Again: the same target, no new binding.
        #expect(await model.whisperTo(2) == 1)
        #expect(model.settings.settings.voiceTargets.count == 1)
    }

    @Test func shoutToLatchesAChannelTarget() async {
        let (model, engine, _) = connected()
        let id = await model.shoutTo(2)
        #expect(id == 1 && model.whisperTarget == 1)
        #expect(engine.sentCommands.contains(.voiceTarget(id: 1, targets: [VoiceTargetEntry(channel: 2)])))
    }

    @Test func deletingTheLatchedBindingGoesBackToTheChannel() async {
        let (model, engine, _) = connected()
        _ = await model.shoutTo(2)
        bind(model, [])
        // The observation fires on the next main-actor turn.
        for _ in 0..<20 where model.whisperTarget != 0 { await Task.yield() }
        #expect(model.whisperTarget == 0 && engine.transmit.target == 0)
    }

    @Test func aNewSessionStartsOnNormalTalk() async {
        let (model, engine, clock) = connected()
        bind(model, [VoiceTargetBinding(id: 4, label: "x", targets: [StoredVoiceTarget(currentChannel: true)])])
        model.whisperTarget = 4
        model.startWhisper(target: 4)
        model.disconnect()
        clock.advance(1000)
        #expect(model.whisperTarget == 0)
        #expect(engine.transmit.target == 0 && engine.transmit.pttDown == false)
    }

    @Test func localVolumeWithoutAnIdentityLastsTheSession() {
        let (model, engine, clock) = connected()
        // A classic client: no identity, so nothing to remember it by.
        let s: SessionID = 77
        engine.inject(.userState(UserDelta(session: s, name: "Classic", channel: 1, bridged: true), actor: 0, version: 50))
        #expect(model.state.users[s]?.fingerprint == nil)
        model.setLocal(s, volume: 0.25)
        #expect(engine.local[s]?.volume == 0.25)
        #expect(model.localSettings(for: s).volume == 0.25)
        #expect(model.localVolumes.isEmpty)
        // A new session forgets it (sessions are reused).
        model.disconnect()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        #expect(model.sessionVolumes.isEmpty)
    }

    @Test func fingerprintKeys() {
        #expect(AppModel.isFingerprint(String(repeating: "a", count: 64)))
        #expect(!AppModel.isFingerprint("session:3"))
        #expect(!AppModel.isFingerprint("ABCDEF0123456789"))
    }

    @Test func storedVolumesAreCoerced() {
        let json = """
            {"\(String(repeating: "a", count: 64))": {"volume": 7, "muted": false},
             "\(String(repeating: "b", count: 64))": {"volume": 1, "muted": false},
             "\(String(repeating: "c", count: 64))": {"volume": 0.5, "muted": true},
             "session:3": {"volume": 0.2},
             "\(String(repeating: "d", count: 64))": 5}
            """
        let v = AppModel.decodeVolumes(Data(json.utf8))
        #expect(v.count == 2)
        #expect(v[String(repeating: "a", count: 64)] == LocalUserSettings(volume: 2, muted: false))
        #expect(v[String(repeating: "c", count: 64)] == LocalUserSettings(volume: 0.5, muted: true))
    }

    @Test func localVolumesPersistAcrossLaunches() {
        let storage = MemoryStorage()
        let clock = ManualScheduler()
        var o = FakeEngineOptions()
        o.script = false
        let e1 = FakeEngine(options: o, scheduler: clock)
        let m1 = AppModel(engine: e1, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
        m1.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        m1.setLocal(2, volume: 0)
        m1.setLocal(3, muted: true)
        let e2 = FakeEngine(options: o, scheduler: clock)
        let m2 = AppModel(engine: e2, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
        m2.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        // Applied to the engine at sync, by fingerprint.
        #expect(e2.local[2]?.volume == 0)
        #expect(e2.local[3]?.muted == true)
        #expect(m2.localAdjusted(2)?.volume == 0)
        #expect(m2.localAdjusted(4) == nil)
    }
}
