import AVFAudio
import Foundation
import os

@globalActor
actor WatchAudioActor {
    static let shared = WatchAudioActor()
}

@WatchAudioActor
final class WatchAudio {
    struct Packet: Sendable {
        let sender: UInt32
        let seq: UInt16
        let opus: Data
    }

    // Release must close the capture gate immediately, even if a route
    // change or queued decoder work is occupying the audio executor.
    private nonisolated let gate = OSAllocatedUnfairLock<WatchAudioCapture?>(initialState: nil)
    nonisolated init() {}

    func drain(_ packets: AsyncStream<Packet>) async {
        defer { stop() }
        for await packet in packets {
            guard !Task.isCancelled else { return }
            play(sender: packet.sender, seq: packet.seq, opus: packet.opus)
        }
    }

    private let clock = ContinuousClock()
    private let format = AVAudioFormat(standardFormatWithSampleRate: Double(WatchOpus.rate), channels: 1)!
    private let log = Logger(subsystem: "org.thenets.mumbleneo.ios.watchkitapp", category: "Audio")
    private var session: UUID?
    private var capture: WatchAudioCapture?
    private var graph: Graph?
    private var interruption: Observation?
    private var interrupted = false

    deinit { capture?.invalidate() }

    func start(send: @escaping @Sendable (Data, UInt16) -> Void) throws {
        try start(capture: WatchAudioCapture(send: send), offline: false)
    }

    #if targetEnvironment(simulator)
    private var testInput: Task<Void, Never>?

    /// Drive the real capture gate, resampler and encoder with a silent
    /// device and a synthetic input buffer for paired simulator UI tests.
    func startSimulatedCall(send: @escaping @Sendable (Data, UInt16) -> Void) throws {
        let source = try WatchAudioCapture(send: send)
        let tap = try source.makeTap(input: format, output: format)
        guard let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(WatchOpus.samples)),
              let samples = input.floatChannelData?[0] else { throw WatchAudioError.inputUnavailable }
        input.frameLength = input.frameCapacity
        for i in 0..<WatchOpus.samples {
            samples[i] = Float(0.3 * sin(2 * .pi * 550 * Double(i) / format.sampleRate))
        }
        try startPlaybackOnly(manualRendering: true)
        capture = source
        gate.withLock { $0 = source }
        let rate = format.sampleRate
        testInput = Task {
            var offset: AVAudioFramePosition = 0
            while !Task.isCancelled {
                tap(input, AVAudioTime(sampleTime: offset, atRate: rate))
                offset += AVAudioFramePosition(input.frameLength)
                try? await Task.sleep(for: WatchOpus.frameInterval)
            }
        }
    }
    #endif

    /// Start receive-only playback. Manual rendering exercises the same mixer
    /// and player node using a virtual clock and no audio hardware.
    func startPlaybackOnly(manualRendering: Bool = false) throws {
        try start(capture: nil, offline: manualRendering)
    }

    nonisolated func setTransmitting(_ on: Bool) {
        gate.withLock { $0?.setTransmitting(on) }
    }

    func play(sender: UInt32, seq: UInt16, opus: Data) {
        guard let graph, graph.engine.isRunning else { return }
        graph.playout.enqueue(sender: sender, seq: seq, opus: opus, now: graph.manualTime ?? clock.now)
        if graph.manualTime == nil { pump(graph) }
    }

    func stop() {
        #if targetEnvironment(simulator)
        testInput?.cancel()
        testInput = nil
        #endif
        session = nil
        interruption = nil
        interrupted = false
        capture?.invalidate()
        capture = nil
        removeGraph()
    }

    static func makeTestTone(frameCount: Int, frequency: Double = 440) throws -> [Data] {
        guard (1...250).contains(frameCount), frequency.isFinite,
              frequency > 0, frequency < Double(WatchOpus.rate) / 2 else {
            throw WatchAudioError.invalidTestTone
        }
        let encoder = try WatchOpusEncoder()
        var pcm = [Float](repeating: 0, count: WatchOpus.samples)
        let step = 2 * Double.pi * frequency / Double(WatchOpus.rate)
        return try (0..<frameCount).map { frame in
            for index in pcm.indices {
                pcm[index] = Float(0.35 * sin(step * Double(frame * pcm.count + index)))
            }
            return try encoder.encode(pcm)
        }
    }

    /// Render and advance one 20 ms frame after starting in manual mode.
    func renderTestAudio() throws -> [Float] {
        guard let graph, let now = graph.manualTime else { throw WatchAudioError.offlineRenderFailed }
        let buffer = try mixedBuffer(for: graph, at: now).buffer
        graph.player.scheduleBuffer(buffer)
        if !graph.player.isPlaying { graph.player.play() }
        guard let rendered = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(WatchOpus.samples)),
              try graph.engine.renderOffline(AVAudioFrameCount(WatchOpus.samples), to: rendered) == .success,
              let pcm = rendered.floatChannelData?[0] else { throw WatchAudioError.offlineRenderFailed }
        graph.manualTime = now + WatchOpus.frameInterval
        return Array(UnsafeBufferPointer(start: pcm, count: Int(rendered.frameLength)))
    }

    private func start(capture: WatchAudioCapture?, offline: Bool) throws {
        stop()
        let session = UUID()
        self.session = session
        self.capture = capture
        do {
            try installGraph(offline: offline)
        } catch {
            stop()
            throw error
        }
        if !offline { observeInterruptions(session: session) }
    }

    private func installGraph(offline: Bool = false) throws {
        let graph = Graph()
        if offline {
            try graph.engine.enableManualRenderingMode(.offline, format: format,
                                                       maximumFrameCount: AVAudioFrameCount(WatchOpus.samples))
            graph.manualTime = clock.now
        } else {
            let output = graph.engine.outputNode.inputFormat(forBus: 0)
            guard output.channelCount > 0, output.sampleRate > 0 else {
                throw WatchAudioError.outputUnavailable
            }
        }

        graph.engine.attach(graph.player)
        graph.engine.connect(graph.player, to: graph.engine.mainMixerNode, format: format)
        if let capture {
            let input = graph.engine.inputNode
            let inputFormat = input.outputFormat(forBus: 0)
            guard inputFormat.channelCount > 0, inputFormat.sampleRate > 0 else {
                throw WatchAudioError.inputUnavailable
            }
            let tap = try capture.makeTap(input: inputFormat, output: format)
            input.installTap(onBus: 0, bufferSize: 960, format: nil, block: tap)
            graph.hasInputTap = true
        }

        do {
            graph.engine.prepare()
            try graph.engine.start()
        } catch {
            graph.shutdown()
            throw error
        }
        self.graph = graph
        gate.withLock { [capture] in $0 = capture }
        if !offline { observeConfiguration(graph) }
    }

    private func removeGraph() {
        gate.withLock { $0 = nil }
        let old = graph
        graph = nil
        old?.shutdown()
    }

    private func observeInterruptions(session: UUID) {
        interruption = Observation(NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(), queue: nil
        ) { @Sendable [weak self] note in
            guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
            let options = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            Task { @WatchAudioActor [weak self] in
                guard let self, self.session == session else { return }
                if type == AVAudioSession.InterruptionType.began.rawValue {
                    self.interrupted = true
                    self.capture?.setTransmitting(false)
                    self.removeGraph()
                } else if type == AVAudioSession.InterruptionType.ended.rawValue, self.interrupted {
                    self.interrupted = false
                    if AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) {
                        self.recoverGraph()
                    }
                }
            }
        })
    }

    private func observeConfiguration(_ graph: Graph) {
        let id = graph.id
        graph.configuration = Observation(NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: graph.engine, queue: nil
        ) { @Sendable [weak self] _ in
            Task { @WatchAudioActor [weak self] in
                guard let self, self.graph?.id == id, !self.interrupted else { return }
                self.capture?.setTransmitting(false)
                self.removeGraph()
                self.recoverGraph()
            }
        })
    }

    private func recoverGraph() {
        do {
            try installGraph()
        } catch {
            log.error("Could not restart watch audio: \(error.localizedDescription)")
        }
    }

    private func mixedBuffer(for graph: Graph, at now: ContinuousClock.Instant)
        throws -> (buffer: AVAudioPCMBuffer, audible: Bool) {
        let samples = WatchOpus.samples
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples)),
              let pcm = buffer.floatChannelData?[0] else { throw WatchAudioError.outputUnavailable }
        buffer.frameLength = AVAudioFrameCount(samples)
        let audible = graph.playout.mix(at: now, into: UnsafeMutableBufferPointer(start: pcm, count: samples))
        return (buffer, audible)
    }

    private func pump(_ graph: Graph) {
        guard graph.engine.isRunning, graph.queued < 2, graph.playout.hasWork else { return }
        graph.retry?.cancel()
        graph.retry = nil
        let id = graph.id
        while graph.queued < 2, graph.playout.hasWork {
            let playoutTime = clock.now + WatchOpus.frameInterval * graph.queued
            guard let mixed = try? mixedBuffer(for: graph, at: playoutTime) else { break }
            if !mixed.audible, graph.queued == 0 { break }
            graph.queued += 1
            graph.player.scheduleBuffer(mixed.buffer, completionCallbackType: .dataConsumed) { @Sendable [weak self] _ in
                Task { @WatchAudioActor [weak self] in
                    guard let self, let graph = self.graph, graph.id == id else { return }
                    graph.queued -= 1
                    self.pump(graph)
                }
            }
            if !graph.player.isPlaying { graph.player.play() }
        }
        if graph.queued == 0, graph.playout.hasWork {
            graph.retry = Task { @WatchAudioActor [weak self, clock] in
                do { try await clock.sleep(for: .milliseconds(5)) } catch { return }
                guard let self, let graph = self.graph, graph.id == id else { return }
                self.pump(graph)
            }
        }
    }

    private final class Observation {
        private let token: NSObjectProtocol

        init(_ token: NSObjectProtocol) { self.token = token }
        deinit { NotificationCenter.default.removeObserver(token) }
    }

    @WatchAudioActor
    private final class Graph {
        let id = UUID()
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let playout = WatchAudioPlayout()
        var queued = 0
        var manualTime: ContinuousClock.Instant?
        var retry: Task<Void, Never>?
        var configuration: Observation?
        var hasInputTap = false

        func shutdown() {
            retry?.cancel()
            configuration = nil
            if hasInputTap {
                engine.inputNode.removeTap(onBus: 0)
                hasInputTap = false
            }
            player.stop()
            engine.stop()
        }
    }
}
