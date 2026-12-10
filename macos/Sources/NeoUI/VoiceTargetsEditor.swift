// The voice targets editor: targets 1-30, each whispering to people (kept
// by identity fingerprint, so it still reaches them after they reconnect)
// and shouting into channels (one, or "your current channel", with an
// optional group filter, linked channels and subchannels), and the key held
// to talk to it. A port of web/src/components/dialogs/VoiceTargetsEditorDialog.tsx.
// Save writes settings.voiceTargets; AppModel's VoiceTargetSync resolves
// them and sends the VoiceTargetSets, so nothing here talks to the server.
//
// On the iPhone the targets are a pushed list (a target's editor one level
// down) instead of the Mac's two columns, and there is no key to capture: a
// key set elsewhere shows read only and can be cleared.

import NeoKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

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
        content
            .onAppear {
                guard !loaded else { return }
                loaded = true
                list = saved.map { VoiceTargetBinding(id: $0.id, label: $0.label, key: $0.key, targets: VoiceTargetEditing.splitEntries($0.targets)) }
                #if os(macOS)
                selected = list.first?.id
                #endif
                model.ensurePermissions(rootChannel)
            }
    }

    #if os(iOS)
    private var content: some View {
        NavigationStack {
            List {
                ForEach(list) { b in
                    NavigationLink(value: b.id) { row(b) }
                }
                .onDelete { list.remove(atOffsets: $0) }
                Section {
                    Button { add() } label: { Label("New Target", systemImage: "plus") }
                        .disabled(list.count >= VoiceTargetEditing.maxTarget)
                } footer: {
                    Text("Talk to a target from the voice controls to whisper to people or shout into channels.")
                }
            }
            .overlay {
                if list.isEmpty { Text("No voice targets yet.").foregroundStyle(.secondary) }
            }
            .navigationTitle("Voice Targets")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: Int.self) { id in
                if let i = list.firstIndex(where: { $0.id == id }) {
                    TargetEditor(target: $list[i], conflict: conflict(for: id))
                        .navigationTitle(list[i].label.isEmpty ? "Target \(id)" : list[i].label)
                        .navigationBarTitleDisplayMode(.inline)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.closeDialog() } }
                ToolbarItem(placement: .confirmationAction) { Button("Save") { save() }.disabled(!dirty) }
            }
        }
    }
    #endif

    private func row(_ b: VoiceTargetBinding) -> some View {
        HStack(spacing: 8) {
            Text("\(b.id)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                .frame(minWidth: 18, alignment: .trailing)
            Text(b.label.isEmpty ? "Target \(b.id)" : b.label).lineLimit(1)
            Spacer(minLength: 0)
            if !b.key.isEmpty { KeyCap(text: KeyNames.label(b.key)) }
        }
    }

    #if os(macOS)
    private var content: some View {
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
    }

    private var targetList: some View {
        VStack(alignment: .leading, spacing: 0) {
            List(selection: $selected) {
                ForEach(list) { b in
                    row(b).tag(b.id)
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
    #endif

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
                #if os(macOS)
                KeyCaptureField(key: $target.key, conflict: conflict)
                #else
                if !target.key.isEmpty {
                    LabeledContent("Key") {
                        HStack {
                            KeyCap(text: KeyNames.label(target.key))
                            Button("Clear") { target.key = "" }.controlSize(.small)
                        }
                    }
                }
                #endif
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
public struct KeyCap: View {
    let text: String
    public init(text: String) { self.text = text }

    public var body: some View {
        Text(text)
            .font(.caption.monospaced())
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 4))
    }
}

// MARK: - key capture

#if os(macOS)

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
                // The shared table (NeoKit KeyCodes); modifier keys alone are not a binding.
                if let code = KeyCodes.code(forKey: event.keyCode), KeyCodes.modifier(ofCode: code) == nil { onKey?(.code(code)) }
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
#endif
