import Foundation

/// Timers for FakeEngine: real ones in the app, a manual clock in tests.
@MainActor
public protocol FakeScheduler: AnyObject {
    /// Run f after ms milliseconds; returns a handle for cancel.
    @discardableResult
    func after(_ ms: Double, _ f: @escaping @MainActor () -> Void) -> Int
    func cancel(_ handle: Int)
    /// Ms since the epoch.
    func now() -> Double
}

/// Real time on the main actor.
@MainActor
public final class MainScheduler: FakeScheduler {
    private var tasks: [Int: Task<Void, Never>] = [:]
    private var next = 0

    public init() {}

    @discardableResult
    public func after(_ ms: Double, _ f: @escaping @MainActor () -> Void) -> Int {
        let id = next
        next += 1
        tasks[id] = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(max(0, ms)))
            guard !Task.isCancelled, let self, self.tasks.removeValue(forKey: id) != nil else { return }
            f()
        }
        return id
    }

    public func cancel(_ handle: Int) {
        tasks.removeValue(forKey: handle)?.cancel()
    }

    public func now() -> Double { Date().timeIntervalSince1970 * 1000 }
}

/// A clock that only moves when told to (tests).
@MainActor
public final class ManualScheduler: FakeScheduler {
    private struct Timer {
        let due: Double
        let seq: Int
        let f: @MainActor () -> Void
    }
    private var timers: [Int: Timer] = [:]
    private var next = 0
    public private(set) var time: Double

    public init(start: Double = 1_800_000_000_000) { time = start }

    @discardableResult
    public func after(_ ms: Double, _ f: @escaping @MainActor () -> Void) -> Int {
        let id = next
        next += 1
        timers[id] = Timer(due: time + max(0, ms), seq: id, f: f)
        return id
    }

    public func cancel(_ handle: Int) { timers[handle] = nil }

    public func now() -> Double { time }

    /// Move the clock forward, running every timer that falls due, in order.
    public func advance(_ ms: Double) {
        let end = time + ms
        while let (id, t) = timers.filter({ $0.value.due <= end }).min(by: { ($0.value.due, $0.value.seq) < ($1.value.due, $1.value.seq) }) {
            timers[id] = nil
            time = max(time, t.due)
            t.f()
        }
        time = end
    }

    public var pending: Int { timers.count }
}
