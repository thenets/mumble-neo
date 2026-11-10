// Per-speaker reorder stage, on the decode thread in front of the decoder.
// Frames can arrive late, twice, or out of order. This puts them back in
// sequence order before decoding (Opus decoding is stateful, so order
// matters) and turns gaps into explicit loss marks, which the decoder covers
// with FEC or Opus PLC.
//
// Sequence numbers (docs/protocol.md): u16, 10 ms units, a 20 ms frame adds
// 2, compared with RFC 1982 serial arithmetic.
//
// A faithful port of web/src/audio/reorder.ts (rules there);
// Tests/NeoAudioTests/ReorderTests.swift carries its test vectors. Time is
// passed in, in milliseconds.

public enum ReorderTuning {
    public static let holdMs: Double = 20
    public static let holdCount = 2
    public static let maxJumpFrames = 10
}

/// One received voice packet as the reorder stage sees it.
public struct VoicePacket: Sendable, Equatable {
    public var seq: UInt16
    /// Opus payload; may be empty on a terminator.
    public var payload: [UInt8]
    public var terminator: Bool

    public init(seq: UInt16, payload: [UInt8], terminator: Bool) {
        self.seq = seq
        self.payload = payload
        self.terminator = terminator
    }
}

public enum ReorderEvent: Equatable {
    case frame(seq: UInt16, payload: [UInt8])
    case lost(seq: UInt16)
    case end
    /// A new talk spurt starts with the next frame (decoder may reset).
    case spurt(seq: UInt16)
}

public struct ReorderStats: Sendable, Equatable {
    public var received = 0
    public var late = 0
    public var dup = 0
    public var lost = 0
    public var spurts = 0
}

/// RFC 1982 distance from a to b (b - a) as a signed 16-bit value.
@inline(__always)
public func seqDiff(_ a: UInt16, _ b: UInt16) -> Int {
    Int(Int16(bitPattern: b &- a))
}

public final class Reorder {
    private static let frameSeq: UInt16 = 2
    private static let maxJump = ReorderTuning.maxJumpFrames * 2
    /// Dedup memory, in sequence units (64 frames).
    private static let history = 128

    private struct Held {
        var pkt: VoicePacket
        var at: Double
    }

    public private(set) var stats = ReorderStats()
    private var active = false
    private var expected: UInt16 = 0
    /// Last terminator's sequence, while waiting for the next spurt.
    private var termSeq: Int = -1
    private var held: [Held] = []
    /// seq -> emitted, for dup detection (ring indexed by seq % history).
    private var seen = [Int32](repeating: -1, count: Reorder.history)
    private let emit: (ReorderEvent) -> Void

    public init(emit: @escaping (ReorderEvent) -> Void) {
        self.emit = emit
        held.reserveCapacity(8)
    }

    /// Forget everything (deafen, local mute, reconnect).
    public func reset() {
        active = false
        termSeq = -1
        held.removeAll(keepingCapacity: true)
        for i in seen.indices { seen[i] = -1 }
    }

    /// When poll() next has work to do, or nil.
    public func deadline() -> Double? {
        guard let first = held.first else { return nil }
        var at = first.at
        for h in held { at = min(at, h.at) }
        return at + ReorderTuning.holdMs
    }

    /// Release held packets whose hold time is up.
    public func poll(_ nowMs: Double) {
        while !held.isEmpty {
            let d = deadline()!
            if nowMs < d { return }
            let before = held.count
            releaseFirst()
            if held.count >= before { return }
        }
    }

    public func push(_ pkt: VoicePacket, _ nowMs: Double) {
        let seq = pkt.seq
        stats.received += 1
        if !active {
            if termSeq >= 0 {
                let d = seqDiff(UInt16(termSeq), seq)
                if d <= 0 && d >= -Self.maxJump {
                    // A straggler from the spurt that just ended, or the repeated terminator.
                    if wasSeen(seq) || d == 0 { stats.dup += 1 } else { stats.late += 1 }
                    return
                }
            }
            startSpurt(seq)
            deliver(pkt)
            return
        }
        let d = seqDiff(expected, seq)
        if d < -Self.maxJump || d > Self.maxJump {
            // The sender restarted its sequence (or we missed a terminator).
            flushHeld()
            startSpurt(seq)
            deliver(pkt)
            return
        }
        if d < 0 {
            if wasSeen(seq) { stats.dup += 1 } else { stats.late += 1 }
            return
        }
        if d == 0 {
            deliver(pkt)
            drain()
            return
        }
        // Ahead of expected: hold it (dropping a duplicate of a held packet).
        if held.contains(where: { $0.pkt.seq == seq }) {
            stats.dup += 1
            return
        }
        var i = held.count
        while i > 0 && seqDiff(held[i - 1].pkt.seq, seq) < 0 { i -= 1 }
        held.insert(Held(pkt: pkt, at: nowMs), at: i)
        if held.count >= ReorderTuning.holdCount { releaseFirst() }
        poll(nowMs)
    }

    private func startSpurt(_ seq: UInt16) {
        active = true
        termSeq = -1
        expected = seq
        held.removeAll(keepingCapacity: true)
        stats.spurts += 1
        emit(.spurt(seq: seq))
    }

    private func wasSeen(_ seq: UInt16) -> Bool {
        seen[Int(seq) % Self.history] == Int32(seq)
    }

    /// Emit a packet that is exactly the expected one.
    private func deliver(_ pkt: VoicePacket) {
        let seq = pkt.seq
        seen[Int(seq) % Self.history] = Int32(seq)
        if !pkt.payload.isEmpty { emit(.frame(seq: seq, payload: pkt.payload)) }
        if pkt.terminator {
            emit(.end)
            active = false
            termSeq = Int(seq)
            // Anything still held belongs after the terminator: it is a new
            // spurt that overtook it, so keep it for the next push to start from.
            let rest = held
            held.removeAll(keepingCapacity: true)
            for h in rest { push(h.pkt, h.at) }
            return
        }
        expected = seq &+ Self.frameSeq
    }

    /// Emit held packets that are now in order.
    private func drain() {
        while active, let first = held.first, first.pkt.seq == expected {
            held.removeFirst()
            deliver(first.pkt)
        }
    }

    /// Declare the gap before the oldest held packet lost and play on.
    private func releaseFirst() {
        guard let first = held.first, active else { return }
        while seqDiff(expected, first.pkt.seq) >= Int(Self.frameSeq) {
            emit(.lost(seq: expected))
            stats.lost += 1
            expected = expected &+ Self.frameSeq
        }
        // An odd gap (a sender with 10 ms frames) realigns on the held packet.
        expected = first.pkt.seq
        drain()
    }

    private func flushHeld() {
        while active && !held.isEmpty { releaseFirst() }
        held.removeAll(keepingCapacity: true)
    }
}
