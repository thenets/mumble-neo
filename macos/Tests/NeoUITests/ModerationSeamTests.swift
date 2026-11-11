// Lane 3.4: moderation entries are visible where the web shows them, and
// open nothing in M1 (a toast says so); the dialogs this build draws open.

import Foundation
import NeoKit
import Testing

@testable import NeoUI

@Suite("Context menus: moderation seams")
@MainActor
struct ModerationSeamTests {
    @Test func laterMilestoneDialogs() {
        #expect(Menus.laterMilestone(.kickBan(session: 2, ban: true))?.hasPrefix("Banning comes in a later version") == true)
        #expect(Menus.laterMilestone(.kickBan(session: 2, ban: false))?.hasPrefix("Kicking") == true)
        #expect(Menus.laterMilestone(.channelEdit(channel: nil, parent: 1))?.hasPrefix("Creating channels") == true)
        #expect(Menus.laterMilestone(.channelEdit(channel: 2, parent: nil))?.hasPrefix("Editing channels") == true)
        for d: DialogRoute in [.acl(channel: 1), .channelLink(channel: 1), .banList, .registeredUsers, .serverStatus] {
            #expect(Menus.laterMilestone(d) != nil, "\(d.kind)")
        }
        for d: DialogRoute in [.identity, .encryption, .serverInfo, .classicWarning, .userInfo(session: 2), .localVolume(session: 2), .avatar, .comment(session: nil), .voiceTargets] {
            #expect(Menus.laterMilestone(d) == nil, "\(d.kind)")
        }
    }

    @Test func everyAdminMenuEntryIsVisible() {
        // An admin sees the web's whole user and channel menus.
        let user = Menus.user(world(), 2).map(\.label)
        for l in ["Send direct message", "Local volume…", "Mute", "Deafen", "Suppress", "Priority speaker", "Register", "Information…",
            "View comment…", "Reset comment", "Reset avatar", "Kick…", "Ban…"]
        {
            #expect(user.contains(l), "\(l)")
        }
        let channel = Menus.channel(world(), 0).map(\.label)
        for l in ["Join channel", "Listen to channel", "Create subchannel…", "Edit channel…", "Link channels…", "Access control…", "Server info…",
            "Registered users…", "Ban list…"]
        {
            #expect(channel.contains(l), "\(l)")
        }
        #expect(Menus.user(world(), 1).contains { $0.label == "Identity and linked devices…" && $0.action == .openDialog(.identity) })
        #expect(Menus.user(world(), 2).contains { $0.label == "Information…" && $0.action == .openDialog(.userInfo(session: 2)) })
    }

    @Test func performingASeamToastsInsteadOfOpening() {
        let storage = MemoryStorage()
        var o = FakeEngineOptions()
        o.script = false
        let model = AppModel(
            engine: FakeEngine(options: o, scheduler: ManualScheduler()), settings: SettingsStore(storage: storage),
            recents: RecentServers(storage: storage), storage: storage)
        MenuActions.perform(.openDialog(.kickBan(session: 2, ban: false)), model: model)
        #expect(model.dialog == nil)
        #expect(model.toasts.last?.message.hasPrefix("Kicking comes in a later version") == true)
        MenuActions.perform(.openDialog(.identity), model: model)
        #expect(model.dialog == .identity)
    }
}
