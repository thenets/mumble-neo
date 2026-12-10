// One AVAudioEngine: the input node feeds an AVAudioSinkNode (capture ring),
// one AVAudioSourceNode runs the mixer. Both blocks call straight into the
// real-time structs of Mixer.swift and nothing else (RealTime.swift rules).
// No node is attached or detached while the engine runs; any change of
// device or configuration rebuilds the whole engine (EngineHost does, on its
// own queue: never build, start or stop one on the main thread).
//
// Echo cancellation or noise suppression on: voice processing (VPIO)
// through inputNode.setVoiceProcessingEnabled(true); AGC follows the
// setting, and the ducking VPIO applies to other apps' audio is set to its
// minimum. VPIO cancels echo and suppresses noise together, with no public
// switch for either alone, so either setting turns both on.
// Both off: plain HAL input and output units.
// Devices: through AudioPlatform (AudioPlatform.swift). macOS:
// kAudioOutputUnitProperty_CurrentDevice on the I/O units. iOS: the audio
// session is configured and activated before the graph is built, and the
// input is the session's preferred input; the output follows the route.
//
// Quirks found in the VM spike (macOS 26, Apple Virtual Sound Device):
//   - With voice processing on, the implicit mainMixer -> output connection
//     makes kAUInitialize fail (-10875); start() connects it explicitly.
//   - The VPIO input node reports 4 channels; the voice is channel 0.
//   - VPIO refuses an aggregate device as CurrentDevice (-10851), through
//     AVAudioEngine and the raw VoiceProcessingIO AUHAL alike; the engine
//     notes it and runs on the default device.
//   - Without voice processing, AVAudioEngine drives input and output
//     through one device (a CADefaultDeviceAggregate, or the device chosen
//     for the output): choosing the output device moves the input with it.
//     Distinct input and output devices on the plain path would need a
//     private aggregate of the two (not done yet).
//   - Destroying an AVAudioEngine that had voice processing on, soon after
//     anything that makes VPIO post a property change (a start, a property
//     set, a stop, a device change), can crash on the VPIO unit's queue:
//     the notification reaches the AVAudioIOUnit being freed
//     (EXC_BAD_ACCESS in AVAudioIOUnit::IOUnitPropertyListener; seen on a
//     user's Mac when changing the input device, and in the VM with a bare
//     AVAudioEngine). Turning voice processing off at stop crashes the same
//     way: it destroys the VPIO AVAudioIOUnit on the spot. So deinit stops
//     the engine at once and hands the AVAudioEngine to EngineGraveyard,
//     which releases it after releaseGrace (1.5 s), on every path: a failed
//     start, a rebuild, the host stopping.
//
// Manual (offline) rendering: no device at all, the source node pulled by
// renderOffline; the input side gets samples from a block. For host tests
// and the loopback self-test.

import AVFAudio
import AudioToolbox
import Foundation

public struct EngineConfig: Sendable, Equatable {
    /// Device UIDs; nil for the system default.
    public var inputUID: String?
    public var outputUID: String?
    public var echoCancellation = true
    /// Noise suppression (voice processing too: either one turns it on).
    public var noiseSuppression = true
    /// Voice-processing AGC (only with voice processing).
    public var agc = false
    /// False: output only, the input node is never touched (no microphone).
    public var captureEnabled = true
    /// iOS: play through the loudspeaker rather than the receiver (the
    /// earpiece) when no headset or Bluetooth device is on the route. Unused
    /// on macOS.
    public var preferSpeaker = true

    public init(inputUID: String? = nil, outputUID: String? = nil, echoCancellation: Bool = true,
                agc: Bool = false, captureEnabled: Bool = true, noiseSuppression: Bool = true) {
        self.inputUID = inputUID
        self.outputUID = outputUID
        self.echoCancellation = echoCancellation
        self.noiseSuppression = noiseSuppression
        self.agc = agc
        self.captureEnabled = captureEnabled
    }
}

extension EngineConfig {
    /// Whether the input runs through voice processing (VPIO): echo
    /// cancellation or noise suppression asks for it, and a microphone is open.
    public var voiceProcessing: Bool { captureEnabled && (echoCancellation || noiseSuppression) }
}

public enum AudioEngineError: Error, CustomStringConvertible {
    case voiceProcessing(Error)
    case device(String, OSStatus)
    case start(Error)
    case format(String)
    /// AVAudioEngine raised an Objective-C exception (caught).
    case exception(ObjCException)
    /// iOS: the audio session refused a step (`what`: "category",
    /// "activation", ...); e.g. activation fails during a phone call.
    case session(String, Error)

    public var description: String {
        switch self {
        case .session(let what, let e): "the audio session refused the \(what): \(e)"
        case .voiceProcessing(let e): "voice processing could not be enabled: \(e)"
        case .device(let what, let st): "could not select the \(what) device (OSStatus \(st))"
        case .start(let e): "the audio engine did not start: \(e)"
        case .format(let s): "unusable audio format: \(s)"
        case .exception(let e): "the audio engine refused the configuration: \(e)"
        }
    }
}

/// What a start actually got, for diagnostics and the VM spike report.
public struct EngineReport: Sendable, CustomStringConvertible {
    public var voiceProcessing = false
    public var agc = false
    public var duckingMinimum = false
    /// macOS: the AudioDeviceIDs the I/O units ended up on (0 on iOS).
    public var inputDevice: UInt32 = 0
    public var outputDevice: UInt32 = 0
    /// iOS: the route's input and output port names (empty on macOS).
    public var inputName = ""
    public var outputName = ""
    public var inputRate: Double = 0
    public var inputChannels: Int = 0
    public var outputRate: Double = 0
    public var notes: [String] = []

    public var description: String {
        let input = inputName.isEmpty ? "\(inputDevice)" : inputName
        let output = outputName.isEmpty ? "\(outputDevice)" : outputName
        return "vp=\(voiceProcessing) agc=\(agc) duckMin=\(duckingMinimum) in=\(input)@\(inputRate)x\(inputChannels) "
            + "out=\(output)@\(outputRate)" + (notes.isEmpty ? "" : " notes=\(notes.joined(separator: "; "))")
    }

    /// The note for a chosen device that is not connected (the engine runs
    /// on the default instead), the same on both platforms.
    static func notConnected(_ what: String, _ uid: String) -> String { "\(what) \(uid) not connected; using the default" }
}

/// Keeps stopped AVAudioEngines alive for a grace period, then releases them
/// on its own queue (never the main thread, never EngineHost's, which goes on
/// building the next engine). Nothing waits for it: at quit the process just
/// ends with whatever it still holds.
enum EngineGraveyard {
    private final class Held: @unchecked Sendable {
        let object: AnyObject
        init(_ object: AnyObject) { self.object = object }
    }

    private static let queue = DispatchQueue(label: "neo.audio.engine.release", qos: .utility,
                                             autoreleaseFrequency: .workItem)

    static func hold(_ object: AnyObject, for grace: TimeInterval) {
        let held = Held(object)
        queue.asyncAfter(deadline: .now() + grace) { withExtendedLifetime(held) {} }
    }
}

/// Use from one thread (EngineHost's queue); only the node blocks and the
/// configuration-change callback run elsewhere.
public final class AudioEngine: @unchecked Sendable {
    public let config: EngineConfig
    public let engine = AVAudioEngine()
    private let capture: CaptureStorage
    private let mixer: MixerStorage
    private var sink: AVAudioSinkNode?
    private var source: AVAudioSourceNode?
    private var observer: NSObjectProtocol?
    /// How long the AVAudioEngine outlives this object (see deinit).
    private let releaseGrace: TimeInterval
    public private(set) var report = EngineReport()
    public private(set) var running = false
    /// Called when the engine's configuration changed (device lost, format
    /// changed), on AVAudioEngine's own notification thread: the owner asks
    /// for a rebuild and returns at once (that thread is blocked until this
    /// returns, so it must never wait for another queue). Set before start().
    public var onConfigurationChange: (@Sendable () -> Void)?

    public var inputRate: Double { report.inputRate }
    public var outputRate: Double { report.outputRate }

    /// - Parameter releaseGrace: how long the AVAudioEngine is kept alive
    ///   after this object goes away (see deinit).
    public init(config: EngineConfig, capture: CaptureStorage, mixer: MixerStorage,
                releaseGrace: TimeInterval = AudioEngine.defaultReleaseGrace) {
        self.config = config
        self.capture = capture
        self.mixer = mixer
        self.releaseGrace = releaseGrace
    }

    public static let defaultReleaseGrace: TimeInterval = 1.5

    /// Stopped now; destroyed later. Voice processing may still be
    /// delivering a property change to the AVAudioIOUnit (it posts one after
    /// a start, a property set, a stop, a device change), and destroying the
    /// AVAudioEngine then frees that unit under it (the header). So the
    /// AVAudioEngine goes to EngineGraveyard, which releases it after
    /// releaseGrace. This covers every way an engine goes: a failed start,
    /// a rebuild, the host stopping.
    deinit {
        stop()
        EngineGraveyard.hold(engine, for: releaseGrace)
    }

    // MARK: - realtime

    /// Build the graph and start it. AVAudioEngine raises an Objective-C
    /// exception for some failures (a format the hardware no longer has, mid
    /// device switch): that comes back as AudioEngineError.exception, with
    /// everything torn down again.
    public func start() throws {
        if running { return }
        do {
            try catchingObjC { try startGraph() }
        } catch {
            stop()
            if let e = error as? ObjCException { throw AudioEngineError.exception(e) }
            throw error
        }
    }

    private func startGraph() throws {
        var r = EngineReport()
        // iOS: the session (category, preferred input, active) before the
        // input node is first touched; nothing on macOS.
        try AudioPlatform.activate(for: config, report: &r)
        let input = config.captureEnabled ? engine.inputNode : nil

        // Devices first (the HAL units), then voice processing, then the
        // devices again: VPIO may rebuild its unit on enable.
        try AudioPlatform.selectDevices(engine, input: input, config: config, report: &r)
        if let input, config.voiceProcessing {
            do {
                try input.setVoiceProcessingEnabled(true)
                r.voiceProcessing = input.isVoiceProcessingEnabled
            } catch {
                throw AudioEngineError.voiceProcessing(error)
            }
            input.isVoiceProcessingBypassed = false
            input.isVoiceProcessingAGCEnabled = config.agc
            r.agc = input.isVoiceProcessingAGCEnabled
            input.voiceProcessingOtherAudioDuckingConfiguration =
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
            r.duckingMinimum = input.voiceProcessingOtherAudioDuckingConfiguration.duckingLevel == .min
            do {
                try AudioPlatform.selectDevices(engine, input: input, config: config, report: &r)
            } catch {
                r.notes.append("device after VP: \(error)")
            }
        }
        AudioPlatform.readDevices(engine, input: input, report: &r)

        if let input {
            let fmt = input.outputFormat(forBus: 0)
            guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
                throw AudioEngineError.format("input \(fmt)")
            }
            r.inputRate = fmt.sampleRate
            r.inputChannels = Int(fmt.channelCount)
            let s = capture.sink
            // VPIO quirk: with voice processing on, the input node reports
            // several channels (4 in the test VM); the processed voice is
            // channel 0, so take only that rather than a downmix.
            let firstOnly = r.voiceProcessing
            let node = AVAudioSinkNode { _, frames, abl in
                s.write(abl, frames: Int(frames), firstChannelOnly: firstOnly)
                return noErr
            }
            engine.attach(node)
            engine.connect(input, to: node, format: fmt)
            sink = node
        }

        let outFmt = engine.outputNode.outputFormat(forBus: 0)
        r.outputRate = outFmt.sampleRate > 0 ? outFmt.sampleRate : 48_000
        // VPIO quirk: once voice processing is on, the mixer -> output
        // connection AVAudioEngine makes implicitly gets a format the VPIO
        // unit refuses (kAUInitialize fails with -10875). Connecting it
        // explicitly at the output node's own input format, read before
        // anything is connected to it, works.
        let toOutput = engine.outputNode.inputFormat(forBus: 0)
        attachSource(rate: r.outputRate)
        let mixFmt = toOutput.sampleRate > 0 && toOutput.channelCount > 0
            ? AVAudioFormat(standardFormatWithSampleRate: toOutput.sampleRate, channels: toOutput.channelCount)!
            : AVAudioFormat(standardFormatWithSampleRate: r.outputRate, channels: 1)!
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: mixFmt)
        mixer.setOutputRate(r.outputRate)

        engine.prepare()
        do {
            try engine.start()
        } catch {
            throw AudioEngineError.start(error)
        }
        report = r
        running = true
        // queue: nil, so the block runs on the posting thread (AVAudioEngine's
        // own); with a queue, NotificationCenter makes that thread wait until
        // the queue has run the block. Registered once started: a
        // change while starting shows as an engine that stopped itself.
        let onChange = onConfigurationChange
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine,
                                                          queue: nil) { _ in onChange?() }
        if !engine.isRunning { onChange?() }
    }

    public func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        _ = try? catchingObjC {
            if engine.isRunning { engine.stop() }
            if let sink { engine.detach(sink) }
            if let source { engine.detach(source) }
        }
        sink = nil
        source = nil
        running = false
    }

    private func attachSource(rate: Double) {
        let m = mixer.core
        let fmt = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
        let node = AVAudioSourceNode(format: fmt) { _, _, frames, abl in
            m.render(into: abl, frames: Int(frames))
            return noErr
        }
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: fmt)
        source = node
    }

    // MARK: - manual rendering (no devices)

    /// Build the graph in offline manual-rendering mode at `rate`: only the
    /// source node (mixer), pulled by renderOffline. (Offline rendering does
    /// not pull an AVAudioSinkNode, so the capture side is not part of it;
    /// tests write the capture ring directly.)
    public func startManual(rate: Double = 48_000, maxFrames: AVAudioFrameCount = 1024) throws {
        let fmt = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
        try engine.enableManualRenderingMode(.offline, format: fmt, maximumFrameCount: maxFrames)
        var r = EngineReport()
        r.outputRate = rate
        attachSource(rate: rate)
        mixer.setOutputRate(rate)
        engine.prepare()
        do { try engine.start() } catch { throw AudioEngineError.start(error) }
        report = r
        running = true
    }

    /// Pull `frames` of mixed output (manual mode).
    public func renderOffline(_ frames: AVAudioFrameCount) throws -> [Float] {
        let buf = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: frames)!
        let status = try engine.renderOffline(frames, to: buf)
        guard status == .success else { throw AudioEngineError.format("renderOffline status \(status.rawValue)") }
        return Array(UnsafeBufferPointer(start: buf.floatChannelData![0], count: Int(buf.frameLength)))
    }
}
