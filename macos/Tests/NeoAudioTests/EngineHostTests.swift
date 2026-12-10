// Regression: connecting Bluetooth earbuds mid-call froze, then crashed, the app.
// A burst of device and configuration-change notifications each rebuilt the
// audio engine on the main thread, and an Objective-C exception AVAudioEngine
// raised during one rebuild unwound through a main-actor job (corrupting the
// concurrency runtime's executor record; the next MainActor.assumeIsolated
// crashed). These pin what EngineHost guarantees instead, with a fake engine
// (no devices): rebuilds off the main thread, one at a time, never nested,
// a burst coalesced into one, stale notifications ignored, an exception
// turned into an error.
import CoreAudio
import Foundation
@testable import NeoAudio
import NeoObjC
import Testing

private final class FakeEngine: HostedEngine, @unchecked Sendable {
    let onChange: @Sendable () -> Void
    private let onStop: (@Sendable () -> Void)?
    private(set) var stopped = false

    init(onChange: @escaping @Sendable () -> Void, onStop: (@Sendable () -> Void)? = nil) {
        self.onChange = onChange
        self.onStop = onStop
    }

    func stop() {
        stopped = true
        onStop?()
    }
}

/// What the fake factory saw (any thread).
private final class Probe: @unchecked Sendable {
    private let lock = NSLock()
    private var _builds = 0
    private var _depth = 0
    private var _maxDepth = 0
    private var _onMain = 0
    private var _engines: [FakeEngine] = []
    private var _outcomes: [Result<FakeEngine, Error>] = []
    private var _signature = DeviceSignature()
    var buildDelay: TimeInterval = 0
    var raise = false
    /// Runs inside the next build (once), like a notification posted while
    /// the engine starts.
    var duringNextBuild: (@Sendable () -> Void)?

    func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    var builds: Int { locked { _builds } }
    var maxDepth: Int { locked { _maxDepth } }
    var buildsOnMain: Int { locked { _onMain } }
    var engines: [FakeEngine] { locked { _engines } }
    var outcomes: [Result<FakeEngine, Error>] { locked { _outcomes } }
    var signature: DeviceSignature {
        get { locked { _signature } }
        set { locked { _signature = newValue } }
    }

    func record(_ r: Result<FakeEngine, Error>) { locked { _outcomes.append(r) } }

    func factory() -> EngineHost<FakeEngine>.Factory {
        { [self] _, onChange in
            let hook: (@Sendable () -> Void)? = locked {
                _builds += 1
                _depth += 1
                _maxDepth = max(_maxDepth, _depth)
                if Thread.isMainThread { _onMain += 1 }
                defer { duringNextBuild = nil }
                return duringNextBuild
            }
            if buildDelay > 0 { Thread.sleep(forTimeInterval: buildDelay) }
            hook?()
            locked { _depth -= 1 }
            if raise {
                // What AVAudioEngine does when the hardware format moved under it.
                NeoRaiseException("com.apple.coreaudio.avfaudio",
                                  "required condition is false: format.sampleRate == hwFormat.sampleRate")
            }
            let e = FakeEngine(onChange: onChange)
            locked { _engines.append(e) }
            return e
        }
    }

    func host(debounce: TimeInterval = 0.05, maxWait: TimeInterval = 1) -> EngineHost<FakeEngine> {
        EngineHost(label: "neo.audio.engine.test", timing: .init(debounce: debounce, maxWait: maxWait), factory: factory(),
                   signature: { [self] _ in signature }, onRebuilt: { [self] r in record(r) })
    }
}

/// Wait (yielding the main actor) until `cond` holds or `seconds` pass.
@MainActor
private func eventually(_ seconds: Double = 3, _ cond: () -> Bool) async throws {
    let end = Date().addingTimeInterval(seconds)
    while !cond() && Date() < end { try await Task.sleep(for: .milliseconds(10)) }
}

@MainActor
private func settle(_ seconds: Double = 0.4) async throws { try await Task.sleep(for: .seconds(seconds)) }

@MainActor
@Suite("Engine host", .serialized)
struct EngineHostTests {
    @Test func aBurstOfChangeNotificationsRebuildsOnce() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        let first = try #require(p.engines.first)
        // Earbuds connect: the device list and both defaults change, and the
        // running engine reports a configuration change, twice, from
        // CoreAudio's and AVAudioEngine's threads.
        p.signature = DeviceSignature(defaultInput: 77, defaultOutput: 77)
        DispatchQueue.concurrentPerform(iterations: 5) { i in
            if i < 3 { host.devicesChanged() } else { first.onChange() }
        }
        try await settle()
        #expect(host.rebuildCount == 1)
        #expect(p.builds == 2) // the start, then one rebuild
        #expect(first.stopped)
    }

    @Test func rebuildsRunOffTheMainThreadAndRequestsDoNotWait() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        // (The first start runs on the caller's thread: queue.sync.)
        let startsOnMain = p.buildsOnMain
        // Voice processing on a device that is still switching: slow.
        p.buildDelay = 0.4
        let t0 = Date()
        host.request(immediate: true)
        host.devicesChanged()
        let waited = Date().timeIntervalSince(t0)
        #expect(waited < 0.1, "the main thread waited \(waited) s for a rebuild")
        try await eventually { host.rebuildCount == 1 && p.builds == 2 }
        #expect(host.rebuildCount == 1)
        #expect(p.buildsOnMain == startsOnMain, "a rebuild ran on the main thread")
    }

    @Test func aRequestDuringARebuildIsNotNestedAndFollowsOnce() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        p.buildDelay = 0.1
        // While the rebuild starts the new engine, a change notification
        // arrives on that thread (and another from elsewhere).
        p.duringNextBuild = {
            host.request()
            DispatchQueue.global().async { host.request() }
        }
        host.request(immediate: true)
        try await eventually { host.rebuildCount >= 2 }
        try await settle()
        #expect(p.maxDepth == 1, "a rebuild ran inside another")
        #expect(host.rebuildCount == 2)
    }

    @Test func aNotificationFromAReplacedEngineIsIgnored() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        host.request(immediate: true)
        try await eventually { host.rebuildCount == 1 }
        let old = try #require(p.engines.first)
        #expect(p.engines.count == 2)
        // The old engine's notification, still in flight when it was replaced.
        old.onChange()
        try await settle()
        #expect(host.rebuildCount == 1)
        #expect(host.staleNotifications == 1)
    }

    @Test func aDeviceListChangeThatLeavesTheEnginesDevicesAloneDoesNotRebuild() async throws {
        let p = Probe()
        p.signature = DeviceSignature(defaultInput: 1, defaultOutput: 2)
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        // Voice processing's private aggregate coming and going.
        for _ in 0..<3 { host.devicesChanged() }
        try await settle()
        #expect(host.rebuildCount == 0)
        // The default output moved to the earbuds.
        p.signature = DeviceSignature(defaultInput: 1, defaultOutput: 9)
        host.devicesChanged()
        try await eventually { host.rebuildCount == 1 }
        #expect(host.rebuildCount == 1)
    }

    @Test func anObjCExceptionWhileRebuildingBecomesAnError() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        p.raise = true
        host.request(immediate: true)
        try await eventually { !p.outcomes.isEmpty }
        let outcome = try #require(p.outcomes.first)
        guard case .failure(let error) = outcome else {
            Issue.record("the rebuild succeeded")
            return
        }
        let e = try #require(error as? ObjCException)
        #expect(e.name == "com.apple.coreaudio.avfaudio")
        #expect(e.reason.contains("hwFormat.sampleRate"))
        // The main thread's executor state is intact (what crashed with the earbuds).
        let ok: Bool = await withCheckedContinuation { c in
            DispatchQueue.main.async { c.resume(returning: MainActor.assumeIsolated { true }) }
        }
        #expect(ok)
        // A later device change retries.
        p.raise = false
        host.devicesChanged()
        try await eventually { p.outcomes.count == 2 }
        if case .success = p.outcomes.last {} else { Issue.record("no recovery: \(p.outcomes)") }
    }

    @Test func anObjCExceptionOnTheFirstStartIsThrown() throws {
        let p = Probe()
        p.raise = true
        let host = p.host()
        #expect(throws: ObjCException.self) { try host.start(config: EngineConfig()) { _ in } }
    }

    @Test func stopDropsPendingRequests() async throws {
        let p = Probe()
        let host = p.host(debounce: 0.1)
        try host.start(config: EngineConfig()) { _ in }
        host.request()
        host.stop()
        try await settle()
        #expect(host.rebuildCount == 0)
        #expect(p.engines.first?.stopped == true)
        p.engines.first?.onChange()
        try await settle(0.2)
        #expect(host.rebuildCount == 0)
    }

    // Regression: changing the input device crashed the app (EXC_BAD_ACCESS
    // in AVAudioIOUnit::IOUnitPropertyListener, on the voice-processing
    // unit's queue). The replaced AVAudioEngine was deallocated right after
    // engine.stop(), while voice processing was still notifying the
    // AVAudioIOUnit being destroyed. A stopped engine must outlive its stop
    // by a grace period, after a rebuild and after the host stops alike, and
    // the next engine must not wait for it.
    @Test func aReplacedVoiceProcessingEngineIsNotReleasedWhileItMayStillBeNotified() async throws {
        final class Weak: @unchecked Sendable {
            private let lock = NSLock()
            private var refs: [() -> FakeEngine?] = []
            private var stops: Set<Int> = []
            /// A new engine, held weakly; its stop is recorded here, so it
            /// is seen after the engine is gone.
            func make(_ onChange: @escaping @Sendable () -> Void) -> FakeEngine {
                lock.withLock {
                    let i = refs.count
                    let e = FakeEngine(onChange: onChange) { [self] in _ = lock.withLock { stops.insert(i) } }
                    refs.append { [weak e] in e }
                    return e
                }
            }
            func alive(_ i: Int) -> Bool { lock.withLock { i < refs.count && refs[i]() != nil } }
            func stopped(_ i: Int) -> Bool { lock.withLock { stops.contains(i) } }
            var count: Int { lock.withLock { refs.count } }
        }
        let built = Weak()
        let grace = 0.6
        // Holds engines only weakly (Probe keeps them alive).
        let host = EngineHost<FakeEngine>(label: "neo.audio.engine.test",
                                          timing: .init(debounce: 0.05, maxWait: 1, retireGrace: grace),
                                          factory: { _, onChange in built.make(onChange) },
                                          signature: { _ in DeviceSignature() })
        try host.start(config: EngineConfig()) { _ in }

        // The user picks another input device: one rebuild.
        let t0 = Date()
        host.request(config: EngineConfig(inputUID: "other"), immediate: true)
        try await eventually { host.rebuildCount == 1 && built.count == 2 }
        #expect(Date().timeIntervalSince(t0) < grace, "the next engine waited for the retired one")
        #expect(built.alive(0), "the replaced engine was released right after stop")
        #expect(built.stopped(0), "the replaced engine was not stopped")
        try await settle(grace / 2)
        #expect(built.alive(0), "the replaced engine was released before the grace period ended")
        try await eventually(grace * 3) { !built.alive(0) }
        #expect(!built.alive(0), "the replaced engine was never released")

        // The host stops for good: the same rule.
        host.stop()
        try await settle(0.1)
        #expect(built.alive(1), "the last engine was released right after stop")
        #expect(built.stopped(1), "the last engine was not stopped")
        try await eventually(grace * 3) { !built.alive(1) }
        #expect(!built.alive(1), "the last engine was never released")
    }

    @Test func catchingObjCPassesSwiftErrorsAndValuesThrough() throws {
        struct Boom: Error {}
        #expect(try catchingObjC { 42 } == 42)
        #expect(throws: Boom.self) { try catchingObjC { throw Boom() } }
        #expect(throws: ObjCException.self) { try catchingObjC { NeoRaiseException("X", "y") } }
    }
}
