// Stress on the voice-processing engine's teardown (NEO_DEVICE_TESTS=1, in
// the Tart VM only: it opens the microphone and changes the default devices).
//
// A crash report from a user who changed the input device: EXC_BAD_ACCESS on
// the com.apple.coreaudio.AUVoiceProcessingIO queue, in dispatch_async from
// AVAudioIOUnit::IOUnitPropertyListener, while another thread disposed of the
// same unit from -[AVAudioEngine dealloc] (AudioEngine.deinit). The engine,
// voice processing on, was released right after stop() while VPIO was still
// delivering a property change to it.
//
// These tests rebuild the real engine (VPIO on) hundreds of times, with the
// things a device switch does around it: the chosen input and output
// devices change, the system defaults move to another device and back (a
// non-private aggregate, as in the churn test), the engine's own
// configuration-change notifications ask for more rebuilds, and rebuilds run
// back to back with no dwell, a few milliseconds after start, or while audio
// has flowed for a while. A crash of the test process is the failure; the
// expectations afterwards only check the engine still works.
//
// In the test VM (macOS 26) the bare-engine diagnostic below reproduces the
// race: a crash in a few runs, on the AVAudioIOUnit queue in a block from
// IOUnitPropertyListener while -[AVAudioEngine dealloc] disposes of the
// VPIO unit on another thread. The host test crashed rarely (once in ten
// runs of 300 rounds), with the report's own frames: dispatch_async from
// IOUnitPropertyListener on com.apple.coreaudio.AUVoiceProcessingIO, while
// the VPIO unit was disposed of on the host's queue (there from
// setVoiceProcessingEnabled(false) in a failed start's stop()). So a pass
// proves little; a crash is the signal. Under the device churn most host
// rebuilds fail to start (VPIO refusing the moving devices); the failures
// are counted and printed.
//
// At the default 100 rounds the suite takes about a minute and a half in
// the VM (the host test about 55 s); 300 rounds or more for a serious run.
//
//   NEO_STRESS_ROUNDS   rebuilds per test (default 100)
//   NEO_STRESS_SEED     the random schedule's seed (default: random, printed)
//   NEO_VPIO_RAW=1      also the bare-AVAudioEngine diagnostic (no product
//                       code: tells whether the race exists on this macOS)
//   NEO_VPIO_HOLD=1.5   in that diagnostic, hold each stopped engine this many
//                       seconds before releasing it (default 0: at once);
//                       engines held overlap the next ones, as in the app
// macOS only: it drives the CoreAudio HAL (default devices, aggregates).
#if os(macOS)
import AVFAudio
import CoreAudio
import Foundation
@testable import NeoAudio
import Testing

private let deviceTests = ProcessInfo.processInfo.environment["NEO_DEVICE_TESTS"] == "1"
private let rawDiagnostic = deviceTests && ProcessInfo.processInfo.environment["NEO_VPIO_RAW"] == "1"
private let rawHold = ProcessInfo.processInfo.environment["NEO_VPIO_HOLD"].flatMap(Double.init) ?? 0
private let rounds = ProcessInfo.processInfo.environment["NEO_STRESS_ROUNDS"].flatMap(Int.init) ?? 100

/// SplitMix64: a schedule that a seed replays.
private struct SeededRandom: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

private func seed(_ name: String) -> UInt64 {
    let s = ProcessInfo.processInfo.environment["NEO_STRESS_SEED"].flatMap(UInt64.init) ?? UInt64.random(in: 1...UInt64.max)
    print("STRESS \(name) seed \(s) rounds \(rounds)")
    return s
}

private func sleepMs(_ ms: Double) { if ms > 0 { usleep(useconds_t(ms * 1000)) } }

private func setDefault(_ selector: AudioObjectPropertySelector, _ id: AudioDeviceID) {
    var addr = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    var dev = id
    AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil,
                               UInt32(MemoryLayout<AudioDeviceID>.size), &dev)
}

/// Moves the default input and output to an aggregate and back, on its own
/// thread, at random intervals, until stopped (what plugging in a headset
/// does to a running VPIO unit).
private final class DefaultDeviceToggler: @unchecked Sendable {
    private let lock = NSLock()
    private var running = true
    private let done = DispatchSemaphore(value: 0)
    private(set) var toggles = 0

    init(aggregate: AudioDeviceID, input: AudioDeviceID, output: AudioDeviceID, seed: UInt64) {
        Thread.detachNewThread { [self] in
            var rng = SeededRandom(state: seed)
            while lock.withLock({ running }) {
                setDefault(kAudioHardwarePropertyDefaultOutputDevice, aggregate)
                sleepMs(Double.random(in: 0...40, using: &rng))
                setDefault(kAudioHardwarePropertyDefaultInputDevice, aggregate)
                sleepMs(Double.random(in: 20...250, using: &rng))
                setDefault(kAudioHardwarePropertyDefaultOutputDevice, output)
                sleepMs(Double.random(in: 0...40, using: &rng))
                setDefault(kAudioHardwarePropertyDefaultInputDevice, input)
                lock.withLock { toggles += 1 }
                sleepMs(Double.random(in: 20...400, using: &rng))
            }
            done.signal()
        }
    }

    /// Stop and wait for the thread (the defaults are back on the real devices).
    func stop() -> Int {
        lock.withLock { running = false }
        done.wait()
        return lock.withLock { toggles }
    }
}

/// The devices a run switches between, and the aggregate it toggles the
/// defaults to; `finish()` puts the defaults back and removes it.
private struct Rig {
    let defIn: AudioDevice
    let defOut: AudioDevice
    let agg: AggregateDevice
    let inputUIDs: [String?]
    let outputUIDs: [String?]

    init() throws {
        AggregateDevice.destroyLeftovers()
        defIn = try #require(AudioDevices.defaultInput().flatMap(AudioDevices.device))
        defOut = try #require(AudioDevices.defaultOutput().flatMap(AudioDevices.device))
        let subs = defIn.uid == defOut.uid ? [defOut.uid] : [defOut.uid, defIn.uid]
        agg = try AggregateDevice(name: "Neo stress", over: defOut.uid, subs: subs, isPrivate: false)
        let all = AudioDevices.all().filter { !$0.uid.hasPrefix("org.thenets.neo.spike.") }
        // nil (the default), each real device, and the aggregate (VPIO refuses
        // it: the engine notes that and runs on the default).
        inputUIDs = [nil] + all.filter(\.hasInput).map(\.uid) + [agg.uid]
        outputUIDs = [nil] + all.filter(\.hasOutput).map(\.uid) + [agg.uid]
        print("STRESS devices: \(all.map { "\($0.id) \($0.name) in\($0.inputChannels) out\($0.outputChannels)" })")
    }

    func finish() {
        setDefault(kAudioHardwarePropertyDefaultOutputDevice, defOut.id)
        setDefault(kAudioHardwarePropertyDefaultInputDevice, defIn.id)
        agg.destroy()
    }
}

@Suite("Audio engine teardown stress (devices)", .enabled(if: deviceTests, "NEO_DEVICE_TESTS=1, in the Tart VM only"),
       .serialized)
struct EngineStressTests {
    /// The host with the real engine, no debounce: rebuild requests from
    /// several threads, some chained from onRebuilt (a rebuild the moment the
    /// last one finished), some a few ms after, some after audio ran a while,
    /// while the defaults move under the running unit.
    @Test(.timeLimit(.minutes(15)))
    func hostRebuildStormWithVoiceProcessing() async throws {
        let rig = try Rig()
        defer { rig.finish() }
        var rng = SeededRandom(state: seed("host"))
        let capture = CaptureStorage()
        let mixer = MixerStorage()
        let chain = ChainCounter()
        let failures = ChainCounter()
        let successes = ChainCounter()
        let reasons = Tally()
        // Built so it can name the host in onRebuilt (chained requests).
        let box = HostBox()
        let host = EngineHost<AudioEngine>(
            label: "neo.audio.stress", timing: .init(debounce: 0, maxWait: 0),
            factory: { config, onChange in
                let e = AudioEngine(config: config, capture: capture, mixer: mixer)
                e.onConfigurationChange = onChange
                try e.start()
                return e
            },
            onRebuilt: { result in
                switch result {
                case .success: successes.add()
                case .failure(let error):
                    failures.add()
                    reasons.add("\(error)")
                }
                // On the host's queue: about one rebuild in three asks for the
                // next at once, so the engine just started is torn down again.
                if chain.take() { box.host?.request(immediate: true) }
            })
        box.host = host
        let base = EngineConfig(echoCancellation: true, agc: false, captureEnabled: true, noiseSuppression: true)
        let first = try host.start(config: base) { $0.report }
        print("STRESS host first engine: \(first)")
        #expect(first.voiceProcessing)

        let toggler = DefaultDeviceToggler(aggregate: rig.agg.id, input: rig.defIn.id, output: rig.defOut.id,
                                           seed: rng.next())
        let t0 = Date()
        let driverSeed = rng.next()
        let inputs = rig.inputUIDs, outputs = rig.outputUIDs
        let result: (Int, Int) = await withCheckedContinuation { cont in
            Thread.detachNewThread {
                var rng = SeededRandom(state: driverSeed)
                var cfg = base
                // A second requester, as the device observer and the engine's
                // own notification thread are in the app.
                let side = SideRequester(host: host, seed: rng.next())
                var stuck = 0
                while host.rebuildCount < rounds {
                    switch Int.random(in: 0..<6, using: &rng) {
                    case 0: cfg.inputUID = inputs.randomElement(using: &rng)!
                    case 1: cfg.outputUID = outputs.randomElement(using: &rng)!
                    case 2: cfg.agc.toggle()
                    default: break
                    }
                    if Int.random(in: 0..<3, using: &rng) == 0 { chain.arm() }
                    let before = host.rebuildCount
                    host.request(config: cfg, immediate: true)
                    switch Int.random(in: 0..<5, using: &rng) {
                    case 0:
                        // Do not wait: the next request coalesces or lands mid-build.
                        break
                    case 1:
                        // Tear down a few ms after this one is up.
                        if !waitForRebuild(host, after: before) { stuck += 1 }
                        sleepMs(Double.random(in: 0...15, using: &rng))
                    case 2:
                        // Back to back.
                        if !waitForRebuild(host, after: before) { stuck += 1 }
                    case 3:
                        sleepMs(Double.random(in: 0...120, using: &rng))
                    default:
                        // Let audio flow for a while first.
                        if !waitForRebuild(host, after: before) { stuck += 1 }
                        sleepMs(Double.random(in: 100...600, using: &rng))
                    }
                }
                side.stop()
                cont.resume(returning: (host.rebuildCount, stuck))
            }
        }
        let toggles = toggler.stop()
        // Settle on the real defaults, then one last rebuild that must end
        // with a running engine. Right after the churn it can still fail
        // (_auv3 != nil, seen in the VM): the host's own retries (0.5 to
        // 4 s apart) must get it there, with no new request.
        try await Task.sleep(for: .milliseconds(500))
        let okBefore = successes.value, failedBefore = failures.value
        let tFinal = Date()
        host.request(config: base, immediate: true)
        while successes.value == okBefore && Date().timeIntervalSince(tFinal) < 15 {
            try await Task.sleep(for: .milliseconds(50))
        }
        let finalReport = host.withEngine { $0?.report }
        print("STRESS host final rebuild: \(failures.value - failedBefore) failed attempts, "
            + "\(String(format: "%.1f", Date().timeIntervalSince(tFinal))) s, engine \(finalReport.map { "\($0)" } ?? "none")")
        let report = try #require(finalReport, "no engine after the final rebuild and its retries")
        let stale = host.staleNotifications
        host.stop()
        _ = host.withEngine { _ in 0 } // wait for the stop
        box.host = nil
        print("STRESS host: \(result.0) rebuilds in \(String(format: "%.1f", Date().timeIntervalSince(t0))) s, "
            + "\(failures.value) failed, \(toggles) default toggles, \(stale) stale notifications, "
            + "\(result.1) waits timed out; last engine \(report)")
        for (reason, n) in reasons.top(5) { print("STRESS host failure x\(n): \(reason)") }
        #expect(result.0 >= rounds)
        #expect(report.voiceProcessing)
    }

    /// The app's path: AudioController with the tone through local loopback,
    /// the user picking devices and settings (each an immediate rebuild) at
    /// random intervals while the defaults move. Afterwards the tone loops.
    @MainActor
    @Test(.timeLimit(.minutes(15)))
    func controllerDeviceSwitchStormWithVoiceProcessing() async throws {
        let rig = try Rig()
        defer { rig.finish() }
        var rng = SeededRandom(state: seed("controller"))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("neo-stress-\(UUID()).wav")
        defer { try? FileManager.default.removeItem(at: url) }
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
        let toggler = DefaultDeviceToggler(aggregate: rig.agg.id, input: rig.defIn.id, output: rig.defOut.id,
                                           seed: rng.next())
        let t0 = Date()
        for _ in 0..<rounds {
            switch Int.random(in: 0..<4, using: &rng) {
            case 0, 1: c.setInputDevice(uid: rig.inputUIDs.randomElement(using: &rng)!)
            case 2: c.setOutputDevice(uid: rig.outputUIDs.randomElement(using: &rng)!)
            default: c.setAGC(!c.engineConfig.agc)
            }
            // A changed setting is an immediate rebuild; a repeated one is
            // nothing, so force one as the UI's re-select would.
            c.rebuildEngine()
            let ms: Double = switch Int.random(in: 0..<4, using: &rng) {
            case 0: 0
            case 1: Double.random(in: 1...30, using: &rng)
            case 2: Double.random(in: 30...200, using: &rng)
            default: Double.random(in: 200...700, using: &rng)
            }
            try await Task.sleep(for: .milliseconds(ms))
        }
        let toggles = toggler.stop()
        c.setInputDevice(uid: nil)
        c.setOutputDevice(uid: nil)
        c.setAGC(false)
        c.rebuildEngine()
        try await Task.sleep(for: .seconds(4))
        let report = c.engineReport
        let lastError = c.lastError
        c.stop()
        try await Task.sleep(for: .milliseconds(300))
        let (rate, samples) = try WAVWriter.read(url)
        let tail = Array(samples.suffix(rate))
        let purity = Goertzel.windowedPurity(tail, freq: 440, rate: Double(rate))
        print("STRESS controller: \(rounds) switches in \(String(format: "%.1f", Date().timeIntervalSince(t0))) s, "
            + "\(toggles) default toggles; report \(report.map { "\($0)" } ?? "nil"), lastError \(lastError ?? "none"), "
            + "purity \(purity)")
        #expect(report?.voiceProcessing == true)
        #expect(purity > 0.8)
    }

    /// Diagnostic, no product code (NEO_VPIO_RAW=1): a bare AVAudioEngine with
    /// voice processing, started, its AGC flipped (a VPIO property change),
    /// stopped and released at once, on the test's thread or another one,
    /// while the defaults move. Crashing here means the race is AVFAudio's,
    /// on this macOS, whatever the app does. With NEO_VPIO_HOLD each stopped
    /// engine is instead held that long, then released on another queue:
    /// whether a grace period lets VPIO's pending notifications drain.
    /// Progress goes to stderr (unbuffered), so a crash shows how far it got.
    @Test(.enabled(if: rawDiagnostic, "NEO_VPIO_RAW=1"), .timeLimit(.minutes(15)))
    func bareVoiceProcessingEngineStopThenRelease() async throws {
        let rig = try Rig()
        defer { rig.finish() }
        var rng = SeededRandom(state: seed("raw"))
        let toggler = DefaultDeviceToggler(aggregate: rig.agg.id, input: rig.defIn.id, output: rig.defOut.id,
                                           seed: rng.next())
        let releaseQueue = DispatchQueue(label: "neo.stress.release")
        var started = 0
        print("STRESS raw hold \(rawHold) s")
        for i in 0..<rounds {
            if i % 10 == 0 {
                FileHandle.standardError.write(Data("RAWPROGRESS hold=\(rawHold) iter=\(i) started=\(started)\n".utf8))
            }
            var e: AVAudioEngine? = AVAudioEngine()
            let ok: Bool = (try? catchingObjC {
                let engine = e!
                let input = engine.inputNode
                try input.setVoiceProcessingEnabled(true)
                let fmt = input.outputFormat(forBus: 0)
                guard fmt.sampleRate > 0, fmt.channelCount > 0 else { return false }
                let sink = AVAudioSinkNode { _, _, _ in noErr }
                engine.attach(sink)
                engine.connect(input, to: sink, format: fmt)
                let out = engine.outputNode.inputFormat(forBus: 0)
                if out.sampleRate > 0, out.channelCount > 0 {
                    engine.connect(engine.mainMixerNode, to: engine.outputNode,
                                   format: AVAudioFormat(standardFormatWithSampleRate: out.sampleRate,
                                                         channels: out.channelCount)!)
                }
                engine.prepare()
                try engine.start()
                return true
            }) ?? false
            if ok { started += 1 }
            sleepMs(Double.random(in: 0...20, using: &rng))
            _ = try? catchingObjC {
                e!.inputNode.isVoiceProcessingAGCEnabled.toggle()
                e!.stop()
            }
            let here = Bool.random(using: &rng)
            if rawHold > 0 {
                let moved = e!
                e = nil
                releaseQueue.asyncAfter(deadline: .now() + rawHold) { withExtendedLifetime(moved) {} }
            } else if here {
                e = nil
            } else {
                let moved = e!
                e = nil
                releaseQueue.async { withExtendedLifetime(moved) {} }
            }
        }
        if rawHold > 0 { try await Task.sleep(for: .seconds(rawHold + 0.5)) }
        releaseQueue.sync {}
        FileHandle.standardError.write(Data("RAWPROGRESS hold=\(rawHold) iter=\(rounds) started=\(started) done\n".utf8))
        let toggles = toggler.stop()
        print("STRESS raw: \(started)/\(rounds) engines started, \(toggles) default toggles")
        #expect(started > 0)
    }
}

/// Waits (polling) until the host has rebuilt past `before`; false after 10 s.
private func waitForRebuild(_ host: EngineHost<AudioEngine>, after before: Int) -> Bool {
    let deadline = Date().addingTimeInterval(10)
    while host.rebuildCount <= before {
        if Date() > deadline { return false }
        usleep(500)
    }
    return true
}

/// Error descriptions and how often each came (any thread).
private final class Tally: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]

    func add(_ s: String) { lock.withLock { counts[s, default: 0] += 1 } }
    func top(_ n: Int) -> [(String, Int)] {
        lock.withLock { counts.sorted { $0.value > $1.value }.prefix(n).map { ($0.key, $0.value) } }
    }
}

private final class HostBox: @unchecked Sendable {
    var host: EngineHost<AudioEngine>?
}

/// A counter, and a one-shot flag for chained requests (any thread).
private final class ChainCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var armed = false
    private var count = 0

    func arm() { lock.withLock { armed = true } }
    func take() -> Bool { lock.withLock { defer { armed = false }; return armed } }
    func add() { lock.withLock { count += 1 } }
    var value: Int { lock.withLock { count } }
}

/// Requests rebuilds and device checks from another thread at random, as the
/// device observer and the engine's notification thread do.
private final class SideRequester: @unchecked Sendable {
    private let lock = NSLock()
    private var running = true
    private let done = DispatchSemaphore(value: 0)

    init(host: EngineHost<AudioEngine>, seed: UInt64) {
        Thread.detachNewThread { [self] in
            var rng = SeededRandom(state: seed)
            while lock.withLock({ running }) {
                if Bool.random(using: &rng) { host.devicesChanged() } else { host.request(immediate: true) }
                sleepMs(Double.random(in: 5...300, using: &rng))
            }
            done.signal()
        }
    }

    func stop() {
        lock.withLock { running = false }
        done.wait()
    }
}
#endif
