// The voice targets editor: targets 1-30, each whispering to people (kept
// by identity fingerprint, so it still reaches them after they reconnect)
// and shouting into channels (one, or "your current channel", with an
// optional group filter, linked channels and subchannels), and the key held
// to talk to it. A port of web/src/components/dialogs/VoiceTargetsEditorDialog.tsx.
// Save writes settings.voiceTargets; AppModel's VoiceTargetSync resolves
// them and sends the VoiceTargetSets, so nothing here talks to the server.

import AppKit
import NeoKit
import SwiftUI

/// The channel picker's value for "whichever channel you are in".
private let currentChannelTag = -1

public struct VoiceTargetsEditor: View {
    @Environment(AppModel.self) private var model
    @State private var list: [VoiceTargetBinding] = []
    @State private var selected: Int?
    @State private var loaded = false

    public init() {}

    private var saved: [VoiceTargetBinding] { model.settings.settings.voiceTargets }
    private var cleaned: [VoiceTargetBinding] { VoiceTargetEditing.cleanBindings(list) }
    private var dirty: Bool { cleaned != VoiceTargetEditing.cleanBindings(saved) }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(
                symbol: "person.wave.2.fill", title: "Voice Targets",
                subtitle: "Hold a target’s key to whisper to people or shout into channels.")
            HStack(alignment: .top, spacing: 0) {
                targetList
                Divider()
                Group {
                    if let i = list.firstIndex(where: { $0.id == selected }) {
                        TargetEditor(target: $list[i], conflict: conflict(for: list[i].id))
                            .id(list[i].id)
                    } else {
                        ContentUnavailableView(
                            "No Target Selected", systemImage: "person.wave.2",
                            description: Text("Create a target to whisper to specific people or shout into channels."))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            .frame(minHeight: 400)
            Divider()
            HStack {
                Spacer()
                Button("Cancel") { model.closeDialog() }
                    .keyboardShortcut(.cancelAction)
                Button("Save") { save() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!dirty)
            }
            .padding(14)
        }
        .frame(minWidth: 680, idealWidth: 720)
        .onAppear {
            guard !loaded else { return }
            loaded = true
            list = saved.map { VoiceTargetBinding(id: $0.id, label: $0.label, key: $0.key, targets: VoiceTargetEditing.splitEntries($0.targets)) }
            selected = list.first?.id
            model.ensurePermissions(rootChannel)
        }
    }

    private var targetList: some View {
        VStack(alignment: .leading, spacing: 0) {
            List(selection: $selected) {
                ForEach(list) { b in
                    HStack(spacing: 8) {
                        Text("\(b.id)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                            .frame(minWidth: 18, alignment: .trailing)
                        Text(b.label.isEmpty ? "Target \(b.id)" : b.label).lineLimit(1)
                        Spacer(minLength: 0)
                        if !b.key.isEmpty { KeyCap(text: KeyNames.label(b.key)) }
                    }
                    .tag(b.id)
                }
            }
            .listStyle(.sidebar)
            .overlay {
                if list.isEmpty { Text("No voice targets yet.").foregroundStyle(.secondary) }
            }
            HStack(spacing: 6) {
                Button { add() } label: { Label("New Target", systemImage: "plus") }
                    .disabled(list.count >= VoiceTargetEditing.maxTarget)
                Button(role: .destructive) { remove() } label: { Label("Delete", systemImage: "minus") }
                    .disabled(selected == nil)
            }
            .controlSize(.small)
            .labelStyle(.iconOnly)
            .padding(8)
        }
        .frame(width: 210)
    }

    private func add() {
        guard let id = VoiceTargetEditing.nextFreeTargetId(list) else { return }
        list = (list + [VoiceTargetBinding(id: id, label: "Target \(id)")]).sorted { $0.id < $1.id }
        selected = id
    }

    private func remove() {
        guard let sel = selected else { return }
        list.removeAll { $0.id == sel }
        selected = list.first?.id
    }

    private func conflict(for id: Int) -> (String) -> String? {
        let s = model.settings.settings
        let list = self.list
        return { key in
            if s.micMode != .vad && key == s.pttKey { return "push to talk" }
            return VoiceTargetEditing.keyConflict(list, id: id, key: key).map { "target \($0)" }
        }
    }

    private func save() {
        let next = cleaned
        model.settings.update { $0.voiceTargets = next }
        model.toast("Voice targets saved.")
        model.closeDialog()
    }
}

/// One target: name, key, and what it talks to.
private struct TargetEditor: View {
    @Binding var target: VoiceTargetBinding
    let conflict: (String) -> String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                LabeledContent("Name") {
                    TextField("Name", text: $target.label, prompt: Text("Target \(target.id)"))
                        .labelsHidden()
                        .onChange(of: target.label) { _, v in if v.count > 64 { target.label = String(v.prefix(64)) } }
                }
                KeyCaptureField(key: $target.key, conflict: conflict)
                Text("Talks to").font(.headline).padding(.top, 4)
                if target.targets.isEmpty {
                    Text("Add people or channels below.").foregroundStyle(.secondary)
                }
                ForEach(target.targets.indices, id: \.self) { i in
                    EntryCard(
                        index: i, entry: $target.targets[i],
                        remove: { target.targets.remove(at: i) })
                }
                HStack {
                    Button { target.targets.append(StoredVoiceTarget(fingerprints: [])) } label: {
                        Label("Add People", systemImage: "person.badge.plus")
                    }
                    Button { target.targets.append(StoredVoiceTarget(currentChannel: true)) } label: {
                        Label("Add Channel", systemImage: "plus.rectangle.on.rectangle")
                    }
                }
                .controlSize(.small)
            }
            .padding(16)
        }
    }
}

/// A people or channel entry of a target.
private struct EntryCard: View {
    let index: Int
    @Binding var entry: StoredVoiceTarget
    let remove: () -> Void
    @Environment(AppModel.self) private var model
    @State private var filter = ""

    var body: some View {
        let people = VoiceTargetEditing.isPeople(entry)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(people ? "People" : "Channel", systemImage: people ? "person.2.fill" : "speaker.wave.2.fill")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button("Remove", role: .destructive, action: remove)
                    .controlSize(.small)
                    .accessibilityLabel("Remove \(people ? "people" : "channel") entry \(index + 1)")
            }
            if people { peopleList } else { channelFields }
        }
        .padding(12)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
    }

    // MARK: people

    @ViewBuilder
    private var peopleList: some View {
        let s = model.state
        let users = s.users.values.filter { $0.session != s.session }.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        let selected = Set(entry.fingerprints ?? [])
        let online = Set(users.compactMap(\.fingerprint))
        let offline = selected.subtracting(online).sorted()
        let q = filter.trimmingCharacters(in: .whitespaces).lowercased()
        let shown = users.filter { q.isEmpty || $0.name.lowercased().contains(q) }
        if users.count > 6 {
            TextField("Filter people", text: $filter).textFieldStyle(.roundedBorder)
        }
        VStack(alignment: .leading, spacing: 4) {
            ForEach(shown) { u in
                Toggle(isOn: Binding(get: { u.fingerprint.map(selected.contains) ?? false }, set: { _ in toggle(u.fingerprint) })) {
                    Text(u.name + (u.fingerprint == nil ? " (no identity)" : ""))
                }
                .disabled(u.fingerprint == nil)
            }
            ForEach(offline, id: \.self) { fp in
                Toggle(isOn: Binding(get: { true }, set: { _ in toggle(fp) })) {
                    Text("Offline · \(fp.prefix(12))…").foregroundStyle(.secondary)
                }
            }
            if users.isEmpty && offline.isEmpty {
                Text("Nobody else is online.").foregroundStyle(.secondary)
            }
        }
        Text("People are remembered by identity, so the target still reaches them after they reconnect.")
            .font(.caption).foregroundStyle(.secondary)
    }

    private func toggle(_ fp: String?) {
        guard let fp else { return }
        var fps = entry.fingerprints ?? []
        if let i = fps.firstIndex(of: fp) { fps.remove(at: i) } else { fps.append(fp) }
        entry = StoredVoiceTarget(fingerprints: fps)
    }

    // MARK: channel

    @ViewBuilder
    private var channelFields: some View {
        let s = model.state
        let me = s.selfUser
        let channel = entry.currentChannel ? me?.channel : entry.channel
        Picker("Channel", selection: Binding(get: { channelTag }, set: setChannel)) {
            Text("Your current channel").tag(currentChannelTag)
            Divider()
            ForEach(flatChannels(), id: \.channel.id) { item in
                Text(String(repeating: "    ", count: item.depth) + (item.channel.parent == nil ? "Root" : item.channel.name))
                    .tag(Int(item.channel.id))
            }
            if !entry.currentChannel, let c = entry.channel, s.channels[c] == nil {
                Text("Channel \(c) (gone)").tag(Int(c))
            }
        }
        LabeledContent("Only group") {
            TextField("Only group", text: Binding(get: { entry.group ?? "" }, set: { entry.group = $0 }), prompt: Text("everyone in it"))
                .labelsHidden()
                .autocorrectionDisabled()
        }
        Text("Optional, e.g. admin or ~in.").font(.caption).foregroundStyle(.secondary)
        HStack(spacing: 18) {
            Toggle("Linked channels", isOn: $entry.links)
            Toggle("Subchannels", isOn: $entry.children)
        }
        if let channel, Reducer.permissionKnown(s, channel), !model.can(channel, Perm.whisper) {
            Label("You do not have Whisper permission in this channel.", systemImage: "exclamationmark.triangle.fill")
                .font(.caption).foregroundStyle(Neo.warn)
        }
    }

    private var channelTag: Int {
        entry.currentChannel ? currentChannelTag : Int(entry.channel ?? rootChannel)
    }

    private func setChannel(_ tag: Int) {
        if tag == currentChannelTag {
            entry.currentChannel = true
            entry.channel = nil
        } else {
            entry.currentChannel = false
            entry.channel = ChannelID(tag)
            model.ensurePermissions(ChannelID(tag))
        }
    }

    private func flatChannels() -> [(channel: Channel, depth: Int)] {
        var out: [(Channel, Int)] = []
        func walk(_ n: TreeNode, _ depth: Int) {
            out.append((n.channel, depth))
            for c in n.children { walk(c, depth + 1) }
        }
        let tree = model.tree
        if let root = tree.root { walk(root, 0) }
        for o in tree.orphans { walk(o, 0) }
        return out.map { (channel: $0.0, depth: $0.1) }
    }
}

/// A key shown as a key cap.
struct KeyCap: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.caption.monospaced())
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 4))
    }
}

// MARK: - key capture

/// Click, then press the key to hold while talking: Escape cancels,
/// Delete clears. Stores the key as a KeyboardEvent.code, like the web
/// client's settings (Settings round-trip between the two).
private struct KeyCaptureField: View {
    @Binding var key: String
    let conflict: (String) -> String?
    @State private var capturing = false
    @State private var warning: String?

    var body: some View {
        LabeledContent("Key") {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Button(capturing ? "Press a key…" : key.isEmpty ? "Not bound" : KeyNames.label(key)) {
                        capturing.toggle()
                        warning = nil
                    }
                    .background(KeyCatcher(active: $capturing, onKey: pressed))
                    if !key.isEmpty && !capturing {
                        Button("Clear") { key = "" }.controlSize(.small)
                    }
                }
                Text(capturing ? "Escape cancels, Delete clears." : "Click, then press the key to hold while talking.")
                    .font(.caption).foregroundStyle(.secondary)
                if let warning {
                    Text(warning).font(.caption).foregroundStyle(Neo.warn)
                }
            }
        }
    }

    private func pressed(_ result: KeyCatcher.Result) {
        capturing = false
        switch result {
        case .cancel: break
        case .clear: key = ""
        case .code(let code):
            if let other = conflict(code) {
                warning = "\(KeyNames.label(code)) is also bound to \(other); the key pressed last wins while both are held."
            } else {
                warning = nil
            }
            key = code
        }
    }
}

/// Takes the next key press while active (an AppKit view that becomes first responder).
private struct KeyCatcher: NSViewRepresentable {
    enum Result: Equatable { case cancel, clear, code(String) }
    @Binding var active: Bool
    let onKey: (Result) -> Void

    func makeNSView(context: Context) -> CatcherView { CatcherView() }

    func updateNSView(_ v: CatcherView, context: Context) {
        v.onKey = onKey
        v.onResign = { if active { DispatchQueue.main.async { active = false } } }
        if active, v.window?.firstResponder !== v {
            DispatchQueue.main.async { v.window?.makeFirstResponder(v) }
        } else if !active, v.window?.firstResponder === v {
            DispatchQueue.main.async { v.window?.makeFirstResponder(nil) }
        }
    }

    final class CatcherView: NSView {
        var onKey: ((Result) -> Void)?
        var onResign: (() -> Void)?
        override var acceptsFirstResponder: Bool { true }
        override func resignFirstResponder() -> Bool {
            onResign?()
            return super.resignFirstResponder()
        }
        override func keyDown(with event: NSEvent) {
            let plain = event.modifierFlags.intersection([.command, .control, .option]).isEmpty
            switch event.keyCode {
            case 53: onKey?(.cancel)  // Escape
            case 51 where plain, 117 where plain: onKey?(.clear)  // Delete, Forward Delete
            case 48: onKey?(.cancel)  // Tab
            default:
                if let code = KeyCodes.code(event.keyCode) { onKey?(.code(code)) }
            }
        }
        // Escape cancels the capture, not the dialog.
        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            guard window?.firstResponder === self, event.keyCode == 53 else { return super.performKeyEquivalent(with: event) }
            onKey?(.cancel)
            return true
        }
        override func cancelOperation(_ sender: Any?) { onKey?(.cancel) }
        // Modifier keys alone are not a binding: keep waiting.
        override func flagsChanged(with event: NSEvent) {}
    }
}

/// macOS virtual key codes as KeyboardEvent.code names (layout independent,
/// as the web client stores them). Modifiers are left out on purpose.
public enum KeyCodes {
    public static func code(_ keyCode: UInt16) -> String? { table[keyCode] }

    static let table: [UInt16: String] = {
        var t: [UInt16: String] = [:]
        let letters: [(UInt16, String)] = [
            (0, "A"), (11, "B"), (8, "C"), (2, "D"), (14, "E"), (3, "F"), (5, "G"), (4, "H"), (34, "I"), (38, "J"),
            (40, "K"), (37, "L"), (46, "M"), (45, "N"), (31, "O"), (35, "P"), (12, "Q"), (15, "R"), (1, "S"), (17, "T"),
            (32, "U"), (9, "V"), (13, "W"), (7, "X"), (16, "Y"), (6, "Z"),
        ]
        for (k, l) in letters { t[k] = "Key\(l)" }
        let digits: [(UInt16, Int)] = [(29, 0), (18, 1), (19, 2), (20, 3), (21, 4), (23, 5), (22, 6), (26, 7), (28, 8), (25, 9)]
        for (k, d) in digits { t[k] = "Digit\(d)" }
        let fkeys: [(UInt16, Int)] = [
            (122, 1), (120, 2), (99, 3), (118, 4), (96, 5), (97, 6), (98, 7), (100, 8), (101, 9), (109, 10), (103, 11), (111, 12),
            (105, 13), (107, 14), (113, 15), (106, 16), (64, 17), (79, 18), (80, 19), (90, 20),
        ]
        for (k, f) in fkeys { t[k] = "F\(f)" }
        let pad: [(UInt16, String)] = [
            (82, "Numpad0"), (83, "Numpad1"), (84, "Numpad2"), (85, "Numpad3"), (86, "Numpad4"), (87, "Numpad5"),
            (88, "Numpad6"), (89, "Numpad7"), (91, "Numpad8"), (92, "Numpad9"), (65, "NumpadDecimal"), (67, "NumpadMultiply"),
            (69, "NumpadAdd"), (75, "NumpadDivide"), (78, "NumpadSubtract"), (76, "NumpadEnter"), (81, "NumpadEqual"),
        ]
        for (k, n) in pad { t[k] = n }
        let other: [(UInt16, String)] = [
            (49, "Space"), (36, "Enter"), (50, "Backquote"), (27, "Minus"), (24, "Equal"), (33, "BracketLeft"),
            (30, "BracketRight"), (42, "Backslash"), (41, "Semicolon"), (39, "Quote"), (43, "Comma"), (47, "Period"),
            (44, "Slash"), (123, "ArrowLeft"), (124, "ArrowRight"), (125, "ArrowDown"), (126, "ArrowUp"), (115, "Home"),
            (119, "End"), (116, "PageUp"), (121, "PageDown"), (114, "Insert"), (10, "IntlBackslash"),
        ]
        for (k, n) in other { t[k] = n }
        return t
    }()
}
