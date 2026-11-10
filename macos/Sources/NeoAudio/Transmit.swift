// The TX thread's work: capture samples at the input device's rate ->
// 48 kHz mono -> 960-sample frames -> AutoLevel / gain + limiter -> Gate ->
// Opus -> VoicePort.sendVoice, as the web engine's onFrame and VoiceEncoder
// (web/src/engine/core.ts, web/src/audio/encoder.ts):
//   - seq counts 10 ms units, +2 per frame, from a random even start;
//   - when the gate closes, a terminator (empty payload, the next seq) goes
//     out twice, the second copy one frame (20 ms) later, to the spurt's
//     target;
//   - on .wait (or .notSynced) the frame is dropped; seq moves on.
// Not thread-safe: owned by the TX thread (tests drive it directly).

import Synchronization

/// Transmit settings, set from the main actor.
public struct TransmitSettings: Sendable, Equatable {
    public var mode: GateMode = .vad
    public var thresholdDb: Double = -40
    public var releaseMs: Double = 300
    public var preRollFrames = 2
    /// Automatic audio: AutoLevel owns the gain, threshold and release.
    public var auto = true
    /// Manual input gain, dB (when auto is off); the learned start gain when on.
    public var gainDb: Double = 0
    public var bitrate: Int32 = OpusVoice.defaultBitrate
    /// Self-mute (or server mute / suppress): nothing is sent.
    public var muted = false
    /// Deafened implies muted (as the web: self-deaf sends nothing either).
    public var deafened = false
    public var pttDown = false
    /// 0 your channel, 1..30 a voice target, 31 server loopback.
    public var target: UInt8 = VoiceTarget.channel
    public var position: SIMD3<Float>?
    /// Bump to restart automatic audio from `gainDb` (a new input device).
    public var autoEpoch = 0

    public init() {}

    var gateMuted: Bool { muted || deafened }
}

/// Levels published by the TX thread (atomics), read by the 20 Hz poll.
public final class TransmitLevels: Sendable {
    /// Input level after gain, dBFS.
    public let inputDb = AtomicFloat(Float(GateLevels.floorDb))
    public let thresholdDb = AtomicFloat(-40)
    public let gainDb = AtomicFloat(0)
    public let noiseDb = AtomicFloat(-50)
    private let flags = Atomic<UInt32>(0)
    private let counters = Atomic<Int>(0)
    private let dropped = Atomic<Int>(0)

    public init() {}

    static let open: UInt32 = 1, clip: UInt32 = 2, voiced: UInt32 = 4, sending: UInt32 = 8

    func setFlags(_ f: UInt32) { flags.store(f, ordering: .relaxed) }
    public var gateOpen: Bool { flags.load(ordering: .relaxed) & Self.open != 0 }
    public var clipping: Bool { flags.load(ordering: .relaxed) & Self.clip != 0 }
    public var voiced: Bool { flags.load(ordering: .relaxed) & Self.voiced != 0 }
    /// The gate is open and the last frame was accepted by the port: "you are talking".
    public var sending: Bool { flags.load(ordering: .relaxed) & Self.sending != 0 }
    func countFrame() { counters.wrappingAdd(1, ordering: .relaxed) }
    func countDrop() { dropped.wrappingAdd(1, ordering: .relaxed) }
    public var framesSent: Int { counters.load(ordering: .relaxed) }
    public var framesDropped: Int { dropped.load(ordering: .relaxed) }
}

public final class TransmitPipeline {
    public let levels: TransmitLevels
    private let port: () -> VoicePort?
    private var settings = TransmitSettings()
    private let gate = Gate(GateOptions())
    private let autoLevel = AutoLevel()
    private let encoder: OpusVoiceEncoder
    private var resampler = PushResampler(step: 1)
    private var inputRate: Double = 48_000
    private var frame = [Float](repeating: 0, count: OpusVoice.frameSamples)
    private var filled = 0
    private var lastGainDb: Double = 0
    private var nextSeq: UInt16
    private var talking = false
    private var spurtTarget: UInt8 = 0
    private var spurtPos: SIMD3<Float>?
    /// The second terminator copy, sent with the next frame tick.
    private var pendingTerminator: (seq: UInt16, target: UInt8, pos: SIMD3<Float>?)?
    private let packet = UnsafeMutablePointer<UInt8>.allocate(capacity: OpusVoice.maxPacket)
    public private(set) var stats = (framesEncoded: 0, terminators: 0, waits: 0, notSynced: 0)

    public init(levels: TransmitLevels, firstSeq: UInt16 = UInt16.random(in: 0...UInt16.max),
                port: @escaping () -> VoicePort?) throws {
        self.levels = levels
        self.port = port
        nextSeq = firstSeq & 0xfffe
        encoder = try OpusVoiceEncoder()
        packet.initialize(repeating: 0, count: OpusVoice.maxPacket)
        apply(settings)
    }

    deinit { packet.deallocate() }

    public var currentSettings: TransmitSettings { settings }

    public func apply(_ new: TransmitSettings) {
        let old = settings
        settings = new
        // Automatic audio switched on, or another device: start the analysis
        // over from the gain this device had.
        if new.auto && (!old.auto || new.autoEpoch != old.autoEpoch) { autoLevel.reset(startGainDb: new.gainDb) }
        encoder.setBitrate(new.bitrate)
        configureGate()
    }

    /// The input device's sample rate (engine rebuilt): start the frame over.
    public func setInputRate(_ rate: Double) {
        inputRate = rate
        resampler = PushResampler(step: rate / Double(OpusVoice.sampleRate))
        filled = 0
        if gate.reset() { endSpurt() }
    }

    /// The learned automatic gain, dB (what a device remembers).
    public var autoGainDb: Double { autoLevel.gainDb }

    private func configureGate() {
        // A held voice-target binding transmits like push-to-talk, even in VAD mode.
        let forced = settings.pttDown && settings.target != 0 && settings.mode == .vad
        let mode: GateMode = forced ? .ptt : settings.mode
        gate.configure { o in
            o.mode = mode
            o.preRollFrames = settings.preRollFrames
            if settings.auto {
                o.thresholdDb = autoLevel.state().thresholdDb
                o.releaseMs = AutoLevelTuning.autoReleaseMs
                o.requireVoiced = true
            } else {
                o.thresholdDb = settings.thresholdDb
                o.releaseMs = settings.releaseMs
                o.requireVoiced = false
            }
        }
        gate.setManual(pttDown: settings.pttDown, muted: settings.gateMuted)
    }

    /// Captured samples at the input rate.
    public func feed(_ samples: UnsafePointer<Float>, _ n: Int) {
        resampler.push(samples, n) { s in
            frame[filled] = s
            filled += 1
            if filled == OpusVoice.frameSamples {
                filled = 0
                processFrame()
            }
        }
    }

    public func feed(_ samples: [Float]) {
        samples.withUnsafeBufferPointer { feed($0.baseAddress!, $0.count) }
    }

    /// One 48 kHz frame (bypassing the resampler; the test tone and tests).
    public func feedFrame(_ pcm: [Float]) {
        precondition(pcm.count == OpusVoice.frameSamples)
        frame = pcm
        processFrame()
    }

    private func processFrame() {
        if let t = pendingTerminator {
            pendingTerminator = nil
            sendTerminator(t.seq, t.target, t.pos)
        }
        var pcm = frame
        var gain = settings.auto ? autoLevel.gainDb : settings.gainDb
        var voiced = true
        var auto: AutoLevelState?
        let peakDb = AutoLevel.framePeakDb(pcm)
        let clip = peakDb >= GateLevels.clipDb
        if settings.auto {
            let a = autoLevel.analyse(db: AutoLevel.analysisDb(pcm), p: nil, peakDb: peakDb, clip: clip)
            auto = a
            gain = a.gainDb
            voiced = a.voiced
            gate.configure { $0.thresholdDb = a.thresholdDb }
        }
        if gain != 0 || lastGainDb != 0 { AutoLevel.applyGain(&pcm, gainDb: gain, fromDb: lastGainDb) }
        lastGainDb = gain
        let db = GateLevels.frameDb(pcm)
        let d = gate.push(pcm, db: db, voiced: voiced)

        levels.inputDb.store(Float(db))
        levels.gainDb.store(Float(gain))
        levels.thresholdDb.store(Float(auto?.thresholdDb ?? settings.thresholdDb))
        if let auto { levels.noiseDb.store(Float(auto.noiseDb)) }

        var sent = false
        for f in d.send { sent = encodeAndSend(f) || sent }
        if d.closed { endSpurt() }
        var flags: UInt32 = 0
        if d.open { flags |= TransmitLevels.open }
        if clip { flags |= TransmitLevels.clip }
        if voiced { flags |= TransmitLevels.voiced }
        if d.open && sent { flags |= TransmitLevels.sending }
        levels.setFlags(flags)
    }

    @discardableResult
    private func encodeAndSend(_ pcm: [Float]) -> Bool {
        guard let n = try? pcm.withUnsafeBufferPointer({ try encoder.encode($0.baseAddress!, into: packet, capacity: OpusVoice.maxPacket) }) else {
            return false
        }
        let seq = nextSeq
        nextSeq &+= 2
        talking = true
        spurtTarget = settings.target
        spurtPos = settings.position
        stats.framesEncoded += 1
        return send(target: spurtTarget, seq: seq, flags: [], pos: spurtPos, bytes: n)
    }

    /// The gate closed: the terminator now and once more 20 ms later.
    private func endSpurt() {
        guard talking else { return }
        talking = false
        let seq = nextSeq
        nextSeq &+= 2
        stats.terminators += 1
        sendTerminator(seq, spurtTarget, spurtPos)
        pendingTerminator = (seq, spurtTarget, spurtPos)
    }

    private func sendTerminator(_ seq: UInt16, _ target: UInt8, _ pos: SIMD3<Float>?) {
        send(target: target, seq: seq, flags: .terminator, pos: pos, bytes: 0)
    }

    @discardableResult
    private func send(target: UInt8, seq: UInt16, flags: VoiceFlags, pos: SIMD3<Float>?, bytes: Int) -> Bool {
        guard let port = port() else { return false }
        var f = flags
        if pos != nil { f.insert(.positional) }
        let r = port.sendVoice(OutboundVoiceFrame(target: target, seq: seq, flags: f, pos: pos,
                                                  opus: UnsafeBufferPointer(start: packet, count: bytes)))
        switch r {
        case .sent:
            levels.countFrame()
            return true
        case .wait:
            stats.waits += 1
            levels.countDrop()
        case .notSynced:
            stats.notSynced += 1
            levels.countDrop()
        }
        return false
    }

    /// Capture stopped or restarted: close the gate (terminator if it was open).
    public func reset() {
        filled = 0
        resampler.reset()
        if gate.reset() { endSpurt() }
    }

    /// Flush the pending second terminator (on stop).
    public func flushTerminator() {
        if let t = pendingTerminator {
            pendingTerminator = nil
            sendTerminator(t.seq, t.target, t.pos)
        }
    }
}
