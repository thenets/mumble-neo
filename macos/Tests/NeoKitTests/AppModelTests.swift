import Foundation
import Testing

@testable import NeoKit

@Suite("AppModel")
@MainActor
struct AppModelTests {
    func make(_ options: FakeEngineOptions = { var o = FakeEngineOptions(); o.script = false; return o }())
        -> (AppModel, FakeEngine, ManualScheduler)
    {
        let clock = ManualScheduler()
        let engine = FakeEngine(options: options, scheduler: clock)
        let storage = MemoryStorage()
        let model = AppModel(
            engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage),
            storage: storage)
        return (model, engine, clock)
    }

    @Test func joinsSyncsAndRemembersTheServer() {
        let (model, _, clock) = make()
        model.join(ConnectOptions(address: "voice.example:8443", name: "Zed"))
        clock.advance(1000)
        #expect(model.state.synced)
        #expect(model.selfUser?.name == "Zed")
        #expect(model.recents.servers.first?.address == "voice.example:8443")
        #expect(model.settings.settings.displayName == "Zed")
        #expect(model.mic.state == .open)
        model.disconnect()
        #expect(!model.state.synced)
        #expect(model.recents.servers.count == 1)
    }

    @Test func talkingAndMuteDeafen() {
        let (model, engine, clock) = make()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        engine.setTalking(2, true)
        #expect(model.talking.context(2) == .normal)
        model.toggleSelfDeaf()
        #expect(model.selfUser?.selfDeaf == true && model.selfUser?.selfMute == true)
        model.toggleSelfMute()  // unmuting while deafened undeafens
        #expect(model.selfUser?.selfDeaf == false && model.selfUser?.selfMute == false)
    }

    @Test func tofuTrustsAndRejoins() {
        var o = FakeEngineOptions()
        o.script = false
        o.requirePin = FakeEngine.certFingerprint
        let (model, _, clock) = make(o)
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        #expect(model.untrusted?.fingerprint == FakeEngine.certFingerprint)
        #expect(model.state.joinError?.code == .certUntrusted)
        model.trustCertificate()
        clock.advance(1000)
        #expect(model.state.synced)
        #expect(model.trust.pinned("a:1") == FakeEngine.certFingerprint)
    }

    @Test func localVolumesFollowTheFingerprint() {
        let (model, engine, clock) = make()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        model.setLocal(2, volume: 1.5)
        #expect(engine.local[2]?.volume == 1.5)
        #expect(model.localSettings(for: 2).volume == 1.5)
        model.setLocal(2, volume: 1)
        #expect(model.localVolumes.isEmpty)
    }

    @Test func visibleChatFiltersByTarget() {
        let (model, engine, clock) = make()
        model.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        engine.inject(.text(TextMessage(actor: 2, channels: [1], message: "chan")))
        engine.inject(.text(TextMessage(actor: 4, sessions: [1], message: "dm")))
        #expect(model.visibleChat.map(\.text).contains("chan"))
        #expect(!model.visibleChat.map(\.text).contains("dm"))
        model.chatTarget = .user(4)
        #expect(model.visibleChat.map(\.text) == ["dm"])
        engine.inject(.userRemoved(4, reason: .left, actor: 0, message: "", version: 99))
        #expect(model.chatTarget == .channel)
    }

    @Test func describesFailures() {
        #expect(AppModel.describe(CommandError(code: .permissionDenied, message: "x"), what: "Kicking") == "Kicking: You don't have permission to do that.")
        #expect(AppModel.describe(CommandError(code: .notFound, message: "no such user"), what: nil) == "no such user")
    }
}
