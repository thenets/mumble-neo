// The audio pipeline's public face for Phase 2 (LiveEngine) and the UI.
// Main-actor isolated; owns the worker threads and the shared memory, and
// publishes levels and talking state at about 20 Hz. The engine itself lives
// on EngineHost's queue: device and configuration changes rebuild it there,
// debounced, and never make the main thread wait on CoreAudio.
//
//   let audio = AudioController(port: liveEngineVoicePort)
//   try audio.start()
//   audio.setMode(.ptt); audio.pttDown(); audio.pttUp()
//   audio.setDeafened(true)
//   audio.bind(session: 42, fingerprint: "ab12...")
//   audio.setUserVolume(0.5, fingerprint: "ab12...")
//
// Per-user volume and mute are kept by identity fingerprint (what settings
// store); Phase 2 tells the controller which session has which fingerprint.

import Foundation
import Observation

@MainActor
@Observable
public final class AudioController {
    public struct Options: Sendable {
        /// Open the microphone (false: listen only, no permission needed).
        public var captureEnabled = true
        /// Replace the microphone with a sine (NEO_TEST_TONE_HZ).
        public var testToneHz: Double?
        /// Write the mixed output to this WAV file (NEO_TEST_RECORD).
        public var recordPath: String?
        /// No devices: offline manual rendering of the mixer, pulled by
        /// renderManual(). The input node is not used (offline rendering
        /// does not pull an AVAudioSinkNode); tests write the capture ring.
        public var manualRendering = false
        /// Run the TX and decode threads (false: tests call pump()).
        public var threads = true

        public init() {}

        /// Options with the test hooks read from the environment.
        public static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment) -> Options {
            var o = Options()
            if let hz = env["NEO_TEST_TONE_HZ"].flatMap(Double.init), hz > 0 { o.testToneHz = hz }
            if let path = env["NEO_TEST_RECORD"], !path.isEmpty { o.recordPath = path }
            return o
        }
    }

    /// What the level meter and the self-talking ring show.
    public struct InputLevel: Sendable, Equatable {
        public var db: Float = Float(GateLevels.floorDb)
        public var thresholdDb: Float = -40
        public var gainDb: Float = 0
        public var noiseDb: Float = -50
        public var open = false
        public var clipping = false
        /// Transmitting: the gate is open and the frames are being sent.
        public var sending = false
    }

    public struct Stats: Sendable {
        public var framesSent: Int
        public var framesDropped: Int
        public var captureOverruns: Int
        public var inboxDropped: Int
        public var speakers: [SpeakerStats]
    }

    // Published state (observed by SwiftUI).
    public private(set) var level = InputLevel()
    public private(set) var talking: [UInt32: VoiceContext] = [:]
    public private(set) var running = false
    public private(set) var engineReport: EngineReport?
    public private(set) var lastError: String?
    public private(set) var inputDevices: [AudioDevice] = []
    public private(set) var outputDevices: [AudioDevice] = []

    /// Called for every talking edge seen by the 20 Hz poll.
    @ObservationIgnored public var onTalkingEdge: ((TalkingTracker.Edge) -> Void)?
    /// The learned automatic input gain moved by >= 1 dB (at most every 10 s):
    /// settings should remember it for this device.
    @ObservationIgnored public var onAutoGain: ((Double) -> Void)?

    // Settings (read back by the UI).
    public private(set) var transmit = TransmitSettings()
    public private(set) var engineConfig = EngineConfig()
    public private(set) var outputVolume: Float = 1
    public private(set) var selfSession: UInt32 = 0

    @ObservationIgnored private let options: Options
    @ObservationIgnored private let port: VoicePort
    @ObservationIgnored private let capture = CaptureStorage()
    @ObservationIgnored private let mixer = MixerStorage()
    @ObservationIgnored private var worker: VoiceWorker!
    /// The engine lives on the host's queue, never on the main actor.
    @ObservationIgnored private var host: EngineHost<AudioEngine>!
    @ObservationIgnored private let store = TalkingStore()
    @ObservationIgnored private var listen = ListenSettings()
    @ObservationIgnored private var volumeByFingerprint: [String: Float] = [:]
    @ObservationIgnored private var mutedFingerprints: Set<String> = []
    @ObservationIgnored private var fingerprintBySession: [UInt32: String] = [:]
    @ObservationIgnored private var prioritySessions: Set<UInt32> = []
    @ObservationIgnored private var poll: Timer?
    @ObservationIgnored private var deviceObserver: DeviceObserver?
    @ObservationIgnored private var reportedGain = 0.0
    @ObservationIgnored private var reportedAt = Date.distantPast

    public init(port: VoicePort, options: Options = .fromEnvironment()) throws {
        self.port = port
        self.options = options
        var cfg = WorkerConfig()
        cfg.toneHz = options.testToneHz
        worker = try VoiceWorker(port: port, capture: capture, mixer: mixer, config: cfg)
        engineConfig.captureEnabled = options.captureEnabled
        let factory = Self.factory(capture: capture, mixer: mixer, worker: worker!, manual: options.manualRendering)
        let onRebuilt: @Sendable (Result<AudioEngine, Error>) -> Void = { [weak self] result in
            // On the host's queue: only values cross to main, and nothing waits.
            let outcome: Result<EngineReport, Error> = result.map { $0.report }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.rebuilt(outcome) } }
        }
        host = EngineHost<AudioEngine>(factory: factory, onRebuilt: onRebuilt)
        refreshDevices()
    }

    /// Builds and starts one engine, on the host's queue.
    private nonisolated static func factory(capture: CaptureStorage, mixer: MixerStorage, worker: VoiceWorker,
                                            manual: Bool) -> EngineHost<AudioEngine>.Factory {
        { config, onChange in
            let e = AudioEngine(config: config, capture: capture, mixer: mixer)
            e.onConfigurationChange = onChange
            if manual {
                try e.startManual()
            } else {
                try e.start()
            }
            let inRate = e.inputRate > 0 ? e.inputRate : 48_000
            let outRate = e.outputRate
            worker.update {
                $0.inputRate = inRate
                $0.outputRate = outRate
            }
            return e
        }
    }

    // MARK: - lifecycle

    public func start() throws {
        if running { return }
        // The tap must exist before any render runs; the file needs the
        // output rate, known once the engine is up.
        if options.recordPath != nil { worker.enableRecordTap() }
        port.setVoiceReceiver(InboxReceiver(worker.inbox))
        do {
            // The first start waits for the engine (the caller wants the
            // error); later rebuilds do not.
            let report = try host.start(config: engineConfig) { $0.report }
            engineReport = report
            lastError = nil
            if let path = options.recordPath {
                try worker.openRecorder(URL(fileURLWithPath: path), rate: Int(report.outputRate))
            }
        } catch {
            host.stop()
            lastError = "\(error)"
            port.setVoiceReceiver(nil)
            throw error
        }
        if options.threads { worker.startThreads() }
        poll = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.sample() }
        }
        if !options.manualRendering {
            // On the host's queue: the device list is read there and only
            // published to main; the host rebuilds if the engine's devices moved.
            let host = host!
            deviceObserver = AudioDevices.observe(queue: host.queue) { [weak self] in
                let all = AudioDevices.all()
                host.devicesChanged()
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.publishDevices(all) } }
            }
        }
        running = true
    }

    public func stop() {
        guard running else { return }
        poll?.invalidate()
        poll = nil
        if let obs = deviceObserver {
            deviceObserver = nil
            host.queue.async { withExtendedLifetime(obs) {} }
        }
        port.setVoiceReceiver(nil)
        host.stop()
        worker.stopThreads()
        _ = worker.finishRecording()
        store.clear()
        talking = [:]
        level = InputLevel()
        running = false
    }

    /// Stop and start the engine with the current configuration (a device or
    /// processing setting changed). Asynchronous: the host's queue rebuilds,
    /// and engineReport / lastError follow when it is done.
    public func rebuildEngine() {
        guard running else { return }
        host.request(config: engineConfig, immediate: true)
    }

    private func rebuilt(_ outcome: Result<EngineReport, Error>) {
        guard running else { return }
        switch outcome {
        case .success(let report):
            engineReport = report
            lastError = nil
        case .failure(let error):
            lastError = "\(error)"
        }
    }

    // MARK: - manual mode (tests, self-test)

    /// Pull frames of mixed output (manualRendering).
    public func renderManual(_ frames: Int) throws -> [Float] {
        try host.withEngine { engine in
            guard let engine else { return [] }
            return try engine.renderOffline(AVAudioFrameCountCompat(frames))
        }
    }

    var captureSinkForTests: CaptureSink { capture.sink }

    /// Run the TX and decode steps once at `now` ms (threads: false).
    public func pump(now: Double) {
        worker.txStep(now: now)
        worker.rxStep(now: now)
    }

    /// Sample levels and talking now (the 20 Hz poll does this).
    public func sample() {
        let l = worker.levels
        let new = InputLevel(db: l.inputDb.load(), thresholdDb: l.thresholdDb.load(), gainDb: l.gainDb.load(),
                             noiseDb: l.noiseDb.load(), open: l.gateOpen, clipping: l.clipping, sending: l.sending)
        if new != level { level = new }
        var snap = worker.board.snapshot()
        snap[selfSession] = nil
        let edges = store.apply(snap)
        if !edges.isEmpty {
            talking = store.all
            for e in edges { onTalkingEdge?(e) }
        }
        reportAutoGain()
    }

    private func reportAutoGain() {
        guard transmit.auto else { return }
        let g = Double(level.gainDb)
        if abs(g - reportedGain) < 1 || Date().timeIntervalSince(reportedAt) < 10 { return }
        reportedGain = g
        reportedAt = Date()
        onAutoGain?((g * 10).rounded() / 10)
    }

    // MARK: - transmit

    private func updateTx(_ change: (inout TransmitSettings) -> Void) {
        change(&transmit)
        let t = transmit
        worker.update { $0.tx = t }
    }

    public func setMode(_ mode: GateMode) { updateTx { $0.mode = mode } }
    public func pttDown() { updateTx { $0.pttDown = true } }
    public func pttUp() { updateTx { $0.pttDown = false } }
    /// Self-mute, server mute or suppression: nothing is sent.
    public func setMuted(_ on: Bool) { updateTx { $0.muted = on } }
    public func setAutoAudio(_ on: Bool) { updateTx { $0.auto = on } }
    public func setThreshold(db: Double) { updateTx { $0.thresholdDb = db } }
    public func setRelease(ms: Double) { updateTx { $0.releaseMs = ms } }
    /// Manual input gain (auto off), or the device's learned start gain (auto on).
    public func setInputGain(db: Double) { updateTx { $0.gainDb = db } }
    /// Bitrate from ServerConfig (clamped to 6..128 kbit/s by the encoder).
    public func setBitrate(_ bps: Int32) { updateTx { $0.bitrate = bps } }
    /// 0 your channel, 1..30 a voice target (whisper/shout), 31 server loopback.
    public func setTarget(_ target: UInt8) { updateTx { $0.target = target } }
    public func setPosition(_ pos: SIMD3<Float>?) { updateTx { $0.position = pos } }

    /// Encode then decode locally, without the network (audio diagnostics).
    public func setLocalLoopback(_ on: Bool) { worker.update { $0.localLoopback = on } }

    public func setTestTone(hz: Double?) { worker.update { $0.toneHz = hz } }

    // MARK: - listen

    public func setDeafened(_ on: Bool) {
        mixer.setDeafened(on)
        listen.deafened = on
        updateTx { $0.deafened = on }
        pushListen()
        if on {
            store.clear()
            talking = [:]
        }
    }

    public var deafened: Bool { listen.deafened }

    public func setOutputVolume(_ v: Float) {
        outputVolume = max(0, v)
        mixer.setOutputVolume(outputVolume)
    }

    /// Your own session: never shown as talking from received audio.
    public func setSelfSession(_ s: UInt32) { selfSession = s }

    /// Who has which identity (nil: unknown/anonymous).
    public func bind(session: UInt32, fingerprint: String?) {
        fingerprintBySession[session] = fingerprint
        pushListen()
    }

    /// The session left: forget it.
    public func removeSession(_ session: UInt32) {
        fingerprintBySession[session] = nil
        prioritySessions.remove(session)
        pushListen()
    }

    public func setUserVolume(_ v: Float, fingerprint: String) {
        volumeByFingerprint[fingerprint] = max(0, v)
        pushListen()
    }

    public func setUserMuted(_ on: Bool, fingerprint: String) {
        if on { mutedFingerprints.insert(fingerprint) } else { mutedFingerprints.remove(fingerprint) }
        pushListen()
    }

    /// Sessions flagged priority speaker; while one talks the rest are ducked.
    public func setPrioritySpeakers(_ sessions: Set<UInt32>) {
        prioritySessions = sessions
        pushListen()
    }

    public func setPlayoutBounds(minMs: Double, maxMs: Double) {
        listen.playoutMinMs = minMs
        listen.playoutMaxMs = maxMs
        pushListen()
    }

    private func pushListen() {
        var volume: [UInt32: Float] = [:]
        var muted: Set<UInt32> = []
        for (s, fp) in fingerprintBySession {
            if let v = volumeByFingerprint[fp] { volume[s] = v }
            if mutedFingerprints.contains(fp) { muted.insert(s) }
        }
        listen.volume = volume
        listen.muted = muted
        listen.priority = prioritySessions
        let l = listen
        worker.update { $0.listen = l }
    }

    // MARK: - devices and processing

    /// Read the device lists now (on the main thread: at launch, not while a
    /// device change is going on; changes arrive through the observer).
    public func refreshDevices() { publishDevices(AudioDevices.all()) }

    private func publishDevices(_ all: [AudioDevice]) {
        let inputs = all.filter(\.hasInput)
        let outputs = all.filter(\.hasOutput)
        if inputs != inputDevices { inputDevices = inputs }
        if outputs != outputDevices { outputDevices = outputs }
    }

    private func updateEngine(_ change: (inout EngineConfig) -> Void) {
        let old = engineConfig
        change(&engineConfig)
        if engineConfig != old { rebuildEngine() }
    }

    public func setInputDevice(uid: String?) {
        updateEngine { $0.inputUID = uid }
        updateTx { $0.autoEpoch += 1 }
    }

    public func setOutputDevice(uid: String?) { updateEngine { $0.outputUID = uid } }
    public func setEchoCancellation(_ on: Bool) { updateEngine { $0.echoCancellation = on } }
    /// Voice processing's noise suppression: VPIO has no switch for it alone,
    /// so it keeps voice processing (and its echo canceller) on.
    public func setNoiseSuppression(_ on: Bool) { updateEngine { $0.noiseSuppression = on } }
    public func setAGC(_ on: Bool) { updateEngine { $0.agc = on } }

    // MARK: - stats

    public func stats() -> Stats {
        Stats(framesSent: worker.levels.framesSent, framesDropped: worker.levels.framesDropped,
              captureOverruns: capture.overruns, inboxDropped: worker.inbox.dropped, speakers: [])
    }
}

import AVFAudio
@inline(__always) func AVAudioFrameCountCompat(_ n: Int) -> AVAudioFrameCount { AVAudioFrameCount(n) }
