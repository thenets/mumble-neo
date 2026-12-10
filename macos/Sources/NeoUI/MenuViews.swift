import NeoKit
import SwiftUI

@MainActor
public enum MenuActions {
    /// Run a menu pick against the model.
    public static func perform(_ action: MenuAction, model: AppModel, openSettings: () -> Void = {}) {
        switch action {
        case .joinChannel(let c): model.joinChannel(c)
        case .toggleListening(let c): model.toggleListening(c)
        case .openDialog(let d):
            // Moderation and admin dialogs are a later milestone: their
            // entries are shown where the web shows them, and open nothing.
            if let later = Menus.laterMilestone(d) {
                model.toast(later)
            } else {
                model.openDialog(d)
            }
        case .command(let cmd): Task { await model.run(cmd) }
        case .messageUser(let s):
            model.chatTarget = .user(s)
            model.selectedUser = s
        case .disconnect: model.disconnect()
        case .whisperTarget(let t): model.whisperTarget = t
        case .whisperTo(let s): Task { await model.whisperTo(s) }
        case .openSettings: openSettings()
        }
    }
}

/// A user's context menu, asking for the permissions it depends on as it
/// opens (web userMenu's ensurePermissions).
public struct UserContextMenu: View {
    let session: SessionID
    @Environment(AppModel.self) private var model
    public init(session: SessionID) { self.session = session }

    public var body: some View {
        if let u = model.state.users[session] { let _ = model.ensurePermissions(u.channel) }
        let _ = model.ensurePermissions(rootChannel)
        MenuEntriesView(entries: Menus.user(model.state, session))
    }
}

/// Menu entries as SwiftUI menu content (context menus, the dock's menus).
public struct MenuEntriesView: View {
    let entries: [MenuEntry]
    @Environment(AppModel.self) private var model
    private var openSettings = SettingsOpener()

    public init(entries: [MenuEntry]) { self.entries = entries }

    public var body: some View {
        ForEach(entries) { e in
            switch e.kind {
            case .separator:
                Divider()
            case .note:
                Text(e.label)
            case .radio(let checked), .checkbox(let checked):
                Toggle(isOn: Binding(get: { checked }, set: { _ in run(e) })) { label(e) }
                    .disabled(e.disabled)
            case .item:
                Button(role: e.danger ? .destructive : nil) { run(e) } label: { label(e) }
                    .disabled(e.disabled)
            }
        }
    }

    @ViewBuilder
    func label(_ e: MenuEntry) -> some View {
        if let hint = e.hint {
            Text(e.label)
            Text(hint)
        } else {
            Text(e.label)
        }
    }

    func run(_ e: MenuEntry) {
        guard let a = e.action else { return }
        // lane 3.3: local volume opens as a popover on the row the menu came from.
        if case .openDialog(.localVolume(let s)) = a, let place = volumeAnchor {
            model.localVolumePopover = LocalVolumeAnchor(session: s, place: place)
            return
        }
        MenuActions.perform(a, model: model) { openSettings() }
    }

    @Environment(\.localVolumeAnchor) private var volumeAnchor
}
