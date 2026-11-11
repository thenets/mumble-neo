// The chat cues, synthesised: a port of web/src/components/beep.ts. Each
// is a few sine tones one after another, each starting at `level` and
// falling exponentially to silence over 90% of its step (what the web's
// exponentialRampToValueAtTime to 0.0001 does). NeoApp plays the WAV.

import Foundation

public enum ChatSounds {
    public struct Tones: Equatable, Sendable {
        public var freqs: [Double]
        /// Seconds per tone.
        public var step: Double
        public var level: Double
    }

    /// beep(): 880 Hz for 0.2 s; presenceChime(): rising for a join, falling for a leave.
    public static func tones(_ s: ChatSound) -> Tones {
        switch s {
        case .message: Tones(freqs: [880], step: 0.2, level: 0.08)
        case .join: Tones(freqs: [587, 880], step: 0.11, level: 0.06)
        case .leave: Tones(freqs: [880, 587], step: 0.11, level: 0.06)
        }
    }

    public static func samples(_ s: ChatSound, rate: Double = 44_100) -> [Float] {
        let t = tones(s)
        let perStep = Int((t.step * rate).rounded())
        let ramp = t.step * 0.9
        let floorLevel = 0.0001
        var out = [Float](repeating: 0, count: perStep * t.freqs.count)
        for (i, f) in t.freqs.enumerated() {
            let w = 2 * Double.pi * f / rate
            for n in 0..<perStep {
                let sec = Double(n) / rate
                let gain = sec >= ramp ? floorLevel : t.level * pow(floorLevel / t.level, sec / ramp)
                out[i * perStep + n] = Float(gain * sin(w * Double(n)))
            }
        }
        return out
    }

    /// 16-bit mono PCM WAV of `samples`.
    public static func wav(_ samples: [Float], rate: Int = 44_100) -> Data {
        var d = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        d.append(contentsOf: Array("RIFF".utf8))
        u32(36 + bytes)
        d.append(contentsOf: Array("WAVEfmt ".utf8))
        u32(16)
        u16(1)  // PCM
        u16(1)  // mono
        u32(UInt32(rate))
        u32(UInt32(rate * 2))
        u16(2)
        u16(16)
        d.append(contentsOf: Array("data".utf8))
        u32(bytes)
        for s in samples {
            let v = Int16(max(-1, min(1, s)) * Float(Int16.max))
            u16(UInt16(bitPattern: v))
        }
        return d
    }

    public static func wav(_ s: ChatSound) -> Data { wav(samples(s)) }
}
