// The two worker threads and the state they share with the main actor.
//
//   TX thread:     capture ring (or the test tone) -> TransmitPipeline -> VoicePort
//   decode thread: inbox -> ReceivePipeline -> slot rings; the recorder tap -> WAV
//
// Settings travel main -> workers through a Mutex with a version number (a
// worker re-applies when the version moved); levels and talking travel back
// through atomics (TransmitLevels, TalkingBoard). Each step() is also callable
// directly, without threads, so tests can pump the whole pipeline with their
// own clock.

import Foundation
import Synchronization

/// Everything the main actor tells the workers.
struct WorkerConfig: Sendable {
    var tx = TransmitSettings()
    var listen = ListenSettings()
    var inputRate: Double = 48_000
    var outputRate: Double = 48_000
    var toneHz: Double?
    /// Encode, then decode locally (no network).
    var localLoopback = false
    var version = 0
}

final class VoiceWorker: @unchecked Sendable {
    /// The sender id local loopback frames come back with.
    static let localLoopbackSession: UInt32 = 0xFFFF_FFFF
    let capture: CaptureStorage
    let mixer: MixerStorage
    let board = TalkingBoard()
    let levels = TransmitLevels()
    let inbox = VoiceInbox()
    private let config: Mutex<WorkerConfig>
    private let port: VoicePort
    let loopback: LoopbackVoicePort

    // TX thread state.
    private var tx: TransmitPipeline!
    private var txVersion = -1
    private var txInputRate = 0.0
    private var txTone: SineSource?
    private var txToneAt = 0.0
    private let txBuf = UnsafeMutablePointer<Float>.allocate(capacity: 8192)
    private var useLoopback = false

    // Decode thread state.
    let rx: ReceivePipeline
    private var rxVersion = -1
    private var rxFrames: [ReceivedVoice] = []
    private var recorder: WAVWriter?
    private var recordRing: SPSCRing?
    private let recBuf = UnsafeMutablePointer<Float>.allocate(capacity: 8192)

    private let stopFlag = Atomic<Bool>(false)
    private var threads: [Thread] = []
    private let done = DispatchGroup()

    init(port: VoicePort, capture: CaptureStorage, mixer: MixerStorage, config: WorkerConfig) throws {
        self.port = port
        self.capture = capture
        self.mixer = mixer
        self.config = Mutex(config)
        loopback = LoopbackVoicePort(session: VoiceWorker.localLoopbackSession)
        rx = ReceivePipeline(mixer: mixer, board: board, outputRate: config.outputRate)
        txBuf.initialize(repeating: 0, count: 8192)
        recBuf.initialize(repeating: 0, count: 8192)
        tx = try TransmitPipeline(levels: levels) { [unowned self] in
            self.useLoopback ? self.loopback : self.port
        }
    }

    deinit {
        txBuf.deallocate()
        recBuf.deallocate()
    }

    func update(_ change: (inout WorkerConfig) -> Void) {
        config.withLock {
            change(&$0)
            $0.version &+= 1
        }
    }

    var current: WorkerConfig { config.withLock { $0 } }

    /// Tap the mixed output (call before any engine starts rendering).
    func enableRecordTap() {
        if recordRing == nil { recordRing = mixer.enableRecording(capacity: 1 << 17) }
    }

    /// Write the tap to a WAV file (before the threads start). Until then
    /// the tap's samples are discarded.
    func openRecorder(_ url: URL, rate: Int) throws {
        if let r = recordRing { r.skip(r.availableToRead()) }
        recorder = try WAVWriter(url: url, rate: rate)
    }

    /// Close the WAV file (after stopThreads).
    func finishRecording() -> URL? {
        drainRecorder()
        recorder?.close()
        defer { recorder = nil }
        return recorder?.url
    }

    // MARK: - threads

    func startThreads() {
        stopFlag.store(false, ordering: .relaxed)
        let txThread = Thread { [unowned self] in
            while !self.stopFlag.load(ordering: .relaxed) {
                self.txStep(now: monoMillis())
                usleep(4000)
            }
            self.tx.flushTerminator()
            self.done.leave()
        }
        txThread.name = "neo.audio.tx"
        txThread.qualityOfService = .userInteractive
        let rxThread = Thread { [unowned self] in
            while !self.stopFlag.load(ordering: .relaxed) {
                self.rxStep(now: monoMillis())
                usleep(2000)
            }
            self.done.leave()
        }
        rxThread.name = "neo.audio.decode"
        rxThread.qualityOfService = .userInteractive
        threads = [txThread, rxThread]
        done.enter()
        done.enter()
        txThread.start()
        rxThread.start()
    }

    func stopThreads() {
        guard !threads.isEmpty else { return }
        stopFlag.store(true, ordering: .relaxed)
        done.wait()
        threads = []
    }

    // MARK: - TX step

    /// Apply settings, then move whatever was captured (or the tone's share
    /// of the elapsed time) through the pipeline.
    func txStep(now: Double) {
        let cfg = config.withLock { $0.version != txVersion ? $0 : nil }
        if let cfg {
            txVersion = cfg.version
            tx.apply(cfg.tx)
            useLoopback = cfg.localLoopback
            loopback.setVoiceReceiver(cfg.localLoopback ? InboxReceiver(inbox) : nil)
            if cfg.inputRate != txInputRate {
                txInputRate = cfg.inputRate
                tx.setInputRate(cfg.inputRate)
            }
            if let hz = cfg.toneHz {
                if txTone?.freq != hz { txTone = SineSource(freq: hz, amplitude: 0.3); txToneAt = now }
            } else {
                txTone = nil
            }
        }
        if txTone != nil {
            // The tone replaces the microphone: drop what was captured.
            capture.ring.skip(capture.ring.availableToRead())
            let due = Int((now - txToneAt) * 48)
            let frames = due / OpusVoice.frameSamples
            for _ in 0..<frames { tx.feedFrame(txTone!.next(OpusVoice.frameSamples)) }
            txToneAt += Double(frames * OpusVoice.frameSamples) / 48
            return
        }
        while true {
            let n = capture.ring.read(txBuf, 8192)
            if n == 0 { break }
            tx.feed(txBuf, n)
        }
    }

    /// Feed one 48 kHz frame straight in (tests).
    func txFeedFrame(_ pcm: [Float]) { tx.feedFrame(pcm) }

    var txStats: (framesEncoded: Int, terminators: Int, waits: Int, notSynced: Int) { tx.stats }

    // MARK: - decode step

    func rxStep(now: Double) {
        let cfg = config.withLock { $0.version != rxVersion ? $0 : nil }
        if let cfg {
            rxVersion = cfg.version
            rx.setOutputRate(cfg.outputRate)
            rx.apply(cfg.listen)
        }
        inbox.drain(into: &rxFrames)
        for f in rxFrames { rx.receive(f, now: now) }
        rx.tick(now: now)
        let outRate = cfg?.outputRate ?? rxOutputRate
        rxOutputRate = outRate
        let ahead = max(2 * mixer.lastRenderFrames, Int(outRate * 0.010)) + ReceivePipeline.chunk
        rx.fill(ahead: ahead, now: now)
        drainRecorder()
    }

    private var rxOutputRate = 48_000.0

    private func drainRecorder() {
        guard let ring = recordRing, let recorder else { return }
        while true {
            let n = ring.read(recBuf, 8192)
            if n == 0 { break }
            recorder.write(UnsafeBufferPointer(start: recBuf, count: n))
        }
    }
}

/// Bridges VoiceReceiver to the inbox (safe from any thread).
final class InboxReceiver: VoiceReceiver {
    let inbox: VoiceInbox
    init(_ inbox: VoiceInbox) { self.inbox = inbox }
    func voiceArrived(_ frame: InboundVoiceFrame) { inbox.push(ReceivedVoice(frame)) }
}
