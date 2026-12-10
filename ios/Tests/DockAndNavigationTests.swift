import NeoKit
import NeoUI
import SwiftUI
import Testing

@testable import MumbleNeo

@Suite struct DockPlanTests {
    let me = User(session: 1, name: "alex", channel: 1)

    func plan(_ mode: MicMode = .vad, me: User? = nil, targets: [VoiceTargetBinding] = [], choice: UInt32 = 0, keyboard: Bool = false) -> DockPlan {
        DockPlan.make(micMode: mode, me: me ?? self.me, targets: targets, whisperChoice: choice, keyboardVisible: keyboard)
    }

    @Test func theCentreFollowsTheMicMode() {
        #expect(plan(.vad).center == .voiceActivity)
        #expect(plan(.ptt).center == .pushToTalk)
        #expect(plan(.pttMute).center == .pushToTalk)
        #expect(plan(.ptt).hint == "Hold to talk")
        #expect(plan(.vad).hint == "Voice activity")
    }

    @Test func muteAndDeafenLabelsSayWhatATapDoes() {
        var u = me
        #expect(plan(me: u).muteLabel == "Mute")
        u.selfMute = true
        #expect(plan(me: u).muted)
        #expect(plan(me: u).muteLabel == "Unmute")
        #expect(plan(me: u).hint == "Muted")
        u.selfDeaf = true
        #expect(plan(me: u).deafenLabel == "Undeafen")
        #expect(plan(me: u).hint == "Deafened")
    }

    @Test func theServerSilencingYouIsShown() {
        var u = me
        u.suppress = true
        #expect(plan(me: u).silencedByServer)
        #expect(plan(me: u).hint == "You may not speak here")
        u.suppress = false
        u.mute = true
        #expect(plan(me: u).hint == "Muted by an admin")
    }

    @Test func theKeyboardFoldsTheDock() {
        #expect(plan(keyboard: true).compact)
        #expect(!plan().compact)
    }

    @Test func theWhisperTargetIsThePickedOneWhileItExists() {
        let targets = [
            VoiceTargetBinding(id: 1, label: "Alice", targets: [StoredVoiceTarget(fingerprints: ["a"])]),
            VoiceTargetBinding(id: 4, label: "Shout", targets: [StoredVoiceTarget(channel: 2)]),
        ]
        #expect(plan().whisper == nil)
        #expect(plan(targets: targets).whisper?.id == 1)
        #expect(plan(targets: targets, choice: 4).whisper?.id == 4)
        #expect(plan(targets: targets, choice: 9).whisper?.id == 1)
    }
}

@Suite struct HoldStateTests {
    @Test func pressThenReleaseStartsAndStopsOnce() {
        var h = HoldState()
        #expect(h.press(0) == [.start(0)])
        #expect(h.press(0) == [])
        #expect(h.held == 0)
        #expect(h.release() == [.stop(0)])
        #expect(h.release() == [])
        #expect(h.held == nil)
    }

    @Test func switchingTargetsStopsTheOldOneFirst() {
        var h = HoldState()
        _ = h.press(1)
        #expect(h.press(2) == [.stop(1), .start(2)])
        #expect(h.release() == [.stop(2)])
    }
}

@Suite struct ChatFocusTests {
    @Test func readOnlyWhileTheChatIsInFrontAndTheAppActive() {
        #expect(ChatFocus.focused(sceneActive: true, path: [.chat]))
        #expect(!ChatFocus.focused(sceneActive: true, path: []))
        #expect(!ChatFocus.focused(sceneActive: true, path: [.chat, .settings]))
        #expect(!ChatFocus.focused(sceneActive: false, path: [.chat]))
    }

    @Test func badges() {
        #expect(BadgeText.of(0) == nil)
        #expect(BadgeText.of(-1) == nil)
        #expect(BadgeText.of(7) == "7")
        #expect(BadgeText.of(99) == "99")
        #expect(BadgeText.of(100) == "99+")
    }
}

@MainActor
@Suite struct PhoneNavigationTests {
    func model() -> AppModel {
        let storage = MemoryStorage()
        return AppModel(engine: FakeEngine(), settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage)
    }

    @Test func openingTheChatReplacesWhatIsPushedAndClosesTheCard() {
        let nav = PhoneNavigation()
        let m = model()
        nav.openSettings()
        nav.memberSheet = 3
        nav.openChat(m, target: .user(3))
        #expect(nav.path == [.chat])
        #expect(nav.memberSheet == nil)
        #expect(m.chatTarget == .user(3))
        nav.openChat(m)
        #expect(nav.path == [.chat])
    }

    @Test func settingsPushOnceAndResetClearsEverything() {
        let nav = PhoneNavigation()
        nav.openSettings()
        nav.openSettings()
        #expect(nav.path == [.settings])
        nav.confirmDisconnect = true
        nav.memberSheet = 2
        nav.reset()
        #expect(nav.path.isEmpty)
        #expect(nav.memberSheet == nil)
        #expect(!nav.confirmDisconnect)
    }

    @Test func launchScreens() {
        let m = model()
        let nav = PhoneNavigation()
        nav.open(.member(4), model: m)
        #expect(nav.memberSheet == 4)
        nav.open(.directMessage, model: m)
        #expect(nav.path == [.chat])
        #expect(m.chatTarget == .user(2))
        nav.open(.cameras, model: m)
        #expect(nav.path == [.cameras])
        nav.open(.settingsPane("video"), model: m)
        #expect(nav.path == [.cameras, .settings, .settingsPane(.video)])
        nav.reset()
        nav.open(.settingsPane("nope"), model: m)
        #expect(nav.path == [.settings])
    }
}

@Suite struct CameraScreenTests {
    @Test func theStripHasEveryTileButTheEnlargedOneInOrder() {
        // Your preview first, then the grid's cameras (CameraGrid.tiles' order).
        let tiles: [SessionID] = [1, 2, 40, 41]
        #expect(CameraStrip.others(tiles, focus: 2) == [1, 2, 41])
        #expect(CameraStrip.others(tiles, focus: 0) == [2, 40, 41])
    }

    @Test func stripTilesAre16By9AndNeverTiny() {
        let portrait = CameraStrip.tileSize(wide: false, available: 402)
        #expect(portrait.width >= 112)
        #expect(abs(portrait.width / portrait.height - 16.0 / 9.0) < 0.05)
        #expect(CameraStrip.tileSize(wide: false, available: 200).width == 112)
        let landscape = CameraStrip.tileSize(wide: true, available: 300)
        #expect(landscape.height >= 64)
        #expect(abs(landscape.width / landscape.height - 16.0 / 9.0) < 0.05)
    }

    @Test func theHomeRowNamesWhoHasACameraOn() {
        #expect(CameraSummary.line([]) == "Nobody")
        #expect(CameraSummary.line(["Alice"]) == "Alice")
        #expect(CameraSummary.line(["Alice", "Grace"]) == "Alice and Grace")
        #expect(CameraSummary.line(["Alice", "Grace", "Heidi"]) == "Alice, Grace and Heidi")
        #expect(CameraSummary.line(["Alice", "Grace", "Heidi", "Ivan", "Judy"]) == "Alice, Grace and 3 others")
    }

    @Test func peopleWithACameraInYourChannelOnly() {
        var s = AppState()
        s.session = 1
        var me = User(session: 1, name: "alex", channel: 1)
        me.camera = FakeEngine.cameraOf(1)
        var alice = User(session: 2, name: "Alice", channel: 1)
        alice.camera = FakeEngine.cameraOf(2)
        var carol = User(session: 4, name: "Carol", channel: 2)
        carol.camera = FakeEngine.cameraOf(4)
        s.users = [1: me, 2: alice, 3: User(session: 3, name: "Bob", channel: 1), 4: carol]
        #expect(CameraSummary.people(s).map(\.name) == ["Alice"])
    }
}

@Suite struct DialogDetentTests {
    @Test func onlyTheShortDialogsOpenAtHalfHeight() {
        #expect(DialogRoute.classicWarning.phoneDetents == [.medium, .large])
        #expect(DialogRoute.localVolume(session: 2).phoneDetents == [.medium, .large])
        #expect(DialogRoute.serverInfo.phoneDetents == [.large])
        #expect(DialogRoute.comment(session: nil).phoneDetents == [.large])
        #expect(DialogRoute.avatar.phoneDetents == [.large])
    }
}
