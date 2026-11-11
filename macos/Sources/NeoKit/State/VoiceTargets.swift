// Voice-target bindings -> VoiceTargetSet, as web/src/state/bind.ts does
// it: the stored bindings name users by fingerprint (sessions change on
// every reconnect) and channels by id or "the one you are in", so they are
// resolved against the roster and re-sent whenever the result changes and
// after every sync (the server forgets targets with the session). This is
// the only code that sends VoiceTargetSet; the editor just writes settings.

import Foundation

public enum VoiceTargets {
    /// The VoiceTarget commands for the stored bindings, now.
    public static func resolve(_ bindings: [VoiceTargetBinding], _ s: AppState) -> [(id: UInt32, targets: [VoiceTargetEntry])] {
        var byFingerprint: [String: SessionID] = [:]
        for u in s.users.values where u.session != s.session {
            if let fp = u.fingerprint { byFingerprint[fp] = u.session }
        }
        let me = s.selfUser
        return bindings.compactMap { b in
            guard b.id >= 1 && b.id <= 30 else { return nil }
            var targets: [VoiceTargetEntry] = []
            for t in b.targets {
                if let fps = t.fingerprints {
                    let sessions = fps.compactMap { byFingerprint[$0] }
                    if !sessions.isEmpty { targets.append(VoiceTargetEntry(sessions: sessions)) }
                }
                let channel = t.currentChannel ? me?.channel : t.channel
                if let channel, s.channels[channel] != nil {
                    targets.append(VoiceTargetEntry(channel: channel, group: t.group ?? "", links: t.links, children: t.children))
                }
            }
            return (UInt32(b.id), targets)
        }
    }
}

/// What has been sent, so only changes go out (bind.ts syncTargets).
@MainActor
public final class VoiceTargetSync {
    private var sent: [UInt32: [VoiceTargetEntry]] = [:]

    public init() {}

    /// The session ended or a new one synced: the server holds nothing.
    public func reset() { sent = [:] }

    /// The commands to send now (clears for bindings that went away, then
    /// every target whose resolution changed).
    public func changes(_ bindings: [VoiceTargetBinding], _ s: AppState) -> [ClientCommand] {
        guard case .connected = s.status, s.session != nil else { return [] }
        let now = VoiceTargets.resolve(bindings, s)
        let ids = Set(now.map(\.id))
        var out: [ClientCommand] = []
        for id in sent.keys.sorted() where !ids.contains(id) {
            sent[id] = nil
            out.append(.voiceTarget(id: id, targets: []))
        }
        for (id, targets) in now where sent[id] != targets {
            sent[id] = targets
            out.append(.voiceTarget(id: id, targets: targets))
        }
        return out
    }

    /// A send was refused: try again on the next change.
    public func failed(_ id: UInt32) { sent[id] = nil }
}

// MARK: - the editor's model (web components/dialogs/voiceTargets.ts)

/// Pure helpers for the voice targets editor: the stored model keeps people
/// by fingerprint and "your current channel" as a flag, so a target survives
/// reconnects; the editor shows each entry as either people or a channel.
public enum VoiceTargetEditing {
    public static let minTarget = 1
    public static let maxTarget = 30

    /// The id of another target already bound to `key`, if any.
    public static func keyConflict(_ targets: [VoiceTargetBinding], id: Int, key: String) -> Int? {
        key.isEmpty ? nil : targets.first { $0.id != id && $0.key == key }?.id
    }

    public static func nextFreeTargetId(_ targets: [VoiceTargetBinding]) -> Int? {
        let used = Set(targets.map(\.id))
        return (minTarget...maxTarget).first { !used.contains($0) }
    }

    /// Whether an entry names people (fingerprints) rather than a channel.
    public static func isPeople(_ t: StoredVoiceTarget) -> Bool {
        t.fingerprints != nil && t.channel == nil && !t.currentChannel
    }

    /// Split stored entries so each one is either people or a channel.
    public static func splitEntries(_ targets: [StoredVoiceTarget]) -> [StoredVoiceTarget] {
        var out: [StoredVoiceTarget] = []
        for t in targets {
            if let fps = t.fingerprints { out.append(StoredVoiceTarget(fingerprints: fps)) }
            if t.channel != nil || t.currentChannel {
                var c = t
                c.fingerprints = nil
                out.append(c)
            }
        }
        return out
    }

    /// Normalise an entry for storage; nil when it names nobody.
    public static func cleanEntry(_ t: StoredVoiceTarget) -> StoredVoiceTarget? {
        if t.channel != nil || t.currentChannel {
            var out = t.currentChannel ? StoredVoiceTarget(currentChannel: true) : StoredVoiceTarget(channel: t.channel)
            if let g = t.group?.trimmingCharacters(in: .whitespaces), !g.isEmpty { out.group = g }
            out.links = t.links
            out.children = t.children
            return out
        }
        var seen = Set<String>()
        let fps = (t.fingerprints ?? []).filter { seen.insert($0).inserted }
        return fps.isEmpty ? nil : StoredVoiceTarget(fingerprints: fps)
    }

    /// What Save stores: sorted, labelled, entries cleaned.
    public static func cleanBindings(_ list: [VoiceTargetBinding]) -> [VoiceTargetBinding] {
        list.map { b in
            let label = String(b.label.trimmingCharacters(in: .whitespaces).prefix(64))
            return VoiceTargetBinding(
                id: b.id, label: label.isEmpty ? "Target \(b.id)" : label, key: b.key, targets: b.targets.compactMap(cleanEntry))
        }
        .sorted { $0.id < $1.id }
    }

    /// "people", "shout" or both: what a binding reaches (CommandBar.tsx targetKind).
    public static func kind(_ b: VoiceTargetBinding) -> String {
        let people = b.targets.contains { $0.fingerprints?.isEmpty == false }
        let channel = b.targets.contains { $0.channel != nil || $0.currentChannel }
        return people && channel ? "people + shout" : channel ? "shout" : "people"
    }

    /// The binding that talks to exactly this one entry: an existing one, or
    /// a new binding (first free id, the given label, no key). The bindings
    /// to store (unchanged when it existed) and the id; nil when all 30 ids
    /// are taken. CommandBar.tsx whisperBinding, for channels too.
    public static func binding(
        _ bindings: [VoiceTargetBinding], for entry: StoredVoiceTarget, label: String
    ) -> (bindings: [VoiceTargetBinding], id: Int)? {
        if let found = bindings.first(where: { $0.targets.count == 1 && $0.targets[0] == entry }) { return (bindings, found.id) }
        guard let id = nextFreeTargetId(bindings) else { return nil }
        return ((bindings + [VoiceTargetBinding(id: id, label: label, targets: [entry])]).sorted { $0.id < $1.id }, id)
    }
}

// MARK: - where voice goes (web input/hotkeys.ts flush)

/// What decides the transmit state: voice-target keys held (whisper and
/// shout through a hotkey, the most recently pressed wins and transmits like
/// push to talk in any mic mode), the push-to-talk key, and the target
/// latched in the Whisper menu (it takes your voice in your normal mic mode
/// while no target key is held).
public struct TransmitArbiter: Equatable, Sendable {
    public struct Output: Equatable, Sendable {
        public var pttDown: Bool
        public var target: UInt32
    }
    /// Voice-target ids held, in press order.
    public private(set) var held: [UInt32] = []
    /// The push-to-talk key is down (ignored in the vad mode).
    public var ptt = false
    /// The Whisper menu's target (0: your channel).
    public var latched: UInt32 = 0
    /// The audio diagnostics' loopback test: voice to target 31 (the server
    /// sends it back), mic open, while no voice-target key is held.
    public var loopback = false
    public static let loopbackTarget: UInt32 = 31
    /// What was last sent to the engine.
    public var sent = Output(pttDown: false, target: 0)

    public init() {}

    public mutating func press(_ target: UInt32) {
        held.removeAll { $0 == target }
        held.append(target)
    }

    /// Release one held target, or all of them (nil).
    public mutating func release(_ target: UInt32?) {
        if let target { held.removeAll { $0 == target } } else { held = [] }
    }

    /// Keep only the held targets still bound (a deleted binding must not stay held).
    public mutating func keep(_ ids: Set<UInt32>) {
        held.removeAll { !ids.contains($0) }
    }

    /// Release everything: the session ended.
    public mutating func releaseAll() {
        held = []
        ptt = false
        loopback = false
    }

    public func output(micMode: MicMode) -> Output {
        let target = held.last ?? (loopback ? Self.loopbackTarget : 0)
        let pttDown = target != 0 || (ptt && micMode != .vad)
        return Output(pttDown: pttDown, target: target != 0 ? target : latched)
    }
}

// MARK: - AppModel: whisper and shout

extension AppModel {
    /// Talk to voice target `target` (1-30) while it is held: a whisper or
    /// shout hotkey went down (lane 3.2's Carbon and in-window keys call
    /// this). It transmits like push to talk in any mic mode; the most
    /// recently started target wins until it stops.
    public func startWhisper(target: UInt32) {
        guard case .connected = state.status, (1...30).contains(target),
            settings.settings.voiceTargets.contains(where: { UInt32($0.id) == target })
        else { return }
        transmitArbiter.press(target)
        flushTransmit()
    }

    /// The hotkey of `target` went up; nil releases every held target.
    public func stopWhisper(target: UInt32? = nil) {
        transmitArbiter.release(target)
        flushTransmit()
    }

    /// The push-to-talk key went down or up (ignored in the vad mode). It
    /// goes through the same arbiter as the target keys, so releasing one
    /// never cuts the other.
    public func setPushToTalk(_ down: Bool) {
        transmitArbiter.ptt = down
        flushTransmit()
    }

    /// The audio diagnostics' loopback test on or off (target 31, mic open).
    /// It goes through the arbiter like the keys, so push to talk can't send
    /// the test voice to your channel instead.
    public func setLoopback(_ on: Bool) {
        transmitArbiter.loopback = on
        flushTransmit()
    }

    /// Where voice goes now: 0 your channel, 1-30 a voice target, 31 the loopback test.
    public var transmitTarget: UInt32 { transmitArbiter.sent.target }

    /// Send the transmit state when it changed.
    func flushTransmit() {
        let out = transmitArbiter.output(micMode: settings.settings.micMode)
        guard out != transmitArbiter.sent else { return }
        transmitArbiter.sent = out
        engine.setTransmit(TransmitState(pttDown: out.pttDown, target: out.target))
    }

    /// The bindings changed: a latched or held target whose binding is gone
    /// goes back to your channel.
    func pruneWhisper() {
        let ids = Set(settings.settings.voiceTargets.map { UInt32($0.id) })
        transmitArbiter.keep(ids)
        if whisperTarget != 0 && !ids.contains(whisperTarget) { whisperTarget = 0 } else { flushTransmit() }
    }

    /// The session ended: nothing stays held, and a new one starts on normal talk.
    func resetWhisper() {
        transmitArbiter.releaseAll()
        if whisperTarget != 0 { whisperTarget = 0 } else { flushTransmit() }
    }

    /// "Whisper to <user>": latch the target that whispers to exactly them
    /// (an existing one, or a new one named after them). Returns its id.
    @discardableResult
    public func whisperTo(_ session: SessionID) async -> UInt32? {
        guard let u = state.users[session], let fp = u.fingerprint else { return nil }
        return await latch(StoredVoiceTarget(fingerprints: [fp]), label: u.name)
    }

    /// Shout into a channel: latch the target that talks to exactly it.
    @discardableResult
    public func shoutTo(_ channel: ChannelID) async -> UInt32? {
        guard let ch = state.channels[channel] else { return nil }
        return await latch(StoredVoiceTarget(channel: channel), label: "Shout \(ch.parent == nil ? "Root" : ch.name)")
    }

    private func latch(_ entry: StoredVoiceTarget, label: String) async -> UInt32? {
        let bindings = settings.settings.voiceTargets
        guard let r = VoiceTargetEditing.binding(bindings, for: entry, label: label) else {
            toast("All 30 voice targets are in use. Remove one in Edit voice targets… first.", .error)
            return nil
        }
        if r.bindings != bindings { settings.update { $0.voiceTargets = r.bindings } }
        // Sent before the latch (libneo refuses voice to a target it has
        // not seen defined, so nothing is lost either way).
        await syncVoiceTargetsNow()
        whisperTarget = UInt32(r.id)
        return UInt32(r.id)
    }
}
