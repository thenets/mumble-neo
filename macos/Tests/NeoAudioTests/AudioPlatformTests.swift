// The platform seam's pure logic (AudioPlatform.swift, AudioSession.swift):
// what each audio-session notification leads to, which input is preferred
// for a stored UID, what a route's signature is. Nothing here opens a device
// or activates the session; the iOS-only parts (parsing AVAudioSession's
// notifications, the category options) run on the simulator.
import Foundation
@testable import NeoAudio
import Testing
#if os(iOS)
import AVFAudio
#endif

@Suite("Audio platform")
struct AudioPlatformTests {
    // MARK: - what each notification does

    @Test func interruptionsSuspendAndResumeOnlyWhenAsked() {
        #expect(AudioSystemEvent.interruptionBegan.action == .suspend)
        #expect(AudioSystemEvent.interruptionEnded(shouldResume: true).action == .resume)
        // No hint (e.g. the user started music meanwhile): stay interrupted.
        #expect(AudioSystemEvent.interruptionEnded(shouldResume: false).action == .none)
    }

    @Test func mediaServicesLossSuspendsAndTheResetRebuilds() {
        #expect(AudioSystemEvent.mediaServicesLost.action == .suspend)
        #expect(AudioSystemEvent.mediaServicesReset.action == .resume)
    }

    @Test func routeChangesGoThroughTheSignatureCheck() {
        // newDeviceAvailable, oldDeviceUnavailable, override, wakeFromSleep,
        // noSuitableRouteForCategory, routeConfigurationChange, unknown.
        for reason: UInt in [0, 1, 2, 4, 6, 7, 8] {
            #expect(AudioSystemEvent.routeChange(reason: reason).action == .checkDevices, "reason \(reason)")
        }
        // categoryChange: the app's own setCategory, at every engine build.
        #expect(AudioSystemEvent.routeChange(reason: 3).action == .none)
        #expect(AudioSystemEvent.devicesChanged.action == .checkDevices)
    }

    // MARK: - input choice

    @Test func aStoredInputIsPreferredWhenConnected() {
        #expect(InputChoice(uid: nil, available: ["mic"]) == .systemDefault)
        #expect(InputChoice(uid: "", available: ["mic"]) == .systemDefault)
        #expect(InputChoice(uid: "headset", available: ["mic", "headset"]) == .port("headset"))
        #expect(InputChoice(uid: "earbuds", available: ["mic"]) == .missing("earbuds"))
    }

    @Test func theMissingDeviceNoteMatchesMacOS() {
        #expect(EngineReport.notConnected("input", "earbuds") == "input earbuds not connected; using the default")
    }

    // MARK: - route signature

    @Test func aRouteSignatureFollowsThePortsAndTheChosenInput() {
        var c = EngineConfig(inputUID: "headset")
        let base = DeviceSignature.route(config: c, routeInputs: ["headset"], routeOutputs: ["headset-out"],
                                         available: ["mic", "headset"])
        #expect(base == DeviceSignature(defaultInput: "headset", defaultOutput: "headset-out", input: "headset"))
        // The same route read again: no rebuild.
        #expect(base == .route(config: c, routeInputs: ["headset"], routeOutputs: ["headset-out"],
                               available: ["mic", "headset"]))
        // The headset goes: the route falls back to the built-in ports.
        let gone = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["speaker"], available: ["mic"])
        #expect(gone != base)
        #expect(gone.input == nil)
        // Speaker to receiver is a change too.
        c.inputUID = nil
        let speaker = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["speaker"], available: ["mic"])
        let receiver = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["receiver"], available: ["mic"])
        #expect(speaker != receiver)
    }

    @Test func listenOnlyIgnoresTheInputs() {
        let c = EngineConfig(inputUID: "headset", captureEnabled: false)
        let a = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["speaker"], available: ["mic", "headset"])
        let b = DeviceSignature.route(config: c, routeInputs: ["headset"], routeOutputs: ["speaker"], available: ["mic"])
        #expect(a == b)
        #expect(a == DeviceSignature(defaultOutput: "speaker"))
    }

    @Test func multiplePortsAreAllPartOfTheSignature() {
        let c = EngineConfig()
        let one = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["hdmi"], available: ["mic"])
        let two = DeviceSignature.route(config: c, routeInputs: ["mic"], routeOutputs: ["hdmi", "speaker"], available: ["mic"])
        #expect(one != two)
        #expect(DeviceSignature.route(config: c, routeInputs: [], routeOutputs: [], available: []) == DeviceSignature())
    }

    @Test func permissionErrorReadsAsDenied() {
        // AudioBridge.problem maps "permission"/"denied" in an error to the
        // denied mic state, as for macOS's capture-permission errors.
        let text = "\(MicrophonePermissionError())".lowercased()
        #expect(text.contains("permission") && text.contains("denied"))
    }

    #if os(iOS)
    // MARK: - iOS: AVAudioSession

    private func note(_ name: Notification.Name, _ info: [String: UInt]) -> Notification {
        Notification(name: name, object: nil, userInfo: info.mapValues { NSNumber(value: $0) })
    }

    @Test func parsesTheSessionsNotifications() {
        let began = note(AVAudioSession.interruptionNotification,
                         [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
        #expect(AudioSystemEvent(began) == .interruptionBegan)
        let resume = note(AVAudioSession.interruptionNotification,
                          [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
                           AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue])
        #expect(AudioSystemEvent(resume) == .interruptionEnded(shouldResume: true))
        let ended = note(AVAudioSession.interruptionNotification,
                         [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue])
        #expect(AudioSystemEvent(ended) == .interruptionEnded(shouldResume: false))
        #expect(AudioSystemEvent(note(AVAudioSession.interruptionNotification, [:])) == nil)
        let route = note(AVAudioSession.routeChangeNotification,
                         [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        #expect(AudioSystemEvent(route) == .routeChange(reason: 2))
        #expect(AudioSystemEvent(route)?.action == .checkDevices)
        let category = note(AVAudioSession.routeChangeNotification,
                            [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.categoryChange.rawValue])
        #expect(AudioSystemEvent(category)?.action == AudioSystemAction.none)
        #expect(AudioSystemEvent(note(AVAudioSession.mediaServicesWereLostNotification, [:])) == .mediaServicesLost)
        #expect(AudioSystemEvent(note(AVAudioSession.mediaServicesWereResetNotification, [:])) == .mediaServicesReset)
        #expect(AudioSystemEvent(note(Notification.Name("other"), [:])) == nil)
    }

    @Test func categoryOptionsAllowBluetoothAndFollowTheSpeakerChoice() {
        let speaker = AudioPlatform.categoryOptions(for: EngineConfig())
        #expect(speaker.contains(.allowBluetoothHFP))
        #expect(speaker.contains(.allowBluetoothA2DP))
        #expect(speaker.contains(.defaultToSpeaker))
        var c = EngineConfig()
        c.preferSpeaker = false
        let receiver = AudioPlatform.categoryOptions(for: c)
        #expect(!receiver.contains(.defaultToSpeaker))
        #expect(receiver.contains(.allowBluetoothHFP))
    }

    @Test func theSpeakerOverrideTouchesOnlyTheBuiltInRoute() {
        #expect(AudioPlatform.speakerOverride(preferSpeaker: true, routeOutputs: [.builtInReceiver]) == .speaker)
        #expect(AudioPlatform.speakerOverride(preferSpeaker: false, routeOutputs: [.builtInSpeaker]) == AVAudioSession.PortOverride.none)
        #expect(AudioPlatform.speakerOverride(preferSpeaker: true, routeOutputs: [.builtInSpeaker]) == nil)
        #expect(AudioPlatform.speakerOverride(preferSpeaker: false, routeOutputs: [.builtInReceiver]) == nil)
        #expect(AudioPlatform.speakerOverride(preferSpeaker: true, routeOutputs: [.bluetoothHFP]) == nil)
        #expect(AudioPlatform.speakerOverride(preferSpeaker: true, routeOutputs: [.headphones]) == nil)
    }

    @Test func aPortBecomesADevice() {
        // Reading the port list opens nothing; the simulator may have none.
        let (inputs, outputs) = AudioPlatform.devices()
        for d in inputs {
            #expect(!d.uid.isEmpty && d.hasInput && d.id == d.uid)
        }
        for d in outputs { #expect(d.hasOutput) }
    }
    #endif
}
