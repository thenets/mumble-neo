// LiveEngine's audio side (NeoKit.LiveAudio) over NeoAudio's
// AudioController: settings in, talking edges, levels and the mic state out.
// The two modules share some type names (GateMode, VoiceContext,
// SpeakerStats, AudioDevice), hence the qualified names here.

import Foundation
import NeoAudio
import NeoKit
import NeoVideo
import NeoProto

@MainActor
public final class AudioBridge: LiveAudio {
    public let controller: AudioController
    public var onEvent: (@MainActor (EngineEvent) -> Void)?
    public private(set) var micStatus: MicStatus = .off
    private let captureEnabled: Bool
    private var levelTimer: Timer?
    private var lastLevel: LevelEvent?
    /// Fingerprint per session ("session:N" for one without an identity),
    /// since the controller keeps local volumes by fingerprint.
    private var fingerprints: [SessionID: String] = [:]
    private var local: [SessionID: LocalUserSettings] = [:]
    private var devices: DeviceSettings?

    public init(controller: AudioController, captureEnabled: Bool) {
        self.controller = controller
        self.captureEnabled = captureEnabled
        controller.onTalkingEdge = { [weak self] e in
            self?.onEvent?(.talking(session: e.session, on: e.on, context: Self.context(e.context)))
        }
    }

    nonisolated static func context(_ c: NeoAudio.VoiceContext) -> NeoKit.VoiceContext {
        switch c {
        case .normal: .normal
        case .shout: .shout
        case .whisper: .whisper
        case .listen: .listen
        case .loopback: .loopback
        }
    }

    // MARK: - lifecycle

    public func start() {
        guard !controller.running else { return }
        if captureEnabled { setMic(MicStatus(state: .opening)) }
        do {
            try controller.start()
            setMic(captureEnabled ? MicStatus(state: .open) : .off)
        } catch {
            setMic(MicStatus(state: .failed, problem: Self.problem(error), message: "\(error)"))
        }
        levelTimer?.invalidate()
        levelTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.publishLevel() }
        }
    }

    public func stop() {
        levelTimer?.invalidate()
        levelTimer = nil
        lastLevel = nil
        controller.stop()
        setMic(.off)
    }

    public func retryMic() {
        guard captureEnabled else { return }
        controller.stop()
        start()
    }

    private func setMic(_ m: MicStatus) {
        guard m != micStatus else { return }
        micStatus = m
        onEvent?(.mic(m))
    }

    nonisolated static func problem(_ error: Error) -> MicProblem {
        let text = "\(error)".lowercased()
        if text.contains("permission") || text.contains("denied") || text.contains("561017449") { return .denied }
        if text.contains("no device") || text.contains("nodevice") { return .noDevice }
        return .other
    }

    private func publishLevel() {
        // iOS: the microphone permission was refused (now or before): the
        // audio runs listen-only, and the mic shows why.
        if captureEnabled, controller.micDenied, micStatus.state != .failed {
            setMic(MicStatus(state: .failed, problem: .denied, message: "\(MicrophonePermissionError())"))
        }
        let l = controller.level
        let e = LevelEvent(db: Double(l.db), clip: l.clipping, open: l.open, thresholdDb: Double(l.thresholdDb), gainDb: Double(l.gainDb))
        if e == lastLevel { return }
        lastLevel = e
        onEvent?(.level(e))
    }

    // MARK: - roster

    public func setSelfSession(_ session: SessionID?) { controller.setSelfSession(session ?? 0) }

    public func bind(session: SessionID, fingerprint: String?) {
        let fp = fingerprint ?? "session:\(session)"
        fingerprints[session] = fp
        controller.bind(session: session, fingerprint: fp)
        if let l = local[session] { applyLocal(fp, l) }
    }

    public func removeSession(_ session: SessionID) {
        fingerprints[session] = nil
        controller.removeSession(session)
    }

    public func resetSessions() {
        for s in fingerprints.keys { controller.removeSession(s) }
        fingerprints = [:]
    }

    public func setPrioritySpeakers(_ sessions: Set<SessionID>) { controller.setPrioritySpeakers(sessions) }
    public func setBitrate(_ bps: Int32) { controller.setBitrate(bps) }

    // MARK: - transmit

    public func setMuted(_ on: Bool) { controller.setMuted(on) }
    public func setDeafened(_ on: Bool) { controller.setDeafened(on) }
    public func setTarget(_ target: UInt32) { controller.setTarget(UInt8(clamping: target)) }
    public func setPushToTalk(_ down: Bool) { down ? controller.pttDown() : controller.pttUp() }

    public func setGate(_ config: GateConfig) {
        let mode: NeoAudio.GateMode =
            switch config.mode {
            case .vad: .vad
            case .ptt: .ptt
            case .pttMute: .pttMute
            }
        controller.setMode(mode)
        controller.setThreshold(db: config.thresholdDb)
        controller.setRelease(ms: config.releaseMs)
    }

    public func setCapture(_ config: CaptureConfig) {
        controller.setAutoAudio(config.auto)
        if !config.auto { controller.setInputGain(db: config.gainDb) }
    }

    public func setDevices(_ d: DeviceSettings) {
        let old = devices
        devices = d
        if old?.inputDeviceId != d.inputDeviceId { controller.setInputDevice(uid: d.inputDeviceId.isEmpty ? nil : d.inputDeviceId) }
        if old?.outputDeviceId != d.outputDeviceId { controller.setOutputDevice(uid: d.outputDeviceId.isEmpty ? nil : d.outputDeviceId) }
        // Without a microphone (the test tone) there is nothing to cancel.
        if old?.echoCancellation != d.echoCancellation { controller.setEchoCancellation(captureEnabled && d.echoCancellation) }
        if old?.noiseSuppression != d.noiseSuppression { controller.setNoiseSuppression(captureEnabled && d.noiseSuppression) }
        if old?.autoGain != d.autoGain { controller.setAGC(d.autoGain) }
        controller.setOutputVolume(Float(d.outputVolume))
    }

    public func setPlayout(_ p: PlayoutSettings) { controller.setPlayoutBounds(minMs: p.minMs, maxMs: p.maxMs) }

    public func setLocal(_ session: SessionID, _ settings: LocalUserSettings) {
        local[session] = settings
        if let fp = fingerprints[session] { applyLocal(fp, settings) }
    }

    private func applyLocal(_ fp: String, _ l: LocalUserSettings) {
        if let v = l.volume { controller.setUserVolume(Float(v), fingerprint: fp) }
        if let m = l.muted { controller.setUserMuted(m, fingerprint: fp) }
    }

    public var transmitStats: (framesEncoded: Int, gateOpen: Bool, inputDb: Double) {
        (controller.stats().framesSent, controller.level.open, Double(controller.level.db))
    }

    /// The devices for the UI's menus.
    public var inputs: [(uid: String, name: String)] { controller.inputDevices.map { ($0.uid, $0.name) } }
    public var outputs: [(uid: String, name: String)] { controller.outputDevices.map { ($0.uid, $0.name) } }
}

/// The whole live stack for the app: identity -> libneo client -> voice port
/// -> audio controller -> LiveEngine.
public enum LiveStack {
    public struct Parts {
        public let engine: LiveEngine
        public let audio: AudioBridge
        public let port: LibNeoVoicePort
        public let camera: CameraBridge
    }

    @MainActor
    /// - Parameter cameras: the camera devices (AVFoundation, or the synthetic
    ///   test pattern); nil: receive-only camera video.
    public static func make(
        identity: IdentityKey, clientVersion: String, audio options: AudioController.Options, cameras: (any CameraDevices)?
    ) throws -> Parts {
        var cfg = Libneo_V1_ClientConfig()
        cfg.clientName = ClientIdentity.clientName()
        cfg.clientVersion = clientVersion
        cfg.os = ClientIdentity.os()
        cfg.identitySpki = identity.spki
        cfg.logLevel = .info
        // camera-v1: LibNeoClient registers the camera callbacks at creation.
        cfg.camera = true
        let client = try LibNeoClient(config: cfg) { message in identity.sign(message) }
        let port = LibNeoVoicePort(core: client)
        let controller = try AudioController(port: port, options: options)
        let audio = AudioBridge(controller: controller, captureEnabled: options.captureEnabled)
        let camera = CameraBridge(core: client, devices: cameras)
        let engine = LiveEngine(core: client, audio: audio, identity: identity, camera: camera)
        return Parts(engine: engine, audio: audio, port: port, camera: camera)
    }
}
