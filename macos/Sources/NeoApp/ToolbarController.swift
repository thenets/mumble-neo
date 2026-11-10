// The window's NSToolbar, drawn from NeoUI's ToolbarModel: NSMenuToolbarItems
// for Server and Whisper (their menus rebuilt in menuNeedsUpdate, so they
// always show the current permissions and targets), a Members toggle and a
// Settings button. Linked against the macOS 26 SDK, the items draw as Liquid
// Glass. Ported from desktop-tauri/src/toolbar_macos.rs.

import AppKit
import NeoKit
import NeoUI

@MainActor
final class ToolbarController: NSObject, NSToolbarDelegate, NSMenuDelegate {
    private let model: AppModel
    private let openSettings: () -> Void
    private weak var window: NSWindow?
    private var items: [NSToolbarItem.Identifier: NSToolbarItem] = [:]
    private var menus: [NSMenu: String] = [:]
    /// The entries each open menu was built from, by item id.
    private var built: [String: [MenuEntry]] = [:]

    private static let order: [String] = [ToolbarModel.server, ToolbarModel.whisper, ToolbarModel.members, ToolbarModel.settings]

    init(window: NSWindow, model: AppModel, openSettings: @escaping () -> Void) {
        self.window = window
        self.model = model
        self.openSettings = openSettings
        super.init()
        let tb = NSToolbar(identifier: "MumbleNeoToolbar")
        tb.delegate = self
        tb.displayMode = .iconOnly
        tb.allowsUserCustomization = false
        window.toolbar = tb
        track { [weak self] in self?.refresh() }
    }

    // MARK: - NSToolbarDelegate

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.flexibleSpace] + Self.order.map { NSToolbarItem.Identifier($0) }
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        if let existing = items[id] { return existing }
        guard let m = ToolbarModel.items(model).first(where: { $0.id == id.rawValue }) else { return nil }
        let item: NSToolbarItem
        switch m.kind {
        case .menu:
            let mi = NSMenuToolbarItem(itemIdentifier: id)
            let menu = NSMenu(title: m.label)
            menu.delegate = self
            menus[menu] = m.id
            mi.menu = menu
            mi.showsIndicator = true
            item = mi
        case .button:
            item = NSToolbarItem(itemIdentifier: id)
            item.target = self
            item.action = #selector(pressed(_:))
        }
        item.isBordered = true
        item.label = m.label
        item.paletteLabel = m.label
        item.toolTip = m.label
        item.image = NSImage(systemSymbolName: m.symbol, accessibilityDescription: m.label)
        items[id] = item
        apply(m, to: item)
        return item
    }

    /// Bring every item in line with the model (labels, enabled, hidden, on).
    func refresh() {
        let models = ToolbarModel.items(model)
        for m in models {
            if let item = items[NSToolbarItem.Identifier(m.id)] { apply(m, to: item) }
        }
        window?.subtitle = subtitle
    }

    private var subtitle: String {
        guard model.state.synced else { return "" }
        return model.state.config?.serverName ?? model.address
    }

    private func apply(_ m: ToolbarItemModel, to item: NSToolbarItem) {
        item.isEnabled = m.enabled
        item.isHidden = !m.visible
        item.label = m.label
        item.toolTip = m.label
        if m.id == ToolbarModel.whisper {
            // A latched target shows its name beside the symbol.
            (item as? NSMenuToolbarItem)?.title = m.active ? m.label : ""
            item.image = NSImage(systemSymbolName: m.active ? "waveform.badge.mic" : m.symbol, accessibilityDescription: m.label)
        }
        if m.id == ToolbarModel.members {
            item.image = NSImage(systemSymbolName: m.symbol, accessibilityDescription: m.label)
            if #available(macOS 26.0, *) {
                item.style = m.active ? .prominent : .plain
            }
        }
    }

    @objc private func pressed(_ sender: NSToolbarItem) {
        switch sender.itemIdentifier.rawValue {
        case ToolbarModel.settings: openSettings()
        case ToolbarModel.members: model.showMembers.toggle()
        default: break
        }
    }

    // MARK: - NSMenuDelegate

    func menuNeedsUpdate(_ menu: NSMenu) {
        guard let id = menus[menu], let m = ToolbarModel.items(model).first(where: { $0.id == id }) else { return }
        menu.removeAllItems()
        built[id] = m.entries
        for e in m.entries {
            switch e.kind {
            case .separator:
                menu.addItem(.separator())
            case .note:
                let it = NSMenuItem(title: e.label, action: nil, keyEquivalent: "")
                it.isEnabled = false
                if #available(macOS 14.0, *) {
                    menu.addItem(NSMenuItem.sectionHeader(title: e.label))
                } else {
                    menu.addItem(it)
                }
            case .item, .radio, .checkbox:
                let it = NSMenuItem(title: e.label, action: e.disabled ? nil : #selector(picked(_:)), keyEquivalent: "")
                it.target = self
                it.tag = e.id
                it.representedObject = id
                it.isEnabled = !e.disabled
                if let hint = e.hint { it.subtitle = hint }
                if case .radio(let on) = e.kind { it.state = on ? .on : .off }
                if case .checkbox(let on) = e.kind { it.state = on ? .on : .off }
                if e.danger {
                    it.attributedTitle = NSAttributedString(string: e.label, attributes: [.foregroundColor: NSColor.systemRed])
                }
                menu.addItem(it)
            }
        }
    }

    @objc private func picked(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, let e = built[id]?.first(where: { $0.id == sender.tag }),
            let action = e.action
        else { return }
        MenuActions.perform(action, model: model, openSettings: openSettings)
    }
}
