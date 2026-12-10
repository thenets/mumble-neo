// The iOS side of the platform seam (AudioPlatform.swift): AVAudioSession.
//
// Session: category playAndRecord, mode default, options
//   - allowBluetoothHFP (a headset's microphone and earpiece) and
//     allowBluetoothA2DP (stereo output when the input is not the headset;
//     HFP wins when both are possible),
//   - defaultToSpeaker when the user prefers the loudspeaker
//     (EngineConfig.preferSpeaker), else the receiver, the earpiece.
// Preferred sample rate 48 kHz (Opus's) and a 10 ms I/O buffer (one Opus
// frame). Activated before each engine build (on EngineHost's queue),
// deactivated with notifyOthersOnDeactivation when the controller stops, so
// other apps' audio comes back.
//
// Why mode default and not voiceChat: voiceChat turns on the system's voice
// processing for the whole session, whatever the settings say, so "echo
// cancellation off" (the raw microphone, as on macOS) would be impossible.
// With mode default the engine enables voice processing itself
// (inputNode.setVoiceProcessingEnabled, AudioEngine.swift) exactly when the
// settings ask for it, the same code path as on macOS. voiceChat would also
// ignore defaultToSpeaker's choice in some routes.
//
// Devices: inputs are the session's availableInputs (port UID and name),
// chosen with setPreferredInput by the stored UID; a missing one falls back
// to the system's choice with the same note as on macOS. Outputs cannot be
// chosen on iOS: the list holds the current route's outputs, and the only
// choice is speaker or receiver (AudioController.setSpeaker).
//
// Notifications: route changes, interruptions and media-services
// loss/reset are parsed into AudioSystemEvent on the posting thread and
// handed to the host's queue (AudioSystemEvent.action decides).

#if os(iOS)
import AVFAudio
import Foundation

enum AudioPlatform {
    private static var session: AVAudioSession { AVAudioSession.sharedInstance() }

    static let bluetoothPorts: Set<AVAudioSession.Port> = [.bluetoothHFP, .bluetoothA2DP, .bluetoothLE]

    static func devices() -> (inputs: [AudioDevice], outputs: [AudioDevice]) {
        let s = session
        let rate = s.sampleRate
        let inputs = (s.availableInputs ?? []).map { device($0, input: true, rate: rate) }
        let outputs = s.currentRoute.outputs.map { device($0, input: false, rate: rate) }
        return (inputs, outputs)
    }

    static func device(_ p: AVAudioSessionPortDescription, input: Bool, rate: Double) -> AudioDevice {
        let ch = max(1, p.channels?.count ?? 1)
        return AudioDevice(portType: p.portType.rawValue, uid: p.uid, name: p.portName,
                           inputChannels: input ? ch : 0, outputChannels: input ? 0 : ch, sampleRate: rate,
                           isBluetooth: bluetoothPorts.contains(p.portType))
    }

    static func signature(for config: EngineConfig) -> DeviceSignature {
        let s = session
        let route = s.currentRoute
        return .route(config: config, routeInputs: route.inputs.map(\.uid), routeOutputs: route.outputs.map(\.uid),
                      available: (s.availableInputs ?? []).map(\.uid))
    }

    /// The category options for a configuration (see the top of the file).
    static func categoryOptions(for config: EngineConfig) -> AVAudioSession.CategoryOptions {
        var o: AVAudioSession.CategoryOptions = [.allowBluetoothHFP, .allowBluetoothA2DP]
        if config.preferSpeaker { o.insert(.defaultToSpeaker) }
        return o
    }

    /// Configure and activate the session, then prefer the chosen input. On
    /// the host's queue, before the engine touches its input node.
    static func activate(for config: EngineConfig, report: inout EngineReport) throws {
        let s = session
        do {
            try s.setCategory(.playAndRecord, mode: .default, options: categoryOptions(for: config))
        } catch {
            throw AudioEngineError.session("category", error)
        }
        // Preferences: the hardware may give something else (a Bluetooth
        // HFP route runs at 16 kHz); the engine reads the real formats.
        do { try s.setPreferredSampleRate(48_000) } catch { report.notes.append("sample rate: \(error)") }
        do { try s.setPreferredIOBufferDuration(0.01) } catch { report.notes.append("buffer: \(error)") }
        do {
            try s.setActive(true)
        } catch {
            throw AudioEngineError.session("activation", error)
        }
        // defaultToSpeaker decides for a fresh route; an override left from
        // before (or a route the category change did not move) is put right.
        if let o = speakerOverride(preferSpeaker: config.preferSpeaker,
                                   routeOutputs: s.currentRoute.outputs.map(\.portType)) {
            do { try s.overrideOutputAudioPort(o) } catch { report.notes.append("speaker override: \(error)") }
        }
        guard config.captureEnabled else { return }
        let ports = s.availableInputs ?? []
        switch InputChoice(uid: config.inputUID, available: ports.map(\.uid)) {
        case .systemDefault:
            try? s.setPreferredInput(nil)
        case .port(let uid):
            do {
                try s.setPreferredInput(ports.first { $0.uid == uid })
            } catch {
                throw AudioEngineError.device("input", OSStatus(truncatingIfNeeded: (error as NSError).code))
            }
        case .missing(let uid):
            report.notes.append(EngineReport.notConnected("input", uid))
            try? s.setPreferredInput(nil)
        }
    }

    /// Give the audio back to other apps (music resumes).
    static func deactivate() {
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// The input is chosen on the session (activate), the output by the
    /// route: nothing on the I/O units.
    static func selectDevices(_ engine: AVAudioEngine, input: AVAudioInputNode?, config: EngineConfig,
                              report: inout EngineReport) throws {}

    static func readDevices(_ engine: AVAudioEngine, input: AVAudioInputNode?, report: inout EngineReport) {
        let route = session.currentRoute
        if input != nil { report.inputName = route.inputs.map(\.portName).joined(separator: " + ") }
        report.outputName = route.outputs.map(\.portName).joined(separator: " + ")
    }

    /// Route changes, interruptions and media-services loss and reset, on
    /// `queue`. Keep the token; release it on `queue`.
    static func observe(queue: DispatchQueue, _ onEvent: @escaping @Sendable (AudioSystemEvent) -> Void) -> AnyObject & Sendable {
        SessionObserver(queue: queue, onEvent)
    }

    /// What overrideOutputAudioPort should get for the route's outputs, if
    /// anything: only between the two built-in outputs (a headset or
    /// Bluetooth route is never overridden to the speaker).
    static func speakerOverride(preferSpeaker: Bool, routeOutputs: [AVAudioSession.Port])
        -> AVAudioSession.PortOverride? {
        if preferSpeaker && routeOutputs == [.builtInReceiver] { return .speaker }
        if !preferSpeaker && routeOutputs == [.builtInSpeaker] { return AVAudioSession.PortOverride.none }
        return nil
    }
}

/// Observes the shared session's notifications. The block runs on the
/// posting thread (queue: nil), parses the notification there and hands
/// only the parsed event to the queue: the poster never waits for it.
final class SessionObserver: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []

    init(queue: DispatchQueue, _ onEvent: @escaping @Sendable (AudioSystemEvent) -> Void) {
        let names: [Notification.Name] = [
            AVAudioSession.routeChangeNotification, AVAudioSession.interruptionNotification,
            AVAudioSession.mediaServicesWereLostNotification, AVAudioSession.mediaServicesWereResetNotification,
        ]
        let session = AVAudioSession.sharedInstance()
        tokens = names.map { name in
            NotificationCenter.default.addObserver(forName: name, object: session, queue: nil) { note in
                guard let event = AudioSystemEvent(note) else { return }
                queue.async { onEvent(event) }
            }
        }
    }

    deinit {
        for t in tokens { NotificationCenter.default.removeObserver(t) }
    }
}

extension AudioSystemEvent {
    /// Parse one of the session's notifications (nil: not one of them, or
    /// malformed).
    init?(_ note: Notification) {
        let info = note.userInfo ?? [:]
        func uint(_ key: String) -> UInt? { (info[key] as? NSNumber)?.uintValue }
        switch note.name {
        case AVAudioSession.routeChangeNotification:
            self = .routeChange(reason: uint(AVAudioSessionRouteChangeReasonKey) ?? 0)
        case AVAudioSession.interruptionNotification:
            guard let raw = uint(AVAudioSessionInterruptionTypeKey),
                  let type = AVAudioSession.InterruptionType(rawValue: raw) else { return nil }
            switch type {
            case .began:
                self = .interruptionBegan
            case .ended:
                let options = AVAudioSession.InterruptionOptions(rawValue: uint(AVAudioSessionInterruptionOptionKey) ?? 0)
                self = .interruptionEnded(shouldResume: options.contains(.shouldResume))
            @unknown default:
                return nil
            }
        case AVAudioSession.mediaServicesWereLostNotification:
            self = .mediaServicesLost
        case AVAudioSession.mediaServicesWereResetNotification:
            self = .mediaServicesReset
        default:
            return nil
        }
    }
}
#endif
