// Regression: connecting Bluetooth earbuds mid-call froze, then crashed, the app.
// A burst of device and configuration-change notifications each rebuilt the
// audio engine on the main thread, and an Objective-C exception AVAudioEngine
// raised during one rebuild unwound through a main-actor job (corrupting the
// concurrency runtime's executor record; the next MainActor.assumeIsolated
// crashed). These pin what EngineHost guarantees instead, with a fake engine
// (no devices): rebuilds off the main thread, one at a time, never nested,
// a burst coalesced into one, stale notifications ignored, an exception
// turned into an error, a failed rebuild retried with a backoff.
import Foundation
@testable import NeoAudio
import NeoObjC
import Testing

private struct FakeStartError: Error {}

private final class FakeEngine: HostedEngine, @unchecked Sendable {
    let onChange: @Sendable () -> Void
    private(set) var stopped = false

    init(onChange: @escaping @Sendable () -> Void) { self.onChange = onChange }
    func stop() { stopped = true }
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
    private var _failuresLeft = 0
    /// The next builds that fail (a device VPIO refuses mid-switch).
    var failuresLeft: Int {
        get { locked { _failuresLeft } }
        set { locked { _failuresLeft = newValue } }
    }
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

    /// Called with the outcome count after each rebuild, inside onRebuilt
    /// (on the host's queue): what it asks of the host is queued before any
    /// retry that rebuild scheduled can run.
    var afterOutcome: (@Sendable (Int) -> Void)? {
        get { locked { _afterOutcome } }
        set { locked { _afterOutcome = newValue } }
    }
    private var _afterOutcome: (@Sendable (Int) -> Void)?

    func record(_ r: Result<FakeEngine, Error>) {
        let (n, hook) = locked {
            _outcomes.append(r)
            return (_outcomes.count, _afterOutcome)
        }
        hook?(n)
    }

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
            let fail: Bool = locked {
                guard _failuresLeft > 0 else { return false }
                _failuresLeft -= 1
                return true
            }
            if fail { throw FakeStartError() }
            let e = FakeEngine(onChange: onChange)
            locked { _engines.append(e) }
            return e
        }
    }

    func host(debounce: TimeInterval = 0.05, maxWait: TimeInterval = 1,
              retryDelays: [TimeInterval] = [0.05, 0.1, 0.2, 0.4]) -> EngineHost<FakeEngine> {
        EngineHost(label: "neo.audio.engine.test",
                   timing: .init(debounce: debounce, maxWait: maxWait, retryDelays: retryDelays), factory: factory(),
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
        p.signature = DeviceSignature(defaultInput: "77", defaultOutput: "77")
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
        p.signature = DeviceSignature(defaultInput: "1", defaultOutput: "2")
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        // Voice processing's private aggregate coming and going.
        for _ in 0..<3 { host.devicesChanged() }
        try await settle()
        #expect(host.rebuildCount == 0)
        // The default output moved to the earbuds.
        p.signature = DeviceSignature(defaultInput: "1", defaultOutput: "9")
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

    // Regression: after a failed rebuild nothing tried again until the next
    // device or settings change, so a device switch (VPIO refusing the
    // devices while they move: most rebuilds fail during one) could leave
    // the app with no engine, and no microphone. A failed rebuild is retried
    // with a backoff, and each attempt is reported.
    @Test func aFailedRebuildIsRetriedUntilAnEngineRuns() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        p.failuresLeft = 2
        host.request(immediate: true)
        try await eventually { p.outcomes.count >= 3 }
        let kinds = p.outcomes.map { if case .success = $0 { "ok" } else { "failed" } }
        #expect(kinds == ["failed", "failed", "ok"])
        #expect(host.withEngine { $0 != nil }, "no engine after the retries")
        try await settle()
        #expect(p.outcomes.count == 3, "attempts went on after a success")
    }

    @Test func aRebuildThatKeepsFailingGivesUpAfterTheLastRetry() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        p.failuresLeft = .max
        host.request(immediate: true)
        // The rebuild and four retries (0.05 + 0.1 + 0.2 + 0.4 s apart).
        try await eventually { p.outcomes.count >= 5 }
        try await settle(1)
        #expect(p.outcomes.count == 5)
        #expect(p.builds == 6) // the start, then five attempts
        #expect(host.withEngine { $0 == nil })
        // A new request starts over, and stop() cancels the retry it left:
        // stop() is called the moment that rebuild has failed and scheduled
        // its retry (0.05 s later), from onRebuilt, so it is not a race.
        p.afterOutcome = { n in if n == 6 { host.stop() } }
        host.request(immediate: true)
        try await eventually { p.outcomes.count >= 6 }
        try await settle(0.6)
        #expect(p.outcomes.count == 6, "a retry ran after stop()")
    }

    /// iOS interruption during a failing device switch: suspend() cancels the
    /// pending retry (nothing rebuilds while suspended), and resume() starts
    /// over with every retry available again.
    @Test func suspendCancelsAPendingRetryAndResumeStartsClean() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        p.failuresLeft = .max
        // The third attempt (two retries used) fails, then the call comes in.
        p.afterOutcome = { n in if n == 3 { host.suspend() } }
        host.request(immediate: true)
        try await eventually { p.outcomes.count >= 3 }
        try await settle(1) // longer than all the retries together (0.75 s)
        #expect(p.outcomes.count == 3, "a retry ran while suspended")
        #expect(host.isSuspended)
        #expect(!host.hasEngine)
        // The call ends: a fresh rebuild and all four retries again.
        p.afterOutcome = nil
        host.resume()
        try await eventually { p.outcomes.count >= 8 }
        try await settle(1)
        #expect(p.outcomes.count == 8, "resume did not get the full set of retries")
        host.stop()
    }

    /// iOS interruption (a phone call): the engine goes, notifications while
    /// it is away are ignored, and resume builds a new one.
    @Test func suspendTearsDownAndResumeBuildsAgain() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        let first = try #require(p.engines.first)
        host.suspend()
        try await eventually { host.isSuspended }
        #expect(first.stopped)
        #expect(!host.hasEngine)
        // The route moves and the old engine reports a change meanwhile.
        p.signature = DeviceSignature(defaultOutput: "receiver")
        host.devicesChanged()
        host.request()
        first.onChange()
        try await settle()
        #expect(host.rebuildCount == 0)
        host.resume()
        try await eventually { host.rebuildCount == 1 }
        #expect(!host.isSuspended)
        #expect(host.hasEngine)
        #expect(p.builds == 2)
    }

    /// iOS media-services reset while running: resume replaces the engine.
    @Test func resumeWhileRunningRebuildsOnce() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        host.resume()
        try await eventually { host.rebuildCount >= 1 }
        try await settle()
        #expect(host.rebuildCount == 1)
        #expect(p.engines.first?.stopped == true)
    }

    @Test func nothingResumesAfterStop() async throws {
        let p = Probe()
        let host = p.host()
        try host.start(config: EngineConfig()) { _ in }
        host.suspend()
        host.stop()
        host.resume()
        try await settle()
        #expect(host.rebuildCount == 0)
        #expect(!host.isSuspended)
        #expect(!host.hasEngine)
    }

    @Test func catchingObjCPassesSwiftErrorsAndValuesThrough() throws {
        struct Boom: Error {}
        #expect(try catchingObjC { 42 } == 42)
        #expect(throws: Boom.self) { try catchingObjC { throw Boom() } }
        #expect(throws: ObjCException.self) { try catchingObjC { NeoRaiseException("X", "y") } }
    }
}
