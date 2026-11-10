// Real-time primitives: what the Core Audio threads (the AVAudioSinkNode
// capture block and the AVAudioSourceNode mixer block) are allowed to touch.
//
// THE RULES (audit everything reachable from CaptureSink.write and
// MixerCore.render against them):
//   - no allocation, no ARC traffic: only trivial structs of raw pointers
//     (SPSCRing, AtomicFloatRef, MixerCore, CaptureSink), never a class
//     reference, String, Array or escaping closure (the non-escaping
//     per-sample closures of SPSCRing.write(count:) live on the stack);
//   - no locks, no Dispatch, no logging, no Objective-C messaging, no
//     converters, no calls into Go (libneo);
//   - only loads/stores on Synchronization atomics (wait-free) and plain
//     memory owned by exactly one thread.
// The storage behind these structs is owned by classes on the main/worker
// side (SPSCRingStorage, MixerStorage), which outlive every engine that uses
// them: AudioEngine stops before they are released.

import Synchronization

// MARK: - SPSC ring

/// A lock-free single-producer single-consumer ring of Float samples. A
/// trivial struct of pointers into storage owned by SPSCRingStorage, so the
/// real-time side can hold and copy it without ARC.
///
/// Indices grow monotonically (Int, never wraps in practice); the producer
/// owns `write`, the consumer `read`. Release on publish, acquire on observe.
public struct SPSCRing: @unchecked Sendable {
    let buf: UnsafeMutablePointer<Float>
    let mask: Int
    let writeIndex: UnsafeMutablePointer<Atomic<Int>>
    let readIndex: UnsafeMutablePointer<Atomic<Int>>

    public var capacity: Int { mask + 1 }

    /// Samples the consumer can read now.
    @inline(__always)
    public func availableToRead() -> Int {
        writeIndex.pointee.load(ordering: .acquiring) - readIndex.pointee.load(ordering: .relaxed)
    }

    /// Room the producer has now.
    @inline(__always)
    public func availableToWrite() -> Int {
        capacity - (writeIndex.pointee.load(ordering: .relaxed) - readIndex.pointee.load(ordering: .acquiring))
    }

    /// Producer: copy up to n samples in; returns how many fit.
    @discardableResult
    @inline(__always)
    public func write(_ src: UnsafePointer<Float>, _ n: Int) -> Int {
        let w = writeIndex.pointee.load(ordering: .relaxed)
        let r = readIndex.pointee.load(ordering: .acquiring)
        let room = capacity - (w - r)
        let m = min(n, room)
        if m <= 0 { return 0 }
        let start = w & mask
        let first = min(m, capacity - start)
        (buf + start).update(from: src, count: first)
        if m > first { buf.update(from: src + first, count: m - first) }
        writeIndex.pointee.store(w + m, ordering: .releasing)
        return m
    }

    /// Producer: write n zeros (or as many as fit).
    @discardableResult
    @inline(__always)
    public func writeZeros(_ n: Int) -> Int {
        let w = writeIndex.pointee.load(ordering: .relaxed)
        let r = readIndex.pointee.load(ordering: .acquiring)
        let m = min(n, capacity - (w - r))
        if m <= 0 { return 0 }
        let start = w & mask
        let first = min(m, capacity - start)
        (buf + start).update(repeating: 0, count: first)
        if m > first { buf.update(repeating: 0, count: m - first) }
        writeIndex.pointee.store(w + m, ordering: .releasing)
        return m
    }

    /// Producer: write one sample at a time, publishing once (used by the
    /// capture sink to downmix straight into the ring). Returns the count written.
    @inline(__always)
    public func write(count n: Int, _ sample: (Int) -> Float) -> Int {
        let w = writeIndex.pointee.load(ordering: .relaxed)
        let r = readIndex.pointee.load(ordering: .acquiring)
        let m = min(n, capacity - (w - r))
        if m <= 0 { return 0 }
        for i in 0..<m { buf[(w + i) & mask] = sample(i) }
        writeIndex.pointee.store(w + m, ordering: .releasing)
        return m
    }

    /// Consumer: copy up to n samples out; returns how many there were.
    @discardableResult
    @inline(__always)
    public func read(_ dst: UnsafeMutablePointer<Float>, _ n: Int) -> Int {
        let r = readIndex.pointee.load(ordering: .relaxed)
        let w = writeIndex.pointee.load(ordering: .acquiring)
        let m = min(n, w - r)
        if m <= 0 { return 0 }
        let start = r & mask
        let first = min(m, capacity - start)
        dst.update(from: buf + start, count: first)
        if m > first { (dst + first).update(from: buf, count: m - first) }
        readIndex.pointee.store(r + m, ordering: .releasing)
        return m
    }

    /// Consumer: drop up to n samples.
    @discardableResult
    @inline(__always)
    public func skip(_ n: Int) -> Int {
        let r = readIndex.pointee.load(ordering: .relaxed)
        let w = writeIndex.pointee.load(ordering: .acquiring)
        let m = min(n, w - r)
        if m <= 0 { return 0 }
        readIndex.pointee.store(r + m, ordering: .releasing)
        return m
    }
}

/// Owns an SPSCRing's memory. Keep it alive for as long as any thread may
/// use `ring`.
public final class SPSCRingStorage: @unchecked Sendable {
    public let ring: SPSCRing

    /// capacity is rounded up to a power of two.
    public init(capacity: Int) {
        var cap = 1
        while cap < capacity { cap <<= 1 }
        let buf = UnsafeMutablePointer<Float>.allocate(capacity: cap)
        buf.initialize(repeating: 0, count: cap)
        let w = UnsafeMutablePointer<Atomic<Int>>.allocate(capacity: 1)
        w.initialize(to: Atomic(0))
        let r = UnsafeMutablePointer<Atomic<Int>>.allocate(capacity: 1)
        r.initialize(to: Atomic(0))
        ring = SPSCRing(buf: buf, mask: cap - 1, writeIndex: w, readIndex: r)
    }

    deinit {
        ring.buf.deallocate()
        ring.writeIndex.deinitialize(count: 1)
        ring.writeIndex.deallocate()
        ring.readIndex.deinitialize(count: 1)
        ring.readIndex.deallocate()
    }
}

// MARK: - atomic scalars in raw memory

/// A Float in an Atomic<UInt32>, reachable from a real-time thread.
public struct AtomicFloatRef: @unchecked Sendable {
    let p: UnsafeMutablePointer<Atomic<UInt32>>

    @inline(__always) public func load() -> Float { Float(bitPattern: p.pointee.load(ordering: .relaxed)) }
    @inline(__always) public func store(_ v: Float) { p.pointee.store(v.bitPattern, ordering: .relaxed) }

    static func allocate(_ count: Int, initial: Float) -> UnsafeMutablePointer<Atomic<UInt32>> {
        let p = UnsafeMutablePointer<Atomic<UInt32>>.allocate(capacity: count)
        for i in 0..<count { (p + i).initialize(to: Atomic(initial.bitPattern)) }
        return p
    }

    static func free(_ p: UnsafeMutablePointer<Atomic<UInt32>>, _ count: Int) {
        p.deinitialize(count: count)
        p.deallocate()
    }
}

/// A Float shared between non-real-time threads (levels written by the TX
/// thread, read by the main actor's 20 Hz poll).
public final class AtomicFloat: Sendable {
    private let bits: Atomic<UInt32>
    public init(_ v: Float = 0) { bits = Atomic(v.bitPattern) }
    public func load() -> Float { Float(bitPattern: bits.load(ordering: .relaxed)) }
    public func store(_ v: Float) { bits.store(v.bitPattern, ordering: .relaxed) }
}

/// Monotonic time in nanoseconds (CLOCK_UPTIME_RAW, the clock libneo stamps
/// recv_mono_ns with). Not for real-time threads.
@inline(__always)
public func monoNanos() -> UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }

@inline(__always)
public func monoMillis() -> Double { Double(monoNanos()) / 1_000_000 }

#if canImport(Darwin)
import Darwin
#endif
