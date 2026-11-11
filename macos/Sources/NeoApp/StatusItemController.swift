// The menu-bar status item: the session's state at a glance (not connected,
// connected, talking, muted, deafened) and a menu with the mic mode, mute,
// deafen, show, disconnect and quit. Ported from desktop-tauri/src/tray.rs.

import AppKit
import NeoKit
import NeoUI

@MainActor
final class StatusItemController: NSObject, NSMenuDelegate {
    /// tray.rs State.
    enum State: Equatable {
        case offline, idle, talking, muted, deafened

        @MainActor static func of(_ model: AppModel) -> State {
            guard model.state.synced, let me = model.selfUser else { return .offline }
            if me.selfDeaf || me.deaf { return .deafened }
            if me.selfMute || me.mute { return .muted }
            if model.selfTalking { return .talking }
            return .idle
        }

        var words: String {
            switch self {
            case .offline: "not connected"
            case .idle: "connected"
            case .talking: "talking"
            case .muted: "muted"
            case .deafened: "deafened"
            }
        }

        var symbol: String {
            switch self {
            case .offline: "waveform.slash"
            case .idle: "waveform"
            case .talking: "waveform.circle.fill"
            case .muted: "mic.slash.fill"
            case .deafened: "speaker.slash.fill"
            }
        }
    }

    private let model: AppModel
    private let show: () -> Void
    private let item: NSStatusItem
    private var shown: State?

    init(model: AppModel, show: @escaping () -> Void) {
        self.model = model
        self.show = show
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        super.init()
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        track { [weak self] in self?.refresh() }
    }

    /// "Mumble Neo: muted (voice.example.com:8443)" (tray.rs tooltip).
    static func tooltip(_ state: State, server: String?) -> String {
        guard let server, !server.isEmpty else { return "Mumble Neo: \(state.words)" }
        return "Mumble Neo: \(state.words) (\(server))"
    }

    func refresh() {
        let st = State.of(model)
        let server = model.state.synced ? model.address : nil
        item.button?.toolTip = Self.tooltip(st, server: server)
        guard st != shown else { return }
        shown = st
        let image = NSImage(systemSymbolName: st.symbol, accessibilityDescription: Self.tooltip(st, server: server))
        image?.isTemplate = st != .talking && st != .muted && st != .deafened
        item.button?.image = image
        item.button?.contentTintColor =
            switch st {
            case .talking: .systemGreen
            case .muted: .systemOrange
            case .deafened: .systemRed
            default: nil
            }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let st = State.of(model)
        let header = NSMenuItem(title: Self.tooltip(st, server: model.state.synced ? model.address : nil), action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        let st0 = model.settings.settings
        let mode = NSMenuItem(title: "\(MicModes.label(st0.micMode)): \(MicModes.shortHint(st0.micMode, pttKey: st0.pttKey, globalKey: st0.globalPttKey))",
                              action: nil, keyEquivalent: "")
        mode.isEnabled = false
        menu.addItem(mode)
        menu.addItem(.separator())
        let connected = model.state.synced
        let me = model.selfUser
        add(menu, me?.selfMute == true ? "Unmute" : "Mute", #selector(toggleMute), enabled: connected)
        add(menu, me?.selfDeaf == true ? "Undeafen" : "Deafen", #selector(toggleDeaf), enabled: connected)
        menu.addItem(.separator())
        add(menu, "Show Mumble Neo", #selector(showWindow), enabled: true)
        add(menu, "Disconnect", #selector(disconnect), enabled: connected)
        menu.addItem(.separator())
        add(menu, "Quit Mumble Neo", #selector(quit), enabled: true, key: "q")
    }

    private func add(_ menu: NSMenu, _ title: String, _ action: Selector, enabled: Bool, key: String = "") {
        let it = NSMenuItem(title: title, action: enabled ? action : nil, keyEquivalent: key)
        it.target = self
        it.isEnabled = enabled
        menu.addItem(it)
    }

    @objc private func toggleMute() { model.toggleSelfMute() }
    @objc private func toggleDeaf() { model.toggleSelfDeaf() }
    @objc private func showWindow() { show() }
    @objc private func disconnect() { model.disconnect() }
    @objc private func quit() { NSApp.terminate(nil) }
}
