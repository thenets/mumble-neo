import Foundation
import NeoKit
import Testing

@testable import NeoUI

@Suite("Toolbar model")
@MainActor
struct ToolbarModelTests {
    func model() -> (AppModel, ManualScheduler) {
        let clock = ManualScheduler()
        var o = FakeEngineOptions()
        o.script = false
        let storage = MemoryStorage()
        let m = AppModel(
            engine: FakeEngine(options: o, scheduler: clock), settings: SettingsStore(storage: storage),
            recents: RecentServers(storage: storage), storage: storage)
        return (m, clock)
    }

    @Test func disabledUntilConnectedThenFilled() {
        let (m, clock) = model()
        var items = ToolbarModel.items(m)
        #expect(items.map(\.id) == ["server", "whisper", "members", "settings"])
        #expect(!items[0].enabled && !items[0].visible && items[0].entries.isEmpty && !items[2].visible)
        #expect(items[3].enabled && items[3].visible)
        m.join(ConnectOptions(address: "voice.example:8443", name: "Zed"))
        clock.advance(1000)
        items = ToolbarModel.items(m)
        #expect(items[0].enabled)
        #expect(items[0].entries.contains { $0.label == "Disconnect" && $0.hint == "voice.example:8443" })
        #expect(items[1].label == "Whisper" && !items[1].active)
        #expect(items[2].active == m.showMembers)
    }

    @Test func aLatchedWhisperTargetShowsInTheLabel() {
        let (m, clock) = model()
        m.settings.settings.voiceTargets = [VoiceTargetBinding(id: 3, label: "Team", targets: [StoredVoiceTarget(currentChannel: true)])]
        m.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        m.whisperTarget = 3
        let w = ToolbarModel.items(m)[1]
        #expect(w.label == "Whisper: Team" && w.active)
        #expect(w.entries.contains { $0.label == "Team" && $0.kind == .radio(checked: true) })
    }

    @Test func menuActionsRunAgainstTheModel() {
        let (m, clock) = model()
        m.join(ConnectOptions(address: "a:1", name: "Zed"))
        clock.advance(1000)
        MenuActions.perform(.openDialog(.serverInfo), model: m)
        #expect(m.dialog == .serverInfo)
        MenuActions.perform(.messageUser(2), model: m)
        #expect(m.chatTarget == .user(2))
        MenuActions.perform(.whisperTarget(4), model: m)
        #expect(m.whisperTarget == 4)
        MenuActions.perform(.disconnect, model: m)
        #expect(!m.state.synced)
    }
}
