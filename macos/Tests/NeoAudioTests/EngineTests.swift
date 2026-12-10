// The engine and the controller. Without devices: AVAudioEngine in offline
// manual-rendering mode, the TX and decode steps pumped by the test. With
// NEO_DEVICE_TESTS=1 (only in the Tart VM, never on the dev host: it opens
// the microphone): the real engine with VPIO.
import AVFAudio
import CoreAudio
import Foundation
@testable import NeoAudio
import Testing

private let deviceTests = ProcessInfo.processInfo.environment["NEO_DEVICE_TESTS"] == "1"

@MainActor
@Suite("Audio engine (no devices)", .serialized)
struct EngineManualTests {
    /// Tone in -> capture sink -> TX (gate, Opus) -> local loopback -> decode
    /// -> playout -> mixer -> source node -> offline render.
    @Test func assemblesAndPumpsALoopbackTone() throws {
        var o = AudioController.Options()
        o.manualRendering = true
        o.threads = false
        o.testToneHz = nil
        let port = LoopbackVoicePort(session: 5)
        let c = try AudioController(port: port, options: o)
        c.setAutoAudio(false)
        c.setMode(.ptt)
        c.pttDown()
        c.setLocalLoopback(true)
        try c.start()
        defer { c.stop() }
        // The capture side: feed the sink like the input node would, at 48 kHz.
        var sine = SineSource(freq: 660, amplitude: 0.3)
        var out: [Float] = []
        var now = 0.0
        for _ in 0..<150 {
            // 10 ms: capture, pump, render.
            var cap = sine.next(480)
            cap.withUnsafeMutableBufferPointer { p in
                var abl = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 480 * 4,
                                                                                     mData: UnsafeMutableRawPointer(p.baseAddress!)))
                c.captureSinkForTests.write(&abl, frames: 480)
            }
            c.pump(now: now)
            out += try c.renderManual(480)
            now += 10
        }
        #expect(out.count == 150 * 480)
        let tail = Array(out[(50 * 480)...])
        #expect(Goertzel.purity(tail, freq: 660, rate: 48_000) > 0.85, "purity \(Goertzel.purity(tail, freq: 660, rate: 48_000))")
        #expect(rms(tail, 0, tail.count) > 0.1)
        c.sample()
        #expect(c.level.open)
        #expect(c.level.sending)
        #expect(c.engineReport?.outputRate == 48_000)
    }

    @Test func recordsTheMixToAWavFile() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("neo-record-\(UUID()).wav")
        defer { try? FileManager.default.removeItem(at: url) }
        var o = AudioController.Options()
        o.manualRendering = true
        o.threads = false
        o.captureEnabled = false
        o.recordPath = url.path
        o.testToneHz = 440
        let c = try AudioController(port: LoopbackVoicePort(), options: o)
        c.setAutoAudio(false)
        c.setMode(.ptt)
        c.pttDown()
        c.setLocalLoopback(true)
        try c.start()
        var now = 0.0
        c.pump(now: now) // starts the tone clock
        for _ in 0..<100 {
            now += 10
            c.pump(now: now)
            _ = try c.renderManual(480)
        }
        c.pump(now: now)
        c.stop()
        let (rate, samples) = try WAVWriter.read(url)
        #expect(rate == 48_000)
        #expect(samples.count == 100 * 480)
        let tail = Array(samples[(40 * 480)...])
        #expect(Goertzel.purity(tail, freq: 440, rate: 48_000) > 0.85)
    }

    /// The real TX and decode threads against an offline-rendered mixer
    /// pulled at about real-time pace (exercises the cross-thread paths
    /// under the Thread Sanitizer).
    @Test func workerThreadsLoopATone() async throws {
        var o = AudioController.Options()
        o.manualRendering = true
        o.captureEnabled = false
        o.testToneHz = 440
        let c = try AudioController(port: LoopbackVoicePort(), options: o)
        c.setAutoAudio(false)
        c.setMode(.ptt)
        c.pttDown()
        c.setLocalLoopback(true)
        var edges: [TalkingTracker.Edge] = []
        c.onTalkingEdge = { edges.append($0) }
        try c.start()
        var out: [Float] = []
        let start = ContinuousClock.now
        // 1.5 s of audio, pulled no faster than real time (a loaded machine,
        // e.g. under TSan, takes longer).
        while out.count < 150 * 480 && ContinuousClock.now - start < .seconds(20) {
            try await Task.sleep(for: .milliseconds(10))
            // Pull what 10 ms of real time is worth.
            out += try c.renderManual(480)
            c.sample()
        }
        c.setDeafened(true)
        try await Task.sleep(for: .milliseconds(50))
        let deaf = try c.renderManual(480)
        c.stop()
        let tail = Array(out.suffix(out.count / 2))
        let purity = Goertzel.windowedPurity(tail, freq: 440, rate: 48_000)
        #expect(purity > 0.8, "purity \(purity) rms \(rms(tail, 0, tail.count))")
        #expect(deaf.allSatisfy { $0 == 0 })
        #expect(edges.first?.on == true) // the loopback session lit up
        #expect(c.stats().framesSent > 40)
    }

    // Regression: changing the input device crashed the app (EXC_BAD_ACCESS
    // in AVAudioIOUnit::IOUnitPropertyListener, on the voice-processing
    // unit's queue). An AVAudioEngine that had voice processing on was
    // destroyed right after it stopped (or after a failed start), while VPIO
    // was still delivering a property change to its AVAudioIOUnit. However
    // an AudioEngine goes away, its AVAudioEngine is stopped at once but
    // destroyed only after a grace period. (Manual rendering: no voice
    // processing here, but the same path.)
    @Test func aReleasedEngineKeepsItsAVAudioEngineAliveForTheGracePeriod() async throws {
        let grace = 0.5
        weak var av: AVAudioEngine?
        try autoreleasepool {
            let e = AudioEngine(config: EngineConfig(captureEnabled: false), capture: CaptureStorage(),
                                mixer: MixerStorage(), releaseGrace: grace)
            try e.startManual()
            av = e.engine
            #expect(av?.isRunning == true)
        }
        #expect(av != nil, "the AVAudioEngine was destroyed with its AudioEngine")
        #expect(av?.isRunning == false, "the AVAudioEngine was not stopped at once")
        try await Task.sleep(for: .seconds(grace / 2))
        #expect(av != nil, "the AVAudioEngine was destroyed before the grace period ended")
        let end = Date().addingTimeInterval(grace * 6)
        while av != nil && Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(av == nil, "the AVAudioEngine was never destroyed")
    }

    @Test func optionsFromTheEnvironment() {
        let o = AudioController.Options.fromEnvironment(["NEO_TEST_TONE_HZ": "440", "NEO_TEST_RECORD": "/tmp/x.wav"])
        #expect(o.testToneHz == 440)
        #expect(o.recordPath == "/tmp/x.wav")
        #expect(AudioController.Options.fromEnvironment([:]).testToneHz == nil)
        #expect(o.silentOutput == false)
        #expect(AudioController.Options.fromEnvironment(["NEO_TEST_SILENT": "1"]).silentOutput)
    }

    #if os(macOS)
    @Test func listsDevicesWithoutOpeningThem() {
        // HAL enumeration needs no permission; a headless CI Mac may have none.
        for d in AudioDevices.all() {
            #expect(!d.uid.isEmpty)
            #expect(d.hasInput || d.hasOutput)
        }
    }
    #endif
}

// The device suite drives the CoreAudio HAL (aggregate devices, default
// devices): macOS only. On iOS the engine's devices come from the audio
// session, whose logic AudioPlatformTests covers without opening anything.
#if os(macOS)
@MainActor
@Suite("Audio engine (devices)", .enabled(if: deviceTests, "NEO_DEVICE_TESTS=1, in the Tart VM only"), .serialized)
struct EngineDeviceTests {
    /// The tone through TX, local loopback and the real VPIO engine, recorded
    /// from the mixer and checked with Goertzel.
    func loopTone(echoCancellation: Bool, outputUID: String? = nil, seconds: Double = 3) async throws
        -> (report: EngineReport?, purity: Double, rms: Double) {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("neo-device-\(UUID()).wav")
        defer { try? FileManager.default.removeItem(at: url) }
        var o = AudioController.Options()
        o.testToneHz = 440
        o.recordPath = url.path
        let c = try AudioController(port: LoopbackVoicePort(), options: o)
        c.setAutoAudio(false)
        c.setMode(.ptt)
        c.pttDown()
        c.setLocalLoopback(true)
        c.setEchoCancellation(echoCancellation)
        c.setNoiseSuppression(echoCancellation)
        c.setOutputDevice(uid: outputUID)
        try c.start()
        try await Task.sleep(for: .seconds(seconds))
        let report = c.engineReport
        let stats = c.stats()
        c.stop()
        let (rate, samples) = try WAVWriter.read(url)
        let tail = Array(samples.suffix(rate))
        let purity = Goertzel.windowedPurity(tail, freq: 440, rate: Double(rate))
        print("SPIKE ec=\(echoCancellation) out=\(outputUID ?? "default") report: \(report.map { "\($0)" } ?? "nil") "
            + "recorded \(samples.count) @\(rate) purity \(purity) rms \(rms(tail, 0, tail.count)) sent \(stats.framesSent) "
            + "overruns \(stats.captureOverruns)")
        return (report, purity, rms(tail, 0, tail.count))
    }

    @Test func voiceProcessingEngineRunsAndLoopsATone() async throws {
        let r = try await loopTone(echoCancellation: true)
        #expect(r.report?.voiceProcessing == true)
        #expect(r.report?.duckingMinimum == true)
        #expect(r.purity > 0.8)
        #expect(r.rms > 0.1)
    }

    @Test func plainHalEngineLoopsATone() async throws {
        let r = try await loopTone(echoCancellation: false)
        #expect(r.report?.voiceProcessing == false)
        #expect(r.purity > 0.8)
    }

    /// Choosing an output device by UID with VPIO on (the VM has one real
    /// device, so it is chosen explicitly).
    @Test func voiceProcessingWithAChosenOutputDevice() async throws {
        let def = try #require(AudioDevices.defaultOutput().flatMap(AudioDevices.device))
        let r = try await loopTone(echoCancellation: true, outputUID: def.uid)
        #expect(r.report?.outputDevice == def.id)
        #expect(r.report?.notes.isEmpty == true, "\(r.report?.notes ?? [])")
        #expect(r.purity > 0.8)
    }

    /// VPIO quirk: it refuses an aggregate device as its output
    /// (kAudioOutputUnitProperty_CurrentDevice -> -10851, raw AUHAL too); the
    /// engine notes it and runs on the default device. The plain HAL path
    /// takes the aggregate.
    @Test func anAggregateOutputWorksWithoutVoiceProcessingOnly() async throws {
        let def = try #require(AudioDevices.defaultOutput().flatMap(AudioDevices.device))
        let agg = try AggregateDevice(name: "Neo spike output", over: def.uid)
        defer { agg.destroy() }
        try await Task.sleep(for: .milliseconds(500))
        print("SPIKE devices: \(AudioDevices.all().map { "\($0.id) \($0.name) in\($0.inputChannels) out\($0.outputChannels)" })")
        let vp = try await loopTone(echoCancellation: true, outputUID: agg.uid)
        #expect(vp.report?.voiceProcessing == true)
        #expect(vp.report?.outputDevice != agg.id)
        #expect(vp.report?.notes.isEmpty == false)
        #expect(vp.purity > 0.8)
        let hal = try await loopTone(echoCancellation: false, outputUID: agg.uid)
        #expect(hal.report?.outputDevice == agg.id)
        #expect(hal.purity > 0.8)
    }
}

extension EngineDeviceTests {
    /// Regression: earbuds connecting mid-call (simulated: an aggregate device
    /// appears, becomes the default input and output, goes back and away,
    /// over and over) with voice processing on. The main thread never stalls
    /// on a rebuild, and afterwards the engine runs on the default device and
    /// the tone loops again.
    @Test func deviceChurnWithVoiceProcessingKeepsTheMainThreadFree() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("neo-churn-\(UUID()).wav")
        defer { try? FileManager.default.removeItem(at: url) }
        // A run that died mid-churn leaves its aggregate behind as the default.
        if AggregateDevice.destroyLeftovers() > 0 { try await Task.sleep(for: .seconds(1)) }
        let defOut = try #require(AudioDevices.defaultOutput().flatMap(AudioDevices.device))
        let defIn = try #require(AudioDevices.defaultInput().flatMap(AudioDevices.device))
        var o = AudioController.Options()
        o.testToneHz = 440
        o.recordPath = url.path
        let c = try AudioController(port: LoopbackVoicePort(), options: o)
        c.setAutoAudio(false)
        c.setMode(.ptt)
        c.pttDown()
        c.setLocalLoopback(true)
        c.setEchoCancellation(true)
        c.setNoiseSuppression(true)
        try c.start()
        #expect(c.engineReport?.voiceProcessing == true)

        // A main-queue heartbeat every 10 ms: the longest gap is how long the
        // main thread was blocked.
        let beat = Heartbeat()
        beat.start()
        let subs = defIn.uid == defOut.uid ? [defOut.uid] : [defOut.uid, defIn.uid]
        let t0 = Date()
        for i in 0..<8 {
            let agg = try AggregateDevice(name: "Neo churn \(i)", over: defOut.uid, subs: subs, isPrivate: false)
            try await Task.sleep(for: .milliseconds(150))
            _ = setDefaultDevice(kAudioHardwarePropertyDefaultOutputDevice, agg.id)
            _ = setDefaultDevice(kAudioHardwarePropertyDefaultInputDevice, agg.id)
            try await Task.sleep(for: .milliseconds(300))
            _ = setDefaultDevice(kAudioHardwarePropertyDefaultOutputDevice, defOut.id)
            _ = setDefaultDevice(kAudioHardwarePropertyDefaultInputDevice, defIn.id)
            agg.destroy()
            try await Task.sleep(for: .milliseconds(150))
        }
        let churn = Date().timeIntervalSince(t0)
        // Let the last rebuild land, then two seconds of tone.
        try await Task.sleep(for: .seconds(4))
        let gap = beat.stop()
        let report = c.engineReport
        let lastError = c.lastError
        let stats = c.stats()
        c.stop()
        try await Task.sleep(for: .milliseconds(300))
        let (rate, samples) = try WAVWriter.read(url)
        let tail = Array(samples.suffix(rate))
        let purity = Goertzel.windowedPurity(tail, freq: 440, rate: Double(rate))
        print("CHURN \(String(format: "%.1f", churn)) s: main max gap \(Int(gap * 1000)) ms, report \(report.map { "\($0)" } ?? "nil"), "
            + "lastError \(lastError ?? "none"), purity \(purity), rms \(rms(tail, 0, tail.count)), sent \(stats.framesSent)")
        #expect(gap < 0.25, "the main thread was blocked for \(gap) s")
        #expect(lastError == nil)
        #expect(report?.voiceProcessing == true)
        #expect(purity > 0.8)
    }

    func setDefaultDevice(_ selector: AudioObjectPropertySelector, _ id: AudioDeviceID) -> OSStatus {
        var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                              mElement: kAudioObjectPropertyElementMain)
        var dev = id
        return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil,
                                          UInt32(MemoryLayout<AudioDeviceID>.size), &dev)
    }
}

/// The longest gap between ticks of a 10 ms timer on the main queue.
final class Heartbeat: @unchecked Sendable {
    private var timer: DispatchSourceTimer?
    private var last = DispatchTime.now()
    private var maxGap: Double = 0

    func start() {
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now(), repeating: .milliseconds(10))
        last = .now()
        t.setEventHandler { [self] in
            let now = DispatchTime.now()
            maxGap = max(maxGap, Double(now.uptimeNanoseconds - last.uptimeNanoseconds) / 1e9)
            last = now
        }
        t.resume()
        timer = t
    }

    /// Stop; the longest gap, in seconds (call on the main thread).
    func stop() -> Double {
        timer?.cancel()
        timer = nil
        return maxGap
    }
}

/// A private aggregate device (a second output for the device-choice spike).
final class AggregateDevice {
    let uid: String
    let id: AudioDeviceID

    /// `subs` (default: `sub` alone); `isPrivate: false` makes it visible
    /// system-wide, so it can be the default device.
    init(name: String, over sub: String, subs: [String]? = nil, isPrivate: Bool = true) throws {
        uid = "org.thenets.neo.spike.\(UUID().uuidString)"
        let desc: [String: Any] = [
            kAudioAggregateDeviceUIDKey: uid,
            kAudioAggregateDeviceNameKey: name,
            kAudioAggregateDeviceIsPrivateKey: isPrivate ? 1 : 0,
            kAudioAggregateDeviceMainSubDeviceKey: sub,
            kAudioAggregateDeviceSubDeviceListKey: (subs ?? [sub]).map { [kAudioSubDeviceUIDKey: $0] },
        ]
        var id = AudioDeviceID(0)
        let st = AudioHardwareCreateAggregateDevice(desc as CFDictionary, &id)
        guard st == noErr else { throw AudioEngineError.device("aggregate", st) }
        self.id = id
    }

    func destroy() { AudioHardwareDestroyAggregateDevice(id) }

    /// Destroy the aggregates earlier runs left behind; how many there were.
    @discardableResult
    static func destroyLeftovers() -> Int {
        let left = AudioDevices.all().filter { $0.uid.hasPrefix("org.thenets.neo.spike.") }
        for d in left { AudioHardwareDestroyAggregateDevice(d.id) }
        return left.count
    }
}
#endif
