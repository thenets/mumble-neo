// Global keys through Carbon's RegisterEventHotKey: the global push-to-talk
// key (`globalPttKey`, an Electron accelerator, as desktop-tauri/src/ptt.rs
// registers it) and the voice-target keys (`voiceTargets[].key`). Carbon
// hot keys report the press and the release, work while another app is in
// front, and need no Accessibility permission (a CGEventTap would).
//
// A registered hot key takes that key away from every other app, so:
//   - a voice-target key that types text on its own (a letter, Space, a
//     digit) is not registered globally; it works in the window only, through
//     the key monitor. F13, an arrow or a numpad key are fine;
//   - while the key recorder in Settings listens, nothing is registered, so
//     it can record a key that is one of ours.
// What could not be registered (another app holds it) is reported in
// TransmitKeys.registrationErrors, which the Shortcuts pane shows.
//
// Both sources feed TransmitKeys (NeoKit/Input/TransmitKeys.swift), which
// decides what the gate and the voice target do.

import AppKit
import Carbon.HIToolbox
import NeoKit

@MainActor
final class CarbonHotkeys: GlobalHotkeys {
    typealias Registration = GlobalKeyPlan.Registration
    typealias Action = GlobalKeyPlan.Action

    private static let signature: OSType = 0x4D4E_656F  // "MNeo"
    private static weak var shared: CarbonHotkeys?

    private let keys: TransmitKeys
    private var handler: EventHandlerRef?
    private var refs: [UInt32: EventHotKeyRef] = [:]
    private var active: [Registration] = []
    private var actions: [UInt32: Action] = [:]

    init(keys: TransmitKeys) { self.keys = keys }

    func install(model: AppModel) {
        Self.shared = self
        installHandler()
        track { [weak self, weak model] in
            guard let self, let model else { return }
            self.sync(model.settings.settings, recording: self.keys.recording)
        }
    }

    private func sync(_ s: NeoKit.Settings, recording: Bool) {
        let (want, wantErrors) = GlobalKeyPlan.wanted(s, recording: recording)
        var errors = wantErrors
        if want != active {
            unregisterAll()
            for r in want {
                var ref: EventHotKeyRef?
                let id = EventHotKeyID(signature: Self.signature, id: r.id)
                let st = RegisterEventHotKey(r.keyCode, r.modifiers, id, GetApplicationEventTarget(), 0, &ref)
                if st == noErr, let ref {
                    refs[r.id] = ref
                    actions[r.id] = r.action
                } else {
                    errors[r.slot] = "“\(r.label)” could not be registered: another application may already use it"
                    FileHandle.standardError.write(Data("mumble-neo: hot key \(r.label): RegisterEventHotKey \(st)\n".utf8))
                }
            }
            active = want
        } else {
            // Unchanged registrations keep their earlier failures.
            for (slot, e) in keys.registrationErrors where want.contains(where: { $0.slot == slot }) { errors[slot] = e }
        }
        if errors != keys.registrationErrors { keys.registrationErrors = errors }
    }

    private func unregisterAll() {
        for ref in refs.values { UnregisterEventHotKey(ref) }
        // A key held while it is unregistered never sends its release.
        for a in actions.values {
            switch a {
            case .pushToTalk: keys.pushToTalk(false)
            case .binding(let code): keys.globalBinding(code: code, down: false)
            }
        }
        refs = [:]
        actions = [:]
    }

    private func installHandler() {
        guard handler == nil else { return }
        var specs = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let st = InstallEventHandler(GetApplicationEventTarget(), { _, event, _ -> OSStatus in
            guard let event else { return OSStatus(eventNotHandledErr) }
            var hk = EventHotKeyID()
            let got = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                                        MemoryLayout<EventHotKeyID>.size, nil, &hk)
            guard got == noErr, hk.signature == CarbonHotkeys.signature else { return OSStatus(eventNotHandledErr) }
            let down = GetEventKind(event) == UInt32(kEventHotKeyPressed)
            let id = hk.id
            // Carbon delivers application events on the main thread.
            MainActor.assumeIsolated { CarbonHotkeys.shared?.fire(id, down: down) }
            return noErr
        }, specs.count, &specs, nil, &handler)
        if st != noErr { FileHandle.standardError.write(Data("mumble-neo: InstallEventHandler \(st)\n".utf8)) }
    }

    private func fire(_ id: UInt32, down: Bool) {
        switch actions[id] {
        case .pushToTalk?: keys.pushToTalk(down)
        case .binding(let code)?: keys.globalBinding(code: code, down: down)
        case nil: break
        }
    }
}

extension AppContext {
    /// The keyboard's control of the transmit path, bound to the model: the
    /// gate's push-to-talk, the held voice target (lane 3.3's
    /// startWhisper/stopWhisper), mute and deafen.
    static func makeTransmitKeys(_ model: AppModel) -> TransmitKeys {
        final class Held { var target: UInt32 = 0 }
        let held = Held()
        let keys = TransmitKeys(
            actions: TransmitKeys.Actions(
                setPushToTalk: { down in model.setPushToTalk(down) },
                transmitTo: { target in
                    // One held target at a time: release the previous one first.
                    // The loopback test (31) is the arbiter's own input, so a
                    // push-to-talk change can't override it.
                    let old = held.target
                    held.target = target
                    if old == TransmitKeys.loopbackTarget { model.setLoopback(false) }
                    else if old != 0 { model.stopWhisper(target: old) }
                    switch target {
                    case 0: break
                    case TransmitKeys.loopbackTarget: model.setLoopback(true)
                    default: model.startWhisper(target: target)
                    }
                },
                toggleMute: { model.toggleSelfMute() },
                toggleDeaf: { model.toggleSelfDeaf() },
                enabled: { model.state.synced && model.dialog == nil },
                globalEnabled: { model.state.synced }),
            config: .from(model.settings.settings))
        track { [weak keys] in keys?.configure(.from(model.settings.settings)) }
        // A disconnect (or a reconnect) lets go of everything: no stuck PTT
        // into the next session.
        track { [weak keys] in
            if !model.state.synced { keys?.releaseAll() }
        }
        return keys
    }
}
