// Streaming fractional linear resamplers (port of web/src/audio/resample.ts).
// Two small jobs: the TX thread converts the input device's rate to the
// 48 kHz Opus wants, and the playout buffer stretches 48 kHz to the output
// rate, by at most +-0.5 % more to follow clock drift. Both are voice,
// band-limited by Opus anyway. Allocation-free.

/// Push resampler: the producer hands over input samples and the resampler
/// writes however many output samples they make. `step` is input samples per
/// output sample (inputRate / outputRate).
public struct PushResampler {
    public var step: Double
    private var prev: Float = 0
    /// Position of the next output, in input samples after `prev`.
    private var pos: Double = 0

    public init(step: Double = 1) { self.step = step }

    public mutating func reset() {
        prev = 0
        pos = 0
    }

    /// Feed input[0..<n); `write` receives each output sample.
    @inline(__always)
    public mutating func push(_ input: UnsafePointer<Float>, _ n: Int, _ write: (Float) -> Void) {
        var prev = self.prev
        var pos = self.pos
        let step = self.step
        for i in 0..<n {
            let x = input[i]
            while pos < 1 {
                write(Float(Double(prev) + Double(x - prev) * pos))
                pos += step
            }
            pos -= 1
            prev = x
        }
        self.prev = prev
        self.pos = pos
    }
}

/// Pull resampler: the consumer asks for n output samples and the resampler
/// pulls as many input samples as it needs from `next`. `step` is input
/// samples consumed per output sample; it may change between calls.
public struct PullResampler {
    public var step: Double
    private var a: Float = 0
    private var b: Float = 0
    private var frac: Double = 0

    public init(step: Double = 1) { self.step = step }

    public mutating func reset() {
        a = 0
        b = 0
        frac = 0
    }

    @inline(__always)
    public mutating func read(_ out: UnsafeMutablePointer<Float>, _ n: Int, _ next: () -> Float) {
        var a = self.a
        var b = self.b
        var frac = self.frac
        let step = self.step
        for i in 0..<n {
            out[i] = Float(Double(a) + (Double(b) - Double(a)) * frac)
            frac += step
            while frac >= 1 {
                frac -= 1
                a = b
                b = next()
            }
        }
        self.a = a
        self.b = b
        self.frac = frac
    }
}
