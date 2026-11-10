// Test and diagnostics helpers: a Goertzel tone detector, a sine source and
// a WAV writer (NEO_TEST_TONE_HZ, NEO_TEST_RECORD, the loopback self-test).

import Foundation

public enum Goertzel {
    /// Power of `freq` in samples (normalised so a full-scale sine of that
    /// frequency gives ~0.25, i.e. amplitude^2 / 4).
    public static func power(_ x: UnsafeBufferPointer<Float>, freq: Double, rate: Double) -> Double {
        let n = x.count
        guard n > 0 else { return 0 }
        // The exact frequency, not the nearest DFT bin: no leakage loss for a
        // tone that is not a whole number of cycles in the window.
        let w = 2 * Double.pi * freq / rate
        let coeff = 2 * cos(w)
        var s1 = 0.0, s2 = 0.0
        for v in x {
            let s0 = Double(v) + coeff * s1 - s2
            s2 = s1
            s1 = s0
        }
        let p = s1 * s1 + s2 * s2 - coeff * s1 * s2
        return p / Double(n * n)
    }

    public static func power(_ x: [Float], freq: Double, rate: Double) -> Double {
        x.withUnsafeBufferPointer { power($0, freq: freq, rate: rate) }
    }

    /// Ratio of the tone's power to the total power (1 for a pure tone at
    /// freq; ~0 for silence or another frequency).
    public static func purity(_ x: [Float], freq: Double, rate: Double) -> Double {
        let total = x.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(max(1, x.count))
        guard total > 1e-12 else { return 0 }
        return 2 * power(x, freq: freq, rate: rate) / total
    }

    /// Mean purity over 20 ms windows: tolerant of the small pitch shifts
    /// playout drift correction makes (+-0.5 %), which a long window would
    /// resolve as "another frequency".
    public static func windowedPurity(_ x: [Float], freq: Double, rate: Double, window: Int = 960) -> Double {
        var sum = 0.0
        var n = 0
        var i = 0
        while i + window <= x.count {
            sum += purity(Array(x[i..<(i + window)]), freq: freq, rate: rate)
            n += 1
            i += window
        }
        return n == 0 ? 0 : sum / Double(n)
    }
}

/// A phase-continuous sine.
public struct SineSource: Sendable {
    public var freq: Double
    public var amplitude: Float
    public var rate: Double
    private var phase = 0.0

    public init(freq: Double, amplitude: Float = 0.3, rate: Double = 48_000) {
        self.freq = freq
        self.amplitude = amplitude
        self.rate = rate
    }

    public mutating func fill(_ out: UnsafeMutablePointer<Float>, _ n: Int) {
        let step = 2 * Double.pi * freq / rate
        for i in 0..<n {
            out[i] = amplitude * Float(sin(phase))
            phase += step
            if phase > 2 * Double.pi { phase -= 2 * Double.pi }
        }
    }

    public mutating func next(_ n: Int) -> [Float] {
        var out = [Float](repeating: 0, count: n)
        out.withUnsafeMutableBufferPointer { fill($0.baseAddress!, n) }
        return out
    }
}

/// Writes mono 32-bit float WAV; the header's sizes are patched on close.
public final class WAVWriter {
    private let handle: FileHandle
    public let rate: Int
    private var dataBytes = 0
    public let url: URL

    public init(url: URL, rate: Int) throws {
        FileManager.default.createFile(atPath: url.path, contents: nil)
        handle = try FileHandle(forWritingTo: url)
        self.url = url
        self.rate = rate
        try handle.write(contentsOf: Self.header(rate: rate, dataBytes: 0))
    }

    public func write(_ samples: UnsafeBufferPointer<Float>) {
        guard !samples.isEmpty else { return }
        let data = Data(buffer: samples)
        try? handle.write(contentsOf: data)
        dataBytes += data.count
    }

    public func close() {
        try? handle.seek(toOffset: 0)
        try? handle.write(contentsOf: Self.header(rate: rate, dataBytes: dataBytes))
        try? handle.close()
    }

    public var samplesWritten: Int { dataBytes / 4 }

    static func header(rate: Int, dataBytes: Int) -> Data {
        var d = Data()
        func u32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { d.append(contentsOf: $0) } }
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + dataBytes)
        d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16)
        u16(3) // IEEE float
        u16(1); u32(rate); u32(rate * 4); u16(4); u16(32)
        d.append(contentsOf: Array("data".utf8)); u32(dataBytes)
        return d
    }

    /// Read a file this writer produced (tests, the VM spike).
    public static func read(_ url: URL) throws -> (rate: Int, samples: [Float]) {
        let d = try Data(contentsOf: url)
        guard d.count >= 44 else { return (0, []) }
        let rate = Int(d[24]) | Int(d[25]) << 8 | Int(d[26]) << 16 | Int(d[27]) << 24
        let body = d.subdata(in: 44..<d.count)
        let samples = body.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
        return (rate, samples)
    }
}
