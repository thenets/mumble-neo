// Where the audio engine lives: one serial queue builds, rebuilds and stops
// it, never the main thread.
//
// Connecting Bluetooth earbuds mid-call froze, then crashed, the app. Two
// things went wrong, both from rebuilding the engine on the main actor:
//
//   - A burst of change notifications (three HAL selectors, then
//     AVAudioEngineConfigurationChange from the engine, often twice) each
//     rebuilt the whole engine on the main thread, voice processing and all,
//     while CoreAudio was still reconfiguring the device. Each rebuild waits
//     on coreaudiod, and the engine's own notification thread sat blocked
//     until the main queue ran its observer.
//   - AVAudioEngine reports some failures by raising an Objective-C
//     exception (a format whose sample rate no longer matches the hardware's,
//     say). Raised inside a main-actor job, it unwound through the Swift
//     concurrency runtime, AppKit swallowed it, and the runtime's
//     current-executor record was left pointing at a dead stack frame: the
//     next MainActor.assumeIsolated on the main thread (the window's
//     occlusion observer) read garbage and crashed.
//
// So: change notifications only ask for a rebuild, from whatever thread they
// arrive on, without waiting; requests are debounced (a burst becomes one
// rebuild, a storm at most one per maxWait) and run one at a time on this
// host's queue; a notification from an engine that has since been replaced
// is ignored, and a device-list change rebuilds only when the devices the
// engine runs on changed. The engine is built inside catchingObjC, so an
// Objective-C exception becomes an error there and never unwinds further.
//
// Changing the input device crashed the app later (EXC_BAD_ACCESS in
// AVAudioIOUnit::IOUnitPropertyListener, on the voice-processing unit's own
// queue), a use-after-free inside Apple's frameworks: an AVAudioEngine with
// voice processing was destroyed soon after something made VPIO post a
// property change (a start, a property set, a stop, a device change), and
// the notification reached the AVAudioIOUnit being freed. A bare
// AVAudioEngine does it too. The rule, kept in AudioEngine (see its
// header), not here: such an engine is stopped at once but destroyed only
// after a grace period. That covers every path, the failed starts included
// (most rebuilds during a device switch fail: VPIO refuses the devices
// while they move).
//
// Because of those failures, a failed rebuild is retried after each of
// Timing.retryDelays (0.5, 1, 2, 4 s) in turn and then given up; any newer
// request, start() or stop() supersedes the retry, and each attempt goes to
// onRebuilt. Before, nothing tried again until the next change, and a device
// switch could leave the app with no engine (no microphone).
//
// On iOS the same path takes the audio session's notifications: a route
// change is a device change (signature: the route's port UIDs), an
// interruption suspends the engine and its end resumes it, a media-services
// reset builds a fresh one (AudioSystemEvent.action).

import Foundation
import NeoObjC

/// An Objective-C exception, caught (see catchingObjC).
public struct ObjCException: Error, CustomStringConvertible {
    public var name: String
    public var reason: String

    public var description: String { "\(name): \(reason)" }
}

/// Runs `body`; an Objective-C exception it raises comes back as a thrown
/// ObjCException instead of unwinding through Swift frames.
public func catchingObjC<T>(_ body: () throws -> T) throws -> T {
    var result: Result<T, Error>?
    if let e = NeoCatchException({ result = Result { try body() } }) {
        let ns = e as NSError
        throw ObjCException(name: ns.userInfo[NeoExceptionNameKey] as? String ?? "NSException",
                            reason: ns.localizedDescription)
    }
    return try result!.get()
}

/// What the host needs of an engine.
public protocol HostedEngine: AnyObject, Sendable {
    func stop()
}

extension AudioEngine: HostedEngine {}

public final class EngineHost<Engine: HostedEngine>: @unchecked Sendable {
    public struct Timing: Sendable {
        /// A request waits this long for more to arrive.
        public var debounce: TimeInterval = 0.3
        /// A storm of requests still rebuilds once this long after its first.
        public var maxWait: TimeInterval = 2
        /// A failed rebuild is tried again after each of these delays in
        /// turn, then given up until the next request.
        public var retryDelays: [TimeInterval] = [0.5, 1, 2, 4]

        public init(debounce: TimeInterval = 0.3, maxWait: TimeInterval = 2,
                    retryDelays: [TimeInterval] = [0.5, 1, 2, 4]) {
            self.debounce = debounce
            self.maxWait = maxWait
            self.retryDelays = retryDelays
        }
    }

    /// Builds and starts an engine for `config` (on the host's queue). Its
    /// configuration-change notification calls `onConfigurationChange`, from
    /// any thread.
    public typealias Factory = @Sendable (_ config: EngineConfig,
                                          _ onConfigurationChange: @escaping @Sendable () -> Void) throws -> Engine

    /// The queue everything engine-related runs on.
    public let queue: DispatchQueue
    private let timing: Timing
    private let factory: Factory
    private let signature: @Sendable (EngineConfig) -> DeviceSignature
    private let onRebuilt: @Sendable (Result<Engine, Error>) -> Void

    // Confined to `queue`.
    private var active = false
    /// Torn down by suspend(), waiting for resume().
    private var suspended = false
    private var config = EngineConfig()
    private var engine: Engine?
    private var generation = 0
    private var builtSignature: DeviceSignature?
    private var pending: DispatchWorkItem?
    private var firstRequest: UInt64?
    private var rebuilds = 0
    private var staleIgnored = 0
    /// Retries of the current failed rebuild so far (see retryDelays).
    private var retries = 0

    /// - Parameters:
    ///   - signature: what the engine runs on (DeviceSignature.current).
    ///   - onRebuilt: after each rebuild (not the first start), on the queue.
    public init(label: String = "neo.audio.engine", timing: Timing = Timing(), factory: @escaping Factory,
                signature: @escaping @Sendable (EngineConfig) -> DeviceSignature = DeviceSignature.current,
                onRebuilt: @escaping @Sendable (Result<Engine, Error>) -> Void = { _ in }) {
        queue = DispatchQueue(label: label, qos: .userInitiated)
        self.timing = timing
        self.factory = factory
        self.signature = signature
        self.onRebuilt = onRebuilt
    }

    // MARK: - lifecycle (not from the queue itself)

    /// Build and start the engine now, waiting for it (the first start, when
    /// the caller needs its result). Pending requests are dropped.
    public func start<R>(config: EngineConfig, _ read: (Engine) -> R) throws -> R {
        try queue.sync {
            cancelPending()
            teardown()
            self.config = config
            active = false
            suspended = false
            let e = try build()
            active = true
            return read(e)
        }
    }

    /// Stop the engine (asynchronously: the caller does not wait for
    /// CoreAudio). Requests after this are ignored until the next start.
    public func stop() {
        queue.async { [self] in
            active = false
            suspended = false
            cancelPending()
            teardown()
        }
    }

    /// Tear the engine down but keep the configuration (iOS: an
    /// interruption began, the system has stopped the I/O). Requests and
    /// notifications are ignored until resume() or the next start.
    public func suspend() {
        queue.async { [self] in
            guard active else { return }
            active = false
            suspended = true
            cancelPending()
            teardown()
        }
    }

    /// Build a fresh engine now: after suspend(), or, if running, in place
    /// of the current one (iOS: the media services were reset, and every
    /// engine object made before is dead). Nothing after stop().
    public func resume() {
        queue.async { [self] in
            if suspended {
                suspended = false
                active = true
            }
            schedule(delay: 0)
        }
    }

    /// Run `body` with the engine on the queue, waiting (manual rendering).
    public func withEngine<T>(_ body: (Engine?) throws -> T) rethrows -> T {
        try queue.sync { try body(engine) }
    }

    // MARK: - requests (any thread, never waits)

    /// Rebuild with `config` (nil: the current one): `immediate` skips the
    /// debounce (a setting the user changed), but requests already queued
    /// still coalesce into one rebuild.
    public func request(config: EngineConfig? = nil, immediate: Bool = false) {
        queue.async { [self] in
            if let config { self.config = config }
            schedule(delay: immediate ? 0 : timing.debounce)
        }
    }

    /// The device list or a default device changed: rebuild if what the
    /// engine runs on did.
    public func devicesChanged() {
        queue.async { [self] in
            guard active else { return }
            if signature(config) != builtSignature { schedule(delay: timing.debounce) }
        }
    }

    // MARK: - test hooks

    /// Rebuilds run so far (not counting start).
    public var rebuildCount: Int { queue.sync { rebuilds } }
    /// Configuration-change notifications ignored because their engine had
    /// been replaced or stopped.
    public var staleNotifications: Int { queue.sync { staleIgnored } }
    /// Suspended, waiting for resume().
    public var isSuspended: Bool { queue.sync { suspended } }
    /// An engine is built and running (not stopped, not suspended).
    public var hasEngine: Bool { queue.sync { engine != nil } }

    // MARK: - on the queue

    private func configurationChanged(generation g: Int) {
        queue.async { [self] in
            guard active, g == generation else {
                staleIgnored += 1
                return
            }
            schedule(delay: timing.debounce)
        }
    }

    private func schedule(delay: TimeInterval) {
        guard active else { return }
        retries = 0
        let now = DispatchTime.now().uptimeNanoseconds
        if firstRequest == nil { firstRequest = now }
        let waited = Double(now - firstRequest!) / 1e9
        let d = max(0, min(delay, timing.maxWait - waited))
        pending?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.rebuild() }
        pending = item
        queue.asyncAfter(deadline: .now() + d, execute: item)
    }

    private func cancelPending() {
        pending?.cancel()
        pending = nil
        firstRequest = nil
        retries = 0
    }

    /// The rebuild just failed: try again after the next delay, unless the
    /// retries are used up. Any request or stop() supersedes it.
    private func scheduleRetry() {
        guard active, retries < timing.retryDelays.count else { return }
        let d = timing.retryDelays[retries]
        retries += 1
        pending?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.rebuild() }
        pending = item
        queue.asyncAfter(deadline: .now() + d, execute: item)
    }

    private func rebuild() {
        pending = nil
        firstRequest = nil
        guard active else { return }
        teardown()
        rebuilds += 1
        let outcome = Result { try build() }
        // Before onRebuilt: a request it makes supersedes the retry.
        if case .success = outcome { retries = 0 } else { scheduleRetry() }
        onRebuilt(outcome)
    }

    private func build() throws -> Engine {
        generation += 1
        let g = generation
        builtSignature = nil
        let e = try catchingObjC {
            try factory(config) { [weak self] in self?.configurationChanged(generation: g) }
        }
        engine = e
        builtSignature = signature(config)
        return e
    }

    private func teardown() {
        generation += 1
        guard let e = engine else { return }
        engine = nil
        _ = try? catchingObjC { e.stop() }
    }
}
