// The seam between the audio pipeline and the platform's audio system. The
// pipeline (engine graph, voice processing, mixer, playout, Opus, workers,
// EngineHost's debounced rebuilds) is the same on macOS and iOS; what differs
// is where devices come from and what tells the engine to rebuild:
//
//   - macOS (Devices.swift): the CoreAudio HAL. Devices are listed and
//     chosen per I/O unit (kAudioOutputUnitProperty_CurrentDevice); HAL
//     property listeners report device-list and default-device changes.
//   - iOS (AudioSession.swift): AVAudioSession. The app configures and
//     activates the session; the input is chosen with setPreferredInput, the
//     output follows the route (speaker or receiver is the app's choice, the
//     rest is the system's); route changes, interruptions (a phone call,
//     Siri) and media-services resets arrive as notifications.
//
// Both implement `enum AudioPlatform` (internal): devices(), signature(for:),
// observe(queue:_:), activate(for:report:), selectDevices(...),
// readDevices(...), deactivate(). This file holds the portable types they
// share, and the pure decision logic for the session notifications, so the
// tests run on both platforms.

import Foundation

/// One audio device (macOS: a HAL device; iOS: a session port).
public struct AudioDevice: Sendable, Hashable, Identifiable {
    #if os(macOS)
    public var id: UInt32
    /// kAudioDevicePropertyTransportType (built-in, USB, Bluetooth, aggregate...).
    public var transport: UInt32
    #else
    public var id: String { uid }
    /// The port's AVAudioSession.Port raw value (built-in mic, speaker,
    /// receiver, Bluetooth HFP...).
    public var portType: String
    #endif
    /// Stable across reboots and reconnects: what settings store.
    public var uid: String
    public var name: String
    public var inputChannels: Int
    public var outputChannels: Int
    public var sampleRate: Double
    public var isBluetooth: Bool

    public var hasInput: Bool { inputChannels > 0 }
    public var hasOutput: Bool { outputChannels > 0 }
}

/// What an engine runs on, as far as device changes go: the system defaults
/// (iOS: the current route's ports) and the chosen devices (nil: not chosen,
/// or not connected). A device-list change that leaves this alone (voice
/// processing's private aggregate coming and going, an unrelated device, a
/// session category change) needs no rebuild.
///
/// The values are opaque tokens: on macOS an AudioDeviceID in decimal (a
/// device that reconnects gets a new ID, and the engine's units must be
/// rebuilt for it), on iOS port UIDs.
public struct DeviceSignature: Sendable, Hashable {
    public var defaultInput: String?
    public var defaultOutput: String?
    public var input: String?
    public var output: String?

    public init(defaultInput: String? = nil, defaultOutput: String? = nil, input: String? = nil, output: String? = nil) {
        self.defaultInput = defaultInput
        self.defaultOutput = defaultOutput
        self.input = input
        self.output = output
    }

    /// Read from the platform now (the HAL, or the audio session's route).
    public static func current(for config: EngineConfig) -> DeviceSignature {
        AudioPlatform.signature(for: config)
    }
}

extension DeviceSignature {
    /// iOS: the signature of an audio-session route. `routeInputs` and
    /// `routeOutputs` are the current route's port UIDs (the "defaults": the
    /// system picks them), `available` the UIDs of availableInputs.
    static func route(config: EngineConfig, routeInputs: [String], routeOutputs: [String],
                      available: [String]) -> DeviceSignature {
        func joined(_ uids: [String]) -> String? { uids.isEmpty ? nil : uids.joined(separator: "+") }
        let input: String? =
            if config.captureEnabled, case .port(let uid) = InputChoice(uid: config.inputUID, available: available) {
                uid
            } else {
                nil
            }
        return DeviceSignature(defaultInput: config.captureEnabled ? joined(routeInputs) : nil,
                               defaultOutput: joined(routeOutputs), input: input, output: nil)
    }
}

/// iOS: which input to prefer for a stored input UID.
enum InputChoice: Equatable {
    /// No choice stored: the system's (setPreferredInput(nil)).
    case systemDefault
    /// The stored device is available.
    case port(String)
    /// The stored device is not connected: the system's, with a note (as on
    /// macOS); the setting is kept for when it comes back.
    case missing(String)

    init(uid: String?, available: [String]) {
        guard let uid, !uid.isEmpty else {
            self = .systemDefault
            return
        }
        self = available.contains(uid) ? .port(uid) : .missing(uid)
    }
}

/// Whether the app may record (AVAudioApplication.recordPermission).
public enum MicrophonePermission: String, Sendable, Equatable {
    /// Not asked yet: the first request shows the system prompt.
    case undetermined
    case denied
    case granted
}

/// The microphone may not be used. Its description contains "permission
/// denied", which is what the mic status reporting maps to `denied`, as it
/// does for macOS's own capture-permission errors.
public struct MicrophonePermissionError: Error, CustomStringConvertible {
    public init() {}
    public var description: String { "microphone permission denied" }
}

// MARK: - session notifications (pure logic)

/// A notification from the platform's audio system, already parsed. On
/// macOS only `devicesChanged` occurs (the HAL listeners); the rest are
/// AVAudioSession's (iOS).
public enum AudioSystemEvent: Sendable, Equatable {
    /// The HAL's device list or a default device changed (macOS).
    case devicesChanged
    /// AVAudioSession.routeChangeNotification, with its
    /// AVAudioSession.RouteChangeReason raw value.
    case routeChange(reason: UInt)
    /// An interruption began (a phone call, Siri, an alarm): the system has
    /// already stopped the engine's I/O and deactivated the session.
    case interruptionBegan
    /// The interruption ended; `shouldResume` is the system's hint
    /// (AVAudioSession.InterruptionOptions.shouldResume) that resuming is
    /// expected (false: e.g. the user started music in another app).
    case interruptionEnded(shouldResume: Bool)
    /// mediaServicesWereLostNotification: the audio server crashed.
    case mediaServicesLost
    /// mediaServicesWereResetNotification: the audio server is back, and
    /// every audio object made before (the engine, its nodes) is invalid.
    case mediaServicesReset
}

/// What the controller does about an AudioSystemEvent.
public enum AudioSystemAction: Sendable, Equatable {
    case none
    /// Compare the engine's devices with what it was built on, and rebuild
    /// (debounced) if they moved (EngineHost.devicesChanged).
    case checkDevices
    /// Tear the engine down and wait (EngineHost.suspend); the controller is
    /// still "running", and shows `interrupted`.
    case suspend
    /// Build a fresh engine now, whether it was suspended or running
    /// (EngineHost.resume).
    case resume
}

extension AudioSystemEvent {
    /// AVAudioSession.RouteChangeReason.categoryChange: the app's own
    /// setCategory (each engine build calls it), never another app's.
    static let categoryChangeReason: UInt = 3

    /// The decision table. Route changes go through the same signature
    /// check as macOS's HAL listener, so the route change the engine's own
    /// start causes (voice processing, the session's activation) never
    /// rebuilds it again.
    public var action: AudioSystemAction {
        switch self {
        case .devicesChanged: .checkDevices
        case .routeChange(let reason): reason == Self.categoryChangeReason ? .none : .checkDevices
        case .interruptionBegan: .suspend
        // Without the hint, stay interrupted: the user resumes (the UI's
        // AudioController.resume()), as Apple's guidelines ask.
        case .interruptionEnded(let shouldResume): shouldResume ? .resume : .none
        case .mediaServicesLost: .suspend
        case .mediaServicesReset: .resume
        }
    }
}
