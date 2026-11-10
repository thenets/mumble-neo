// The window toolbar as data: a port of web/src/components/nativeToolbarModel.ts.
// NeoApp's ToolbarController draws it as an NSToolbar (NSMenuToolbarItems for
// Server and Whisper, rebuilt in menuNeedsUpdate) and runs the picks.

import NeoKit

public struct ToolbarItemModel: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable { case button, menu }
    public var id: String
    public var label: String
    /// SF Symbol.
    public var symbol: String
    public var kind: Kind
    public var visible: Bool
    public var enabled: Bool
    /// On (a latched Whisper target, the shown inspector): native shows the label or a highlight.
    public var active: Bool
    public var entries: [MenuEntry]
}

public enum ToolbarModel {
    public static let server = "server"
    public static let whisper = "whisper"
    public static let members = "members"
    public static let settings = "settings"

    /// The items, in order, for the current state.
    @MainActor
    public static func items(_ model: AppModel) -> [ToolbarItemModel] {
        let s = model.state
        let bindings = model.settings.settings.voiceTargets
        let latched = model.whisperTarget != 0 ? bindings.first { UInt32($0.id) == model.whisperTarget } : nil
        let connected = s.synced
        return [
            ToolbarItemModel(
                id: server, label: "Server", symbol: "server.rack", kind: .menu, visible: connected, enabled: connected, active: false,
                entries: connected ? Menus.serverMenu(s, address: model.address) : []),
            ToolbarItemModel(
                id: whisper, label: Menus.whisperLabel(latched), symbol: "waveform", kind: .menu, visible: connected, enabled: connected,
                active: latched != nil,
                entries: connected ? Menus.whisperMenu(s, bindings: bindings, target: model.whisperTarget, selected: model.selectedUser) : []),
            ToolbarItemModel(
                id: members, label: "Members", symbol: "sidebar.right", kind: .button, visible: connected, enabled: connected,
                active: model.showMembers, entries: []),
            ToolbarItemModel(
                id: settings, label: "Settings", symbol: "gearshape", kind: .button, visible: true, enabled: true, active: false, entries: []),
        ]
    }
}
