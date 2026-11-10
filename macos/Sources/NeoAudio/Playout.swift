// PlayoutBuffer: the adaptive jitter buffer behind each speaker. The decode
// thread pushes decoded 20 ms frames in sequence order (Reorder has put them
// in order; lost frames were concealed by Opus) and renders a steady sample
// stream at the output rate into the speaker's mixer slot.
//
// States
//   idle       nothing to play; output silence.
//   buffering  collecting frames until the queue reaches the target delay.
//   playing    consuming one frame per 20 ms.
//   draining   the spurt ended (terminator): play out what is queued, no PLC.
//
// Target delay: RFC 3550 interarrival jitter J (EWMA, gain 1/16) of arrival
// time versus sequence time. target = clamp(20 + 3J + boost, min, max)
// rounded up to whole frames; every underrun adds 20 ms to boost, and 10 s
// without one takes 10 ms back.
//
// Underrun: concealment (PLC.swift) covers up to 60 ms, then silence, while
// the buffer refills; the first real frame is crossfaded in over 2.5 ms. A gap
// of more than a second with no terminator ends the spurt.
//
// Clock drift: a fractional linear resampler consumes input at
// 48000/outputRate x adj, where adj is 1.005 or 0.995 when the lowest queue
// level over the last second sits clearly above or below where it should be.
// Bursts that push the queue past 2x target are trimmed by dropping the
// lowest-energy queued frames, crossfading across the splice.
//
// A faithful port of web/src/audio/playout.ts, mono only (voice; the web's
// stereo mode is for screen share audio, a later milestone).
// Tests/NeoAudioTests/PlayoutTests.swift carries its test vectors.
// Allocation-free after init.

import Foundation

public enum PlayoutState: String, Sendable {
    case idle, buffering, playing, draining
}

public struct PlayoutStats: Sendable, Equatable {
    public var state: PlayoutState = .idle
    /// Audio queued ahead of the play head, ms.
    public var bufferedMs: Double = 0
    public var targetMs: Double = PlayoutTuning.defaultMinMs
    /// RFC 3550 interarrival jitter estimate, ms.
    public var jitterMs: Double = 0
    public var underruns = 0
    /// Audio produced by concealment or gap silence, ms (cumulative).
    public var concealedMs: Double = 0
    /// Frames dropped as late or duplicate.
    public var late = 0
    /// Frames dropped to cut excess delay.
    public var dropped = 0
    /// Real frames played.
    public var framesPlayed = 0
    /// Current drift adjustment (1, 1.005 or 0.995).
    public var adjust: Double = 1
}

public enum PlayoutTuning {
    public static let frameSamples = 960
    public static let sampleRate = 48_000.0
    public static let frameMs = 20.0
    public static let defaultMinMs = 40.0
    public static let defaultMaxMs = 300.0
    /// Each underrun raises the target by this much...
    public static let underrunBoostMs = 20.0
    /// ...and this much of the boost is taken back per decayAfterMs without one.
    public static let boostDecayMs = 10.0
    public static let decayAfterMs = 10_000.0
    /// A mid-spurt gap longer than this with no terminator ends the spurt.
    public static let gapGiveUpMs = 1000.0
    /// Drift adjustment applied while the queue is off its setpoint.
    public static let driftAdjust = 0.005
}

public final class PlayoutBuffer {
    private typealias T = PlayoutTuning
    private static let pool = 64
    private static let xfade = 120 // 2.5 ms
    /// Sequence gaps of up to this many frames are filled with lost marks.
    private static let maxGapFrames = 10
    private static let kindPcm: UInt8 = 1
    private static let kindLost: UInt8 = 2
    private enum Segment { case silence, real, conceal }

    private var outputRate: Double
    private var minMs: Double = T.defaultMinMs
    private var maxMs: Double = T.defaultMaxMs

    // Frame pool and queue (ring of pool slot indices, oldest first).
    private let frames: UnsafeMutablePointer<Float> // pool * frameSamples
    private let kind: UnsafeMutablePointer<UInt8>
    private let energy: UnsafeMutablePointer<Float>
    private let ring: UnsafeMutablePointer<Int32>
    private var head = 0
    private var count = 0
    private let free: UnsafeMutablePointer<Int32>
    private var freeCount = 0

    // The 20 ms segment being played.
    private var cur: UnsafeMutablePointer<Float>
    private var curSlot = -1
    private var curKind = Segment.silence
    private var curPos = T.frameSamples
    private let scratch: UnsafeMutablePointer<Float>
    private let zeros: UnsafeMutablePointer<Float>

    private let plc = Concealer()
    private var resampler = PullResampler(step: 1)

    private var st = PlayoutState.idle
    private var ended = false
    private var now = 0.0

    private var lastSeq: UInt16 = 0
    private var seqValid = false

    private var jitter = 0.0
    private var prevArrival = 0.0
    private var prevSeq: UInt16 = 0
    private var jitterValid = false

    private var boost = 0.0
    private var inUnderrun = false
    private var underrunAt = 0.0
    private var cleanSince = 0.0

    private var adj = 1.0
    private var winMin = Double.infinity
    private var winSamples = 0

    private var s = PlayoutStats()

    public init(outputRate: Double, minMs: Double = PlayoutTuning.defaultMinMs, maxMs: Double = PlayoutTuning.defaultMaxMs) {
        let n = T.frameSamples
        frames = .allocate(capacity: Self.pool * n)
        frames.initialize(repeating: 0, count: Self.pool * n)
        kind = .allocate(capacity: Self.pool)
        kind.initialize(repeating: 0, count: Self.pool)
        energy = .allocate(capacity: Self.pool)
        energy.initialize(repeating: 0, count: Self.pool)
        ring = .allocate(capacity: Self.pool)
        ring.initialize(repeating: 0, count: Self.pool)
        free = .allocate(capacity: Self.pool)
        for i in 0..<Self.pool { (free + i).initialize(to: Int32(Self.pool - 1 - i)) }
        freeCount = Self.pool
        scratch = .allocate(capacity: n)
        scratch.initialize(repeating: 0, count: n)
        zeros = .allocate(capacity: n)
        zeros.initialize(repeating: 0, count: n)
        cur = zeros
        self.outputRate = outputRate
        configure(minMs: minMs, maxMs: maxMs)
    }

    deinit {
        frames.deallocate()
        kind.deallocate()
        energy.deallocate()
        ring.deallocate()
        free.deallocate()
        scratch.deallocate()
        zeros.deallocate()
    }

    /// Bounds of the target delay, ms.
    public func configure(minMs: Double, maxMs: Double) {
        let lo = max(T.frameMs, (minMs / T.frameMs).rounded(.up) * T.frameMs)
        let hi = max(lo, (maxMs / T.frameMs).rounded(.down) * T.frameMs)
        self.minMs = lo
        self.maxMs = hi
    }

    /// The output device's rate changed (engine rebuilt).
    public func setOutputRate(_ rate: Double) { outputRate = rate }

    public var state: PlayoutState { st }

    /// Nothing to play and nothing playing: rendering would only give zeros.
    public var isSilent: Bool { st == .idle && curKind == .silence }

    /// Current target delay, ms (a whole number of frames).
    public var targetMs: Double {
        let base = T.frameMs + 3 * jitter + boost
        let t = (base / T.frameMs - 1e-9).rounded(.up) * T.frameMs
        return min(maxMs, max(minMs, t))
    }

    /// Audio queued ahead of the play head, ms.
    public var bufferedMs: Double {
        var samples = count * T.frameSamples
        if curKind != .silence { samples += T.frameSamples - curPos }
        return Double(samples) * 1000 / T.sampleRate
    }

    /// Decoded audio (960 mono samples) for sequence `seq` arrived at nowMs.
    public func pushPcm(_ seq: UInt16, _ pcm: UnsafePointer<Float>, count n: Int, _ nowMs: Double) {
        if !accept(seq, nowMs) { return }
        updateJitter(seq, nowMs)
        let slot = alloc()
        let frame = frames + slot * T.frameSamples
        let size = T.frameSamples
        let m = min(n, size)
        var e: Float = 0
        for i in 0..<m {
            let v = pcm[i]
            frame[i] = v
            e += v * v
        }
        if m < size { (frame + m).update(repeating: 0, count: size - m) }
        kind[slot] = Self.kindPcm
        energy[slot] = e / Float(size)
        enqueue(slot)
        trim()
    }

    public func pushPcm(_ seq: UInt16, _ pcm: [Float], _ nowMs: Double) {
        pcm.withUnsafeBufferPointer { pushPcm(seq, $0.baseAddress!, count: $0.count, nowMs) }
    }

    /// Sequence `seq` is known lost: queue a concealment slot.
    public func pushLost(_ seq: UInt16, _ nowMs: Double) {
        if st == .idle { return } // nothing to conceal against
        if !accept(seq, nowMs) { return }
        queueLost()
        trim()
    }

    /// The talk spurt ended (terminator).
    public func end() {
        ended = true
        seqValid = false
        jitterValid = false
        if st == .playing { st = .draining }
        else if st == .buffering && count == 0 { goIdle() }
    }

    /// Drop all buffered audio. Jitter and target history are kept.
    public func reset() {
        while count > 0 { release(dequeue()) }
        if curSlot >= 0 { release(curSlot) }
        curSlot = -1
        goIdle()
    }

    /// Render n samples at the output rate into out[0..<n).
    public func render(_ out: UnsafeMutablePointer<Float>, _ n: Int, _ nowMs: Double) {
        now = nowMs
        if isSilent {
            out.update(repeating: 0, count: n)
            return
        }
        // While buffering, start as soon as the queue is ready instead of at the
        // end of the current 20 ms of silence or concealment.
        if st == .buffering && curKind != .real && ready() { curPos = T.frameSamples }
        resampler.step = (T.sampleRate / outputRate) * adj
        resampler.read(out, n) { self.next() }
        control(n, nowMs)
    }

    public func render(_ out: inout [Float], _ n: Int, _ nowMs: Double) {
        out.withUnsafeMutableBufferPointer { render($0.baseAddress!, n, nowMs) }
    }

    /// Current statistics.
    public func stats() -> PlayoutStats {
        s.state = st
        s.bufferedMs = bufferedMs
        s.targetMs = targetMs
        s.jitterMs = jitter
        s.adjust = adj
        return s
    }

    // MARK: - sample source (pulled by the resampler at 48 kHz)

    @inline(__always)
    private func next() -> Float {
        if curPos >= T.frameSamples { advance() }
        let v = cur[curPos]
        curPos += 1
        return v
    }

    // MARK: - internals

    private func accept(_ seq: UInt16, _ nowMs: Double) -> Bool {
        if st == .idle {
            st = .buffering
            ended = false
            seqValid = false
            plc.reset()
            resetWindow()
        } else if ended {
            // A new spurt after a terminator.
            ended = false
            seqValid = false
            if st == .draining { st = .playing }
        }
        if seqValid {
            let d = seqDiff(lastSeq, seq)
            // Within maxGapFrames either way: the same timeline. Further off,
            // the sender restarted its sequence: just carry on.
            if d <= 0 && d >= -2 * Self.maxGapFrames {
                s.late += 1
                return false
            }
            let gap = Int((Double(d) / 2).rounded(.toNearestOrAwayFromZero)) - 1
            if d > 0 && gap > 0 && gap <= Self.maxGapFrames { for _ in 0..<gap { queueLost() } }
        }
        lastSeq = seq
        seqValid = true
        now = nowMs
        return true
    }

    private func updateJitter(_ seq: UInt16, _ nowMs: Double) {
        if jitterValid {
            let dseq = seqDiff(prevSeq, seq)
            if dseq > 0 && dseq <= 2 * Self.maxGapFrames {
                let d = nowMs - prevArrival - Double(dseq) * T.frameMs / 2
                jitter += (abs(d) - jitter) / 16
            }
        }
        prevArrival = nowMs
        prevSeq = seq
        jitterValid = true
    }

    private func queueLost() {
        let slot = alloc()
        kind[slot] = Self.kindLost
        energy[slot] = -1
        enqueue(slot)
    }

    private func alloc() -> Int {
        if freeCount == 0 { dropLowest(any: true) }
        freeCount -= 1
        return Int(free[freeCount])
    }

    private func release(_ slot: Int) {
        free[freeCount] = Int32(slot)
        freeCount += 1
    }

    private func enqueue(_ slot: Int) {
        ring[(head + count) % Self.pool] = Int32(slot)
        count += 1
    }

    private func dequeue() -> Int {
        let slot = Int(ring[head])
        head = (head + 1) % Self.pool
        count -= 1
        return slot
    }

    /// Cut excess delay after a burst.
    private func trim() {
        let limit = 2 * targetMs
        while count > 1 && bufferedMs > limit { dropLowest(any: false) }
    }

    /// Drop the lowest-energy queued frame that has a successor (lost marks
    /// score -1, so they go first), crossfading the successor's start from the
    /// dropped frame's start. `any` also allows the newest frame.
    private func dropLowest(any: Bool) {
        let last = any ? count : count - 1
        if last <= 0 { return }
        var best = 0
        var bestE = Float.infinity
        for i in 0..<last {
            let e = energy[Int(ring[(head + i) % Self.pool])]
            if e < bestE {
                bestE = e
                best = i
            }
        }
        let slot = Int(ring[(head + best) % Self.pool])
        if best + 1 < count {
            let nextSlot = Int(ring[(head + best + 1) % Self.pool])
            if kind[slot] == Self.kindPcm && kind[nextSlot] == Self.kindPcm {
                let from = frames + slot * T.frameSamples
                let to = frames + nextSlot * T.frameSamples
                for i in 0..<Self.xfade {
                    let w = Float(i + 1) / Float(Self.xfade + 1)
                    to[i] = to[i] * w + from[i] * (1 - w)
                }
            }
        }
        var i = best
        while i < count - 1 {
            ring[(head + i) % Self.pool] = ring[(head + i + 1) % Self.pool]
            i += 1
        }
        count -= 1
        release(slot)
        s.dropped += 1
        resetWindow()
    }

    /// Enough is queued to start (or resume) playing.
    private func ready() -> Bool {
        count > 0 && (Double(count) * T.frameMs >= targetMs || ended)
    }

    /// Pick the next 20 ms segment. Called when the current one is used up.
    private func advance() {
        if curSlot >= 0 {
            release(curSlot)
            curSlot = -1
        }
        curPos = 0
        switch st {
        case .idle:
            setSilence()
        case .buffering:
            if ready() {
                if inUnderrun {
                    inUnderrun = false
                    s.underruns += 1
                    boost = min(maxMs, boost + T.underrunBoostMs)
                    cleanSince = now
                }
                st = ended ? .draining : .playing
                resetWindow()
                take()
                return
            }
            if inUnderrun && now - underrunAt > T.gapGiveUpMs {
                // The sender stopped without a terminator reaching us.
                inUnderrun = false
                if count > 0 {
                    ended = true
                    st = .draining
                    take()
                } else {
                    goIdle()
                }
                return
            }
            if inUnderrun { conceal() } else { setSilence() }
        case .playing, .draining:
            if count > 0 {
                take()
                return
            }
            if ended {
                goIdle()
                return
            }
            inUnderrun = true
            underrunAt = now
            st = .buffering
            conceal()
        }
    }

    /// Play the head of the queue.
    private func take() {
        let slot = dequeue()
        if kind[slot] == Self.kindLost {
            release(slot)
            conceal()
            return
        }
        let frame = frames + slot * T.frameSamples
        if plc.concealing {
            for i in 0..<Self.xfade {
                let w = Float(i + 1) / Float(Self.xfade + 1)
                frame[i] = frame[i] * w + plc.next() * (1 - w)
            }
        }
        plc.remember(frame, count: T.frameSamples)
        cur = frame
        curSlot = slot
        curKind = .real
        s.framesPlayed += 1
    }

    private func conceal() {
        plc.begin()
        plc.fill(scratch, T.frameSamples)
        cur = scratch
        curKind = .conceal
        s.concealedMs += T.frameMs
    }

    private func setSilence() {
        cur = zeros
        curKind = .silence
    }

    private func goIdle() {
        st = .idle
        ended = false
        inUnderrun = false
        seqValid = false
        jitterValid = false
        plc.reset()
        resetWindow()
        if curKind == .conceal { setSilence() }
    }

    private func resetWindow() {
        winMin = .infinity
        winSamples = 0
        adj = 1
    }

    /// Drift control and boost decay, once per render call.
    private func control(_ n: Int, _ nowMs: Double) {
        if st != .playing {
            winMin = .infinity
            winSamples = 0
            adj = 1
            return
        }
        if nowMs - cleanSince >= T.decayAfterMs {
            boost = max(0, boost - T.boostDecayMs)
            cleanSince = nowMs
        }
        let level = bufferedMs
        if level < winMin { winMin = level }
        winSamples += n
        if Double(winSamples) < outputRate { return }
        // Where the queue's low point should sit: one frame under the target,
        // less the dips jitter causes, never below 10 ms. A deadband of +-10 ms.
        let setpoint = max(10, targetMs - T.frameMs - 2 * jitter)
        let low = winMin
        if low > setpoint + 10 { adj = 1 + T.driftAdjust }
        else if low < setpoint - 10 { adj = 1 - T.driftAdjust }
        else { adj = 1 }
        winMin = .infinity
        winSamples = 0
    }
}
