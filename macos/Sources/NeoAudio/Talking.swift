// Who is talking. Three pieces, one per thread:
//
//   TalkingTracker (decode thread): the web engine's talkOn/talkOff
//     (web/src/engine/core.ts): a frame lights the speaker in its context,
//     a terminator or 250 ms without frames puts it out, and a straggler
//     that arrives after its spurt's terminator does not light it again.
//   TalkingBoard (decode thread -> main): an atomic 64-bit bitmap over the
//     mixer slots plus each slot's session and context, so the main actor
//     samples it every 50 ms without a lock.
//   TalkingStore (main actor): a port of web/src/state/talking.ts: set()
//     reports a real edge only (a context change is an edge too), and
//     subscribers hear only their own session.

import Synchronization

public enum TalkingTuning {
    /// Talking goes out after this long without a frame (core.ts talkTimeoutMs).
    public static let timeoutMs: Double = 250
    /// Frames this soon after a terminator, and behind it, are stragglers.
    public static let stragglerMs: Double = 1000
}

/// Serial "a is before b" on u16 sequence numbers.
@inline(__always)
func seqBefore(_ a: UInt16, _ b: UInt16) -> Bool { seqDiff(b, a) < 0 }

public final class TalkingTracker {
    public struct Edge: Equatable, Sendable {
        public var session: UInt32
        public var on: Bool
        public var context: VoiceContext
    }

    private var talking: [UInt32: (ctx: VoiceContext, last: Double)] = [:]
    private var spurtEnd: [UInt32: (seq: UInt16, at: Double)] = [:]
    private let timeoutMs: Double
    private let emit: (Edge) -> Void

    public init(timeoutMs: Double = TalkingTuning.timeoutMs, emit: @escaping (Edge) -> Void) {
        self.timeoutMs = timeoutMs
        self.emit = emit
    }

    /// A frame from session (already filtered for deafen and local mute).
    public func frame(session: UInt32, context: VoiceContext, seq: UInt16, terminator: Bool, now: Double) {
        let end = spurtEnd[session]
        if terminator {
            spurtEnd[session] = (seq, now)
            off(session)
        } else if end == nil || !seqBefore(seq, end!.seq) || now - end!.at > TalkingTuning.stragglerMs {
            spurtEnd[session] = nil
            on(session, context, now)
        }
    }

    /// Put out speakers silent for longer than the timeout.
    public func tick(now: Double) {
        for (s, t) in talking where now - t.last >= timeoutMs { off(s) }
    }

    public func off(_ session: UInt32) {
        guard let cur = talking.removeValue(forKey: session) else { return }
        emit(Edge(session: session, on: false, context: cur.ctx))
    }

    /// Everyone off (deafen, stop).
    public func clear() {
        for s in Array(talking.keys) { off(s) }
    }

    /// The session left: forget it entirely.
    public func remove(_ session: UInt32) {
        off(session)
        spurtEnd[session] = nil
    }

    public func isTalking(_ session: UInt32) -> Bool { talking[session] != nil }
    public func context(_ session: UInt32) -> VoiceContext? { talking[session]?.ctx }

    private func on(_ session: UInt32, _ ctx: VoiceContext, _ now: Double) {
        let cur = talking[session]
        talking[session] = (ctx, now)
        if cur == nil || cur!.ctx != ctx { emit(Edge(session: session, on: true, context: ctx)) }
    }
}

/// Talking state per mixer slot, written by the decode thread and sampled by
/// the main actor without locks.
public final class TalkingBoard: @unchecked Sendable {
    private let bits = Atomic<UInt64>(0)
    private let slots: Int
    private let sessions: UnsafeMutablePointer<Atomic<UInt32>>
    private let contexts: UnsafeMutablePointer<Atomic<UInt32>>

    public init(slots: Int = MixerTuning.slots) {
        precondition(slots <= 64)
        self.slots = slots
        sessions = .allocate(capacity: slots)
        contexts = .allocate(capacity: slots)
        for i in 0..<slots {
            (sessions + i).initialize(to: Atomic(0))
            (contexts + i).initialize(to: Atomic(0))
        }
    }

    deinit {
        sessions.deinitialize(count: slots)
        sessions.deallocate()
        contexts.deinitialize(count: slots)
        contexts.deallocate()
    }

    /// Decode thread: slot now holds session, talking (or not) in ctx.
    public func set(slot: Int, session: UInt32, talking: Bool, context: VoiceContext) {
        sessions[slot].store(session, ordering: .relaxed)
        contexts[slot].store(UInt32(context.rawValue), ordering: .relaxed)
        if talking { bits.bitwiseOr(1 << UInt64(slot), ordering: .releasing) }
        else { bits.bitwiseAnd(~(1 << UInt64(slot)), ordering: .releasing) }
    }

    public func clearAll() { bits.store(0, ordering: .releasing) }

    /// Main actor: everyone talking now, with their context.
    public func snapshot() -> [UInt32: VoiceContext] {
        var b = bits.load(ordering: .acquiring)
        var out: [UInt32: VoiceContext] = [:]
        while b != 0 {
            let slot = b.trailingZeroBitCount
            b &= b - 1
            out[sessions[slot].load(ordering: .relaxed)] = VoiceContext(wire: UInt8(truncatingIfNeeded: contexts[slot].load(ordering: .relaxed)))
        }
        return out
    }
}

/// Port of web/src/state/talking.ts: who is talking, with listeners that fire
/// only on a real edge and only for their own session.
@MainActor
public final class TalkingStore {
    public typealias Listener = () -> Void

    private var on: [UInt32: VoiceContext] = [:]
    private var bySession: [UInt32: [Int: Listener]] = [:]
    private var any: [Int: Listener] = [:]
    private var nextId = 0
    public private(set) var all: [UInt32: VoiceContext] = [:]

    public init() {}

    /// Returns whether anything changed.
    @discardableResult
    public func set(_ session: UInt32, talking: Bool, context: VoiceContext = .normal) -> Bool {
        let prev = on[session]
        if talking ? prev == context : prev == nil { return false }
        if talking { on[session] = context } else { on[session] = nil }
        changed([session])
        return true
    }

    /// Apply a whole snapshot (TalkingBoard.snapshot()); returns the edges.
    @discardableResult
    public func apply(_ snapshot: [UInt32: VoiceContext]) -> [TalkingTracker.Edge] {
        var edges: [TalkingTracker.Edge] = []
        for (s, ctx) in on where snapshot[s] == nil { edges.append(.init(session: s, on: false, context: ctx)) }
        for (s, ctx) in snapshot where on[s] != ctx { edges.append(.init(session: s, on: true, context: ctx)) }
        if edges.isEmpty { return [] }
        on = snapshot
        changed(edges.map(\.session))
        return edges
    }

    public func clear() {
        if on.isEmpty { return }
        let sessions = Array(on.keys)
        on.removeAll()
        changed(sessions)
    }

    public func get(_ session: UInt32) -> VoiceContext? { on[session] }

    /// Returns an unsubscribe closure.
    public func subscribe(_ session: UInt32, _ f: @escaping Listener) -> () -> Void {
        let id = nextId
        nextId += 1
        bySession[session, default: [:]][id] = f
        return { [weak self] in
            self?.bySession[session]?[id] = nil
            if self?.bySession[session]?.isEmpty == true { self?.bySession[session] = nil }
        }
    }

    public func subscribeAll(_ f: @escaping Listener) -> () -> Void {
        let id = nextId
        nextId += 1
        any[id] = f
        return { [weak self] in self?.any[id] = nil }
    }

    private func changed(_ sessions: [UInt32]) {
        all = on
        for s in sessions { for f in (bySession[s] ?? [:]).sorted(by: { $0.key < $1.key }).map(\.value) { f() } }
        for f in any.sorted(by: { $0.key < $1.key }).map(\.value) { f() }
    }
}
