import Foundation
import NeoKit
import Testing

@testable import NeoUI

/// The fake world, synced as "Zed", with root permissions `root`.
func world(root: UInt32 = Perm.all, edit: (inout AppState) -> Void = { _ in }) -> AppState {
    var s = Reducer.reduce(AppState(), .event(.sync(SyncSnapshot(
        session: 1, welcomeText: "", rootPermissions: root, config: FakeEngine.config,
        channels: FakeEngine.channels(), users: FakeEngine.users(selfName: "Zed"), version: 1))))
    edit(&s)
    return s
}

func entry(_ entries: [MenuEntry], _ label: String) -> MenuEntry? { entries.first { $0.label == label } }

@Suite("Context menus: permission filter")
struct MenusTests {
    @Test func channelMenuForAnAdmin() {
        let m = Menus.channel(world(), 2)
        #expect(entry(m, "Join channel")?.disabled == false)
        #expect(entry(m, "Join channel")?.action == .joinChannel(2))
        #expect(entry(m, "Edit channel…")?.disabled == false)
        #expect(entry(m, "Remove channel")?.danger == true)
        #expect(entry(m, "Remove channel")?.action == .command(.channelRemove(channel: 2)))
        #expect(entry(m, "Server info…") == nil)  // only on the root
        #expect(Set(m.map(\.id)).count == m.count)
    }

    @Test func channelMenuWithDefaultPermissions() {
        let s = world(root: Perm.defaults)
        let m = Menus.channel(s, 2)
        #expect(entry(m, "Edit channel…")?.disabled == true)
        #expect(entry(m, "Access control…")?.disabled == true)
        #expect(entry(m, "Link channels…")?.disabled == true)
        #expect(entry(m, "Remove channel")?.disabled == true)
        #expect(entry(m, "Create subchannel…")?.disabled == false)  // MakeTempChannel is a default
        #expect(entry(m, "Listen to channel")?.disabled == false)
    }

    @Test func channelYouAreInAndOnesYouCannotEnter() {
        let s = world()
        #expect(entry(Menus.channel(s, 1), "You are here")?.disabled == true)
        #expect(entry(Menus.channel(s, 1), "Listen to channel")?.disabled == true)
        #expect(entry(Menus.channel(s, 5), "Join channel")?.disabled == true)  // canEnter false
        let listening = world { $0.users[1]?.listening = [4] }
        #expect(entry(Menus.channel(listening, 4), "Stop listening")?.action == .toggleListening(4))
    }

    @Test func rootMenuListsTheServerItemsByPermission() {
        let admin = Menus.channel(world(), 0)
        #expect(entry(admin, "Server info…") != nil)
        #expect(entry(admin, "Registered users…") != nil)
        #expect(entry(admin, "Ban list…") != nil)
        #expect(entry(admin, "Remove channel") == nil)
        let guest = Menus.channel(world(root: Perm.defaults), 0)
        #expect(entry(guest, "Server info…") != nil)
        #expect(entry(guest, "Registered users…") == nil)
        #expect(entry(guest, "Ban list…") == nil)
    }

    @Test func userMenuForAnotherUser() {
        let admin = Menus.user(world(), 2)
        #expect(entry(admin, "Mute")?.disabled == false)
        #expect(entry(admin, "Mute")?.action == .command(.userState(UserStateChange(session: 2, mute: true))))
        #expect(entry(admin, "Kick…")?.disabled == false)
        #expect(entry(admin, "Ban…")?.action == .openDialog(.kickBan(session: 2, ban: true)))
        #expect(entry(admin, "Register")?.disabled == true)  // Alice is registered
        #expect(entry(admin, "View comment…") != nil)
        #expect(entry(admin, "Reset comment")?.disabled == false)
        #expect(entry(admin, "Reset avatar")?.disabled == true)
        #expect(entry(admin, "Local volume…")?.action == .openDialog(.localVolume(session: 2)))

        let guest = Menus.user(world(root: Perm.defaults), 3)
        #expect(entry(guest, "Mute")?.disabled == true)
        #expect(entry(guest, "Kick…")?.disabled == true)
        #expect(entry(guest, "Ban…")?.disabled == true)
        #expect(entry(guest, "Register")?.disabled == true)
        #expect(entry(guest, "Reset comment") == nil)  // no ResetUserContent: left out
        #expect(entry(guest, "View comment…") == nil)  // Bob has no comment
        #expect(entry(guest, "Send direct message")?.disabled == false)
    }

    @Test func channelPermissionsOverrideRootForChannelBits() {
        // MuteDeafen known as denied in Lobby, though root has everything.
        let s = world { $0.permissions[1] = Perm.defaults }
        #expect(entry(Menus.user(s, 2), "Mute")?.disabled == true)  // Alice is in Lobby
        #expect(entry(Menus.user(s, 4), "Mute")?.disabled == false)  // Carol is in Gaming (unknown: root)
        // Root-only bits always come from root.
        #expect(entry(Menus.user(s, 2), "Kick…")?.disabled == false)
    }

    @Test func userMenuForYourself() {
        let me = Menus.user(world(), 1)
        #expect(entry(me, "Edit comment…")?.action == .openDialog(.comment(session: nil)))
        #expect(entry(me, "Register")?.disabled == false)
        #expect(entry(me, "Register")?.action == .command(.register()))
        #expect(entry(me, "Kick…") == nil)
        #expect(entry(me, "Suppress") == nil)  // only offered when it applies
        #expect(entry(me, "Start recording") == nil)  // the server does not allow recording
        let recording = world {
            $0.config?.allowRecording = true
            $0.users[1]?.suppress = true
        }
        #expect(entry(Menus.user(recording, 1), "Start recording") != nil)
        #expect(entry(Menus.user(recording, 1), "Unsuppress") != nil)
        let noRegister = Menus.user(world(root: Perm.defaults), 1)
        #expect(entry(noRegister, "Register")?.disabled == true)
    }

    @Test func toolbarMenus() {
        let server = Menus.serverMenu(world(), address: "voice.example:8443")
        #expect(entry(server, "Disconnect")?.hint == "voice.example:8443")
        #expect(entry(server, "Disconnect")?.action == .disconnect)
        #expect(entry(server, "Encryption details…")?.action == .openDialog(.encryption))
        #expect(entry(Menus.serverMenu(world(root: Perm.defaults), address: ""), "Ban list…") == nil)

        let bindings = [
            VoiceTargetBinding(id: 2, label: "Team", key: "KeyV", targets: [StoredVoiceTarget(fingerprints: [String(repeating: "a", count: 64)])]),
            VoiceTargetBinding(id: 5, label: "", targets: [StoredVoiceTarget(currentChannel: true)]),
        ]
        let w = Menus.whisperMenu(world(), bindings: bindings, target: 2, selected: 3)
        #expect(w.first?.kind == .note)
        #expect(entry(w, "Your channel")?.kind == .radio(checked: false))
        #expect(entry(w, "Team")?.kind == .radio(checked: true))
        #expect(entry(w, "Team")?.hint == "whisper · V")
        #expect(entry(w, "Target 5")?.hint == "shout")
        #expect(entry(w, "Whisper to Bob")?.action == .whisperTo(3))
        #expect(entry(Menus.whisperMenu(world(), bindings: [], target: 0, selected: 1), "Whisper to Zed") == nil)
        #expect(Menus.whisperLabel(nil) == "Whisper")
        #expect(Menus.whisperLabel(bindings[0]) == "Whisper: Team")
        #expect(Menus.whisperLabel(bindings[1]) == "Whisper: target 5")
    }
}

@Suite("Join code")
struct JoinCodeTests {
    @Test func tellsALinkCodeFromAnAdminToken() {
        #expect(JoinCode.classify("") == nil)
        #expect(JoinCode.classify("   ") == nil)
        #expect(JoinCode.classify("ABCDE-FGHJK") == .linkCode("ABCDE-FGHJK"))
        #expect(JoinCode.classify(" abcde fghjk ") == .linkCode("abcde fghjk"))
        #expect(JoinCode.classify("ABCDE-FGHJ1") == .adminToken("ABCDE-FGHJ1"))  // 1 is not in the alphabet
        #expect(JoinCode.classify("0123456789abcdef0123456789abcdef0123") == .adminToken("0123456789abcdef0123456789abcdef0123"))
    }
}
