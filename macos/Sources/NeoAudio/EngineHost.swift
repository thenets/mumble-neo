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
// queue), a use-after-free inside Apple's frameworks that our teardown order
// exposed: the replaced AVAudioEngine was deallocated right after
// engine.stop(), with voice processing still enabled, while the VPIO unit
// was still delivering a property-change notification whose refCon is the
// AVAudioIOUnit being destroyed. So: AudioEngine.stop() turns voice
// processing off while its engine is still alive, and a stopped engine is
// never released at once. teardown() retires it, held for
// Timing.retireGrace and then released on this queue, after a rebuild and
// after stop() alike; the next engine does not wait for it.

import CoreAudio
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

/// What an engine runs on, as far as device changes go: the system defaults
/// and the chosen devices (nil: not chosen, or not connected). A device-list
/// change that leaves this alone (voice processing's private aggregate coming
/// and going, an unrelated device) needs no rebuild.
public struct DeviceSignature: Sendable, Hashable {
    public var defaultInput: AudioDeviceID?
    public var defaultOutput: AudioDeviceID?
    public var input: AudioDeviceID?
    public var output: AudioDeviceID?

    public init(defaultInput: AudioDeviceID? = nil, defaultOutput: AudioDeviceID? = nil,
                input: AudioDeviceID? = nil, output: AudioDeviceID? = nil) {
        self.defaultInput = defaultInput
        self.defaultOutput = defaultOutput
        self.input = input
        self.output = output
    }

    /// Read from the HAL now.
    public static func current(for config: EngineConfig) -> DeviceSignature {
        let all = AudioDevices.all()
        func id(_ uid: String?) -> AudioDeviceID? { uid.flatMap { u in all.first { $0.uid == u }?.id } }
        return DeviceSignature(defaultInput: config.captureEnabled ? AudioDevices.defaultInput() : nil,
                               defaultOutput: AudioDevices.defaultOutput(),
                               input: config.captureEnabled ? id(config.inputUID) : nil, output: id(config.outputUID))
    }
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
        /// A stopped engine is kept alive this long before it is released,
        /// so a notification voice processing still has in flight for it
        /// lands on a live object (see the header).
        public var retireGrace: TimeInterval = 1.5

        public init(debounce: TimeInterval = 0.3, maxWait: TimeInterval = 2, retireGrace: TimeInterval = 1.5) {
            self.debounce = debounce
            self.maxWait = maxWait
            self.retireGrace = retireGrace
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
    private var config = EngineConfig()
    private var engine: Engine?
    private var generation = 0
    private var builtSignature: DeviceSignature?
    private var pending: DispatchWorkItem?
    private var firstRequest: UInt64?
    private var rebuilds = 0
    private var staleIgnored = 0
    /// Stopped engines held until their grace period ends (see retire).
    private var retired: [ObjectIdentifier: Engine] = [:]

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
            cancelPending()
            teardown()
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
    }

    private func rebuild() {
        pending = nil
        firstRequest = nil
        guard active else { return }
        teardown()
        rebuilds += 1
        do {
            onRebuilt(.success(try build()))
        } catch {
            onRebuilt(.failure(error))
        }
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
        retire(e)
    }

    /// Hold a stopped engine for timing.retireGrace, then release it on the
    /// queue: voice processing may still be delivering a property-change
    /// notification to it (see the header). Nothing waits for this; the next
    /// engine is built at once. Each rebuild retires at most one engine, and
    /// rebuilds are debounced, so only a few are ever held at a time.
    private func retire(_ e: Engine) {
        let id = ObjectIdentifier(e)
        retired[id] = e
        queue.asyncAfter(deadline: .now() + timing.retireGrace) { [self] in
            retired[id] = nil
        }
    }
}
