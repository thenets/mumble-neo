// Packet loss concealment for the playout buffer: covers render-time
// underruns (the queue ran dry mid-spurt) and any loss mark the decoder could
// not cover. Find the pitch period of the last audio played, take a ~10 ms
// segment that is a whole number of periods, and repeat it with a linearly
// decaying gain. After plcMaxMs the output is silence.
//
// (Lost packets themselves are concealed by Opus first, with in-band FEC or
// opus_decode(NULL), in VoiceDecoder; this is the second line, as on the web.)
//
// A faithful port of web/src/audio/plc.ts. Allocation-free after init.

import Foundation

public enum PLCTuning {
    /// Concealment lasts at most this long per loss event, then silence.
    public static let maxMs = 60
    public static let maxSamples = maxMs * 48_000 / 1000
}

public final class Concealer {
    private static let frame = 960
    /// History kept for pitch search: the last two frames (40 ms).
    private static let hist = frame * 2
    /// Target segment length, ~10 ms.
    private static let segment = 48_000 / 100
    /// Pitch search on a 4x decimated signal (12 kHz).
    private static let decimate = 4
    private static let minLag = 30  // 2.5 ms at 12 kHz (400 Hz)
    private static let maxLag = 180 // 15 ms at 12 kHz (67 Hz)
    private static let corrWindow = 240 // 20 ms at 12 kHz
    /// Below this normalized correlation the signal is treated as unvoiced.
    private static let voicedCorr: Float = 0.3

    private let histBuf: UnsafeMutablePointer<Float>
    private let dec: UnsafeMutablePointer<Float>
    private var filled = 0
    private var segStart = 0
    private var segLen = Concealer.segment
    private var k = 0
    private var active = false

    public init() {
        histBuf = .allocate(capacity: Self.hist)
        histBuf.initialize(repeating: 0, count: Self.hist)
        dec = .allocate(capacity: Self.hist / Self.decimate)
        dec.initialize(repeating: 0, count: Self.hist / Self.decimate)
    }

    deinit {
        histBuf.deallocate()
        dec.deallocate()
    }

    /// Forget the history (new talk spurt).
    public func reset() {
        histBuf.update(repeating: 0, count: Self.hist)
        filled = 0
        active = false
        k = 0
    }

    /// Record a frame of real audio that is about to be played.
    public func remember(_ frame: UnsafePointer<Float>, count: Int) {
        let n = min(count, Self.hist)
        // Shift the history left by n, then append the frame's last n samples.
        memmove(histBuf, histBuf + n, (Self.hist - n) * MemoryLayout<Float>.stride)
        (histBuf + (Self.hist - n)).update(from: frame + (count - n), count: n)
        filled = min(Self.hist, filled + n)
        active = false
    }

    public func remember(_ frame: [Float]) {
        frame.withUnsafeBufferPointer { remember($0.baseAddress!, count: $0.count) }
    }

    /// Concealment is in progress (begin() was called since the last remember()).
    public var concealing: Bool { active }

    /// The current loss event has run past maxMs and only gives silence now.
    public var exhausted: Bool { active && k >= PLCTuning.maxSamples }

    /// Start (or continue) concealing after the last remembered frame.
    public func begin() {
        if active { return }
        active = true
        k = 0
        let period = filled >= Self.hist ? pitch() : 0
        var len = Self.segment
        if period > 0 {
            len = period * max(1, Int((Double(Self.segment) / Double(period)).rounded(.toNearestOrAwayFromZero)))
        }
        segLen = min(len, Self.hist)
        segStart = Self.hist - segLen
    }

    /// One concealed sample. Call begin() first.
    @inline(__always)
    public func next() -> Float {
        let k = self.k
        if k >= PLCTuning.maxSamples { return 0 }
        self.k = k + 1
        if filled == 0 { return 0 }
        let gain = 1 - Float(k) / Float(PLCTuning.maxSamples)
        return histBuf[segStart + (k % segLen)] * gain
    }

    /// Fill out[0..<n) with concealment.
    public func fill(_ out: UnsafeMutablePointer<Float>, _ n: Int) {
        for i in 0..<n { out[i] = next() }
    }

    /// Pitch period in 48 kHz samples, or 0 when the history is unvoiced.
    private func pitch() -> Int {
        let m = Self.hist / Self.decimate
        for i in 0..<m {
            let j = i * Self.decimate
            dec[i] = (histBuf[j] + histBuf[j + 1] + histBuf[j + 2] + histBuf[j + 3]) * 0.25
        }
        let end = m
        let start = end - Self.corrWindow
        var energy: Float = 0
        for i in start..<end { energy += dec[i] * dec[i] }
        if energy < 1e-9 { return 0 }
        var best: Float = 0
        var bestLag = 0
        for lag in Self.minLag...Self.maxLag {
            var corr: Float = 0
            var lagEnergy: Float = 0
            for i in start..<end {
                let y = dec[i - lag]
                corr += dec[i] * y
                lagEnergy += y * y
            }
            if lagEnergy < 1e-12 { continue }
            let norm = corr / (energy * lagEnergy).squareRoot()
            if norm > best {
                best = norm
                bestLag = lag
            }
        }
        return best >= Self.voicedCorr ? bestLag * Self.decimate : 0
    }
}
