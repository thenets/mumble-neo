// Keyboard control of the transmit path, a port of web/src/input/hotkeys.ts:
//   - the push-to-talk key (in the PTT modes) holds the gate open;
//   - a voice-target binding, held, transmits to VoiceTarget `id` (whisper /
//     shout) in any mic mode; the most recently pressed held binding wins;
//   - M toggles mute, D toggles deafen.
// Keys pressed while typing in a text view are ignored (a key already held
// is still released). The window's keys are released when it stops being
// the key window, because the matching key-up will never arrive and a stuck
// PTT is an open microphone.
//
// Two more sources reach it from outside the window, through Carbon hot
// keys (NeoApp/Hotkeys.swift): the global push-to-talk key, and the
// voice-target keys that do not type text. They work while the app is in
// the background, so losing focus leaves them alone; a disconnect releases
// them with everything else. The mic is open while any source holds it, and
// a change goes out only when the result changes, so the sources never
// fight.
//
// The Whisper menu's latched target is AppModel.whisperTarget; this only
// says when a held binding takes over (`transmitTo(id)`) and gives it back
// (`transmitTo(0)`). The audio diagnostics' loopback test is one more
// holder: target 31, mic open, until it is switched off.

import Foundation
import Observation

@MainActor
@Observable
public final class TransmitKeys {
    public struct Binding: Equatable, Sendable {
        public var id: UInt32
        /// KeyboardEvent.code.
        public var key: String
        public init(id: UInt32, key: String) {
            self.id = id
            self.key = key
        }
    }

    public struct Config: Equatable, Sendable {
        public var micMode: MicMode
        public var pttKey: String
        public var bindings: [Binding]
        public init(micMode: MicMode, pttKey: String, bindings: [Binding] = []) {
            self.micMode = micMode
            self.pttKey = pttKey
            self.bindings = bindings
        }

        /// The settings' part this reads (bindings without a key are left out).
        public static func from(_ s: Settings) -> Config {
            Config(micMode: s.micMode, pttKey: s.pttKey, bindings: s.voiceTargets.filter { !$0.key.isEmpty }.map { Binding(id: UInt32($0.id), key: $0.key) })
        }
    }

    public struct Actions {
        /// The gate's push-to-talk input.
        public var setPushToTalk: @MainActor (Bool) -> Void
        /// Voice to this target while held (1...30 a binding, 31 the loopback
        /// test); 0 gives it back to the Whisper menu's choice.
        public var transmitTo: @MainActor (UInt32) -> Void
        public var toggleMute: @MainActor () -> Void
        public var toggleDeaf: @MainActor () -> Void
        /// Whether the window's keys apply now (connected, no sheet open).
        public var enabled: @MainActor () -> Bool
        /// Whether the global keys may open the mic (connected).
        public var globalEnabled: @MainActor () -> Bool
        public init(
            setPushToTalk: @escaping @MainActor (Bool) -> Void, transmitTo: @escaping @MainActor (UInt32) -> Void, toggleMute: @escaping @MainActor () -> Void,
            toggleDeaf: @escaping @MainActor () -> Void, enabled: @escaping @MainActor () -> Bool, globalEnabled: @escaping @MainActor () -> Bool
        ) {
            self.setPushToTalk = setPushToTalk
            self.transmitTo = transmitTo
            self.toggleMute = toggleMute
            self.toggleDeaf = toggleDeaf
            self.enabled = enabled
            self.globalEnabled = globalEnabled
        }
    }

    public static let loopbackTarget: UInt32 = 31

    private struct Held: Equatable {
        var code: String
        /// Pressed through a Carbon hot key (survives losing focus).
        var global: Bool
    }

    @ObservationIgnored private let actions: Actions
    public private(set) var config: Config
    /// Held transmit keys, in press order.
    @ObservationIgnored private var held: [Held] = []
    /// The global push-to-talk key is down.
    @ObservationIgnored private var globalDown = false
    /// What is being sent now: the push-to-talk input and the held target (0: none).
    public private(set) var pttDown = false
    public private(set) var target: UInt32 = 0
    /// The audio diagnostics' loopback test is on.
    public private(set) var loopback = false
    /// The key recorder in Settings is listening: no key does anything, and
    /// the global hot keys are unregistered so the recorder sees them.
    public var recording = false {
        didSet { if recording && !oldValue { releaseAll() } }
    }
    /// Why a global key could not be registered, by what it is for
    /// ("ptt", "target-<id>"); set by the Carbon side, shown in Settings.
    public var registrationErrors: [String: String] = [:]

    public init(actions: Actions, config: Config) {
        self.actions = actions
        self.config = config
    }

    public func configure(_ config: Config) {
        guard config != self.config else { return }
        self.config = config
        // A key that stopped being a transmit key must not stay held.
        held = held.filter { isTransmitKey($0.code) }
        if config.micMode == .vad { globalDown = false }
        flush()
    }

    /// A key press in the window. `characters` decides M and D (the
    /// layout's letters); `typing` is a text view having focus. True when
    /// the key was used (the event is swallowed).
    @discardableResult
    public func keyDown(code: String, characters: String? = nil, modifiers: KeyModifiers = [], isRepeat: Bool = false, typing: Bool = false) -> Bool {
        guard !recording, actions.enabled() else { return false }
        if isTransmitKey(code) {
            if held.contains(where: { $0.code == code }) { return true }
            if typing { return false }
            held.append(Held(code: code, global: false))
            flush()
            return true
        }
        if isRepeat || typing || !modifiers.isDisjoint(with: [.control, .command, .option]) { return false }
        let letter = characters?.lowercased() ?? (code == "KeyM" ? "m" : code == "KeyD" ? "d" : nil)
        switch letter {
        case "m": actions.toggleMute()
        case "d": actions.toggleDeaf()
        default: return false
        }
        return true
    }

    /// A key release in the window.
    @discardableResult
    public func keyUp(code: String) -> Bool {
        guard let i = held.firstIndex(where: { $0.code == code && !$0.global }) else { return false }
        held.remove(at: i)
        flush()
        return true
    }

    /// The global push-to-talk key went down or up. Ignored in voice
    /// activity and, when pressed, while globalEnabled() says no.
    public func pushToTalk(_ down: Bool) {
        if down && (recording || config.micMode == .vad || !actions.globalEnabled()) { return }
        if down == globalDown { return }
        globalDown = down
        flush()
    }

    /// A global voice-target key (a binding's code) went down or up.
    public func globalBinding(code: String, down: Bool) {
        if down {
            guard !recording, actions.globalEnabled(), binding(for: code) != nil,
                  !held.contains(where: { $0.code == code }) else { return }
            held.append(Held(code: code, global: true))
        } else {
            guard let i = held.firstIndex(where: { $0.code == code && $0.global }) else { return }
            held.remove(at: i)
        }
        flush()
    }

    /// The loopback test: your voice to target 31 (the server sends it back), mic open.
    public func setLoopback(_ on: Bool) {
        guard on != loopback else { return }
        loopback = on
        flush()
    }

    /// Release the keys held in the window (it stopped being key); the global keys stay.
    public func releaseKeys() {
        held.removeAll { !$0.global }
        flush()
    }

    /// Release everything held, the global keys and the loopback test too (disconnect).
    public func releaseAll() {
        held = []
        globalDown = false
        loopback = false
        flush()
    }

    /// Whether a code is a key the window's monitor must look at (tests, monitor).
    public func isTransmitKey(_ code: String) -> Bool {
        !code.isEmpty && (binding(for: code) != nil || isPtt(code))
    }

    private func binding(for code: String) -> Binding? {
        code.isEmpty ? nil : config.bindings.first { $0.key == code }
    }

    private func isPtt(_ code: String) -> Bool { config.micMode != .vad && code == config.pttKey }

    private func flush() {
        var t: UInt32 = 0
        for h in held.reversed() {
            if let b = binding(for: h.code) {
                t = b.id
                break
            }
        }
        if loopback && t == 0 { t = Self.loopbackTarget }
        // A held binding transmits like push-to-talk, whatever the mic mode.
        let down = t != 0 || held.contains { isPtt($0.code) } || (globalDown && config.micMode != .vad)
        if t != target {
            target = t
            actions.transmitTo(t)
        }
        if down != pttDown {
            pttDown = down
            actions.setPushToTalk(down)
        }
    }
}
