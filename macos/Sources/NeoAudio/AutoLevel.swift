// Automatic audio: the controller behind the "Automatic audio" setting. Per
// 20 ms capture frame it is told the frame's level (before gain), a speech
// probability (RNNoise on the web; nil here, where an energy detector stands
// in) and the frame's peak, and it keeps a noise floor, a speech level, the
// input gain and the gate threshold.
//
// The rule it is built around: gain is never raised because the input is
// quiet. It goes up only while the user is speaking continuously and that
// speech has been measured, for at least a second, to be clearly below the
// target; and never past gainMaxDb. Silence and steady noise hold the gain;
// clipping cuts it in any state, and speech that comes in hot takes any boost
// away at once.
//
// A faithful port of web/src/audio/autoLevel.ts; Tests/NeoAudioTests/
// AutoLevelTests.swift carries its test vectors. Runs on the TX thread.

import Foundation

public enum AutoLevelTuning {
    public static let voicedP = 0.6
    public static let noiseP = 0.3
    public static let voicedMarginDb = 6.0
    public static let energyMarginDb = 10.0
    public static let energyCrestDb = 6.0
    public static let energyStddevDb = 2.0
    public static let attemptWindow = 12
    public static let attemptMin = 8
    public static let energyWindow = 15
    public static let energyMin = 12
    public static let sustainWindow = 25
    public static let sustainMin = 23
    public static let noiseRiseDbPerS = 1.0
    public static let noiseStartDb = -50.0
    public static let targetDb = -20.0
    public static let targetBandDb = 4.0
    public static let targetSettleDb = 1.0
    public static let gainMinDb = -12.0
    public static let gainMaxDb = 12.0
    public static let hotDb = 6.0
    public static let gainUpDbPerS = 3.0
    public static let gainDownDbPerS = 6.0
    public static let measureMs = 1000.0
    public static let noiseCeilingDb = -50.0
    public static let clipPeakDb = -1.0
    public static let clipCutDb = 3.0
    public static let clipCooldownMs = 100.0
    public static let speechTauMs = 1500.0
    public static let peakDecayDbPerS = 20.0
    public static let gateAboveNoiseDb = 8.0
    public static let gateBelowSpeechDb = 6.0
    public static let gateStartMarginDb = 12.0
    public static let gateStartMaxDb = -40.0
    public static let gateMinDb = -60.0
    /// Levels are analysed down to here, well under the meter's floor.
    public static let analysisFloorDb = -120.0
    /// Release in automatic mode.
    public static let autoReleaseMs = 400.0
    /// Where the soft limiter starts bending, and the ceiling it approaches (-1 dBFS).
    public static let limitKnee = 0.7
    public static let limitCeiling = pow(10, clipPeakDb / 20)
}

public struct AutoLevelState: Sendable, Equatable {
    /// Gain applied to this frame, dB.
    public var gainDb: Double
    /// Gate threshold on the post-gain level, dBFS.
    public var thresholdDb: Double
    /// Noise floor, after gain, dBFS.
    public var noiseDb: Double
    /// Speech level after gain, dBFS; nil until speech has been heard.
    public var speechDb: Double?
    /// This frame sounds like speech.
    public var voiced: Bool
    /// The user is trying to speak (most of the last ~240 ms voiced).
    public var attempt: Bool
}

/// The most recent values, oldest dropped past a limit given per push (the
/// web's push-and-shift arrays).
struct RecentWindow<T> {
    private(set) var items: [T] = []
    init() { items.reserveCapacity(32) }
    mutating func push(_ v: T, max: Int) {
        items.append(v)
        if items.count > max { items.removeFirst(items.count - max) }
    }
    mutating func clear() { items.removeAll(keepingCapacity: true) }
}

public final class AutoLevel {
    typealias T = AutoLevelTuning
    private static let perFrameS = GateLevels.frameMs / 1000
    private static let speechAlpha = 1 - exp(-GateLevels.frameMs / T.speechTauMs)

    private var gain: Double
    private var noise = T.noiseStartDb
    private var speech: Double?
    private var peak = T.analysisFloorDb
    private var voicedMs = 0.0
    private var clipCooldownMs = 0.0
    /// +1 raising, -1 lowering, 0 holding.
    private var correcting = 0
    private var history = RecentWindow<Bool>()
    private var levels = RecentWindow<Double>()
    private var sustain = RecentWindow<Bool>()
    private var last: AutoLevelState!

    public init(startGainDb: Double = 0) {
        gain = Self.clamp(startGainDb, T.gainMinDb, T.gainMaxDb)
        last = snapshot(voiced: false, attempt: false)
    }

    /// Start over for another device, keeping nothing but its learned gain.
    public func reset(startGainDb: Double = 0) {
        gain = Self.clamp(startGainDb, T.gainMinDb, T.gainMaxDb)
        noise = T.noiseStartDb
        speech = nil
        peak = T.analysisFloorDb
        voicedMs = 0
        clipCooldownMs = 0
        correcting = 0
        history.clear()
        levels.clear()
        sustain.clear()
        last = snapshot(voiced: false, attempt: false)
    }

    /// One frame. `db` is its RMS level and `peakDb` its peak, both dBFS before
    /// gain; `p` is a speech probability, or nil (an energy detector stands
    /// in). `clip` is the capture's own clipping flag.
    @discardableResult
    public func analyse(db: Double, p: Double?, peakDb: Double, clip: Bool = false) -> AutoLevelState {
        let energy = p == nil
        let crest = peakDb - db

        let voiced: Bool
        let attempt: Bool
        if let p {
            voiced = p >= T.voicedP && db >= noise + T.voicedMarginDb
            history.push(voiced, max: T.attemptWindow)
            attempt = Self.count(history.items) >= T.attemptMin
        } else {
            voiced = db >= noise + T.energyMarginDb && crest >= T.energyCrestDb
            history.push(db >= noise + T.energyMarginDb, max: T.energyWindow)
            levels.push(db, max: T.energyWindow)
            attempt = Self.count(history.items) >= T.energyMin && Self.stddev(levels.items) >= T.energyStddevDb
                && crest >= T.energyCrestDb
        }

        // Noise floor: only from frames that are not speech. Down at once, up slowly.
        let quiet = energy ? !attempt : p! < T.noiseP
        if quiet {
            noise = db < noise ? db : min(db, noise + T.noiseRiseDbPerS * Self.perFrameS)
        }

        // Speech level and peak.
        sustain.push(voiced, max: T.sustainWindow)
        let sustained = Self.count(sustain.items) >= T.sustainMin
        peak = max(peakDb, peak - T.peakDecayDbPerS * Self.perFrameS)
        if attempt && voiced {
            voicedMs += GateLevels.frameMs
            if sustained || speech == nil || db > speech! {
                speech = speech.map { $0 + Self.speechAlpha * (db - $0) } ?? db
            }
        }

        // Gain.
        clipCooldownMs = max(0, clipCooldownMs - GateLevels.frameMs)
        if gain > 0 && db + gain > T.targetDb + T.hotDb {
            gain = max(0, T.targetDb + T.hotDb - db)
            correcting = 0
        }
        if (clip || peakDb + gain >= T.clipPeakDb) && clipCooldownMs == 0 {
            gain = max(T.gainMinDb, gain - T.clipCutDb)
            clipCooldownMs = T.clipCooldownMs
            correcting = 0
        } else if attempt && voiced, let speech {
            steer(level: speech + gain, speech: speech, sustained: sustained)
        }
        last = snapshot(voiced: voiced, attempt: attempt)
        return last
    }

    private func steer(level: Double, speech: Double, sustained: Bool) {
        if correcting == 1 && !sustained { return }
        if correcting == 0 {
            if level < T.targetDb - T.targetBandDb && voicedMs >= T.measureMs && sustained { correcting = 1 }
            else if level > T.targetDb + T.targetBandDb { correcting = -1 }
        }
        if correcting == 1 {
            // Never so far that the room would be boosted over noiseCeilingDb.
            let ceiling = min(T.gainMaxDb, T.noiseCeilingDb - noise)
            let next = min(ceiling, gain + T.gainUpDbPerS * Self.perFrameS, T.targetDb - T.targetSettleDb - speech)
            if next > gain { gain = next }
            if gain >= ceiling || speech + gain >= T.targetDb - T.targetSettleDb - 1e-9 { correcting = 0 }
        } else if correcting == -1 {
            gain = max(T.gainMinDb, gain - T.gainDownDbPerS * Self.perFrameS, T.targetDb + T.targetSettleDb - speech)
            if gain == T.gainMinDb || speech + gain <= T.targetDb + T.targetSettleDb + 1e-9 { correcting = 0 }
        }
    }

    private func snapshot(voiced: Bool, attempt: Bool) -> AutoLevelState {
        let g = gain
        let noise = self.noise + g
        let speech = self.speech.map { $0 + g }
        let threshold: Double
        if let speech {
            // Speech has to get through, so the cap under speech wins over the margin over the floor.
            let mid = (noise + speech) / 2
            threshold = min(speech - T.gateBelowSpeechDb, max(noise + T.gateAboveNoiseDb, mid, T.gateMinDb))
        } else {
            threshold = Self.clamp(noise + T.gateStartMarginDb, T.gateMinDb, T.gateStartMaxDb)
        }
        return AutoLevelState(gainDb: g, thresholdDb: threshold, noiseDb: noise, speechDb: speech,
                              voiced: voiced, attempt: attempt)
    }

    /// The last frame's state (the initial one before any frame).
    public func state() -> AutoLevelState { last }

    /// The gain now, dB (what a device remembers).
    public var gainDb: Double { gain }

    private static func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { min(hi, max(lo, v)) }

    private static func count(_ flags: [Bool]) -> Int { flags.reduce(0) { $1 ? $0 + 1 : $0 } }

    private static func stddev(_ xs: [Double]) -> Double {
        if xs.count < 2 { return 0 }
        let mean = xs.reduce(0, +) / Double(xs.count)
        let v = xs.reduce(0) { $0 + ($1 - mean) * ($1 - mean) }
        return (v / Double(xs.count)).squareRoot()
    }

    // MARK: - frame helpers

    /// RMS of a frame in dBFS, floored at analysisFloorDb: what analyse() takes.
    public static func analysisDb(_ pcm: UnsafeBufferPointer<Float>) -> Double {
        var sum = 0.0
        for v in pcm { sum += Double(v) * Double(v) }
        let rms = pcm.isEmpty ? 0 : (sum / Double(pcm.count)).squareRoot()
        return rms <= 0 ? T.analysisFloorDb : max(T.analysisFloorDb, 20 * log10(rms))
    }

    /// Peak of a frame in dBFS, floored at analysisFloorDb.
    public static func framePeakDb(_ pcm: UnsafeBufferPointer<Float>) -> Double {
        var peak: Float = 0
        for v in pcm where abs(v) > peak { peak = abs(v) }
        return peak <= 0 ? T.analysisFloorDb : max(T.analysisFloorDb, 20 * log10(Double(peak)))
    }

    public static func analysisDb(_ pcm: [Float]) -> Double { pcm.withUnsafeBufferPointer { analysisDb($0) } }
    public static func framePeakDb(_ pcm: [Float]) -> Double { pcm.withUnsafeBufferPointer { framePeakDb($0) } }

    /// Apply gain in place, ramping from `fromDb` to `gainDb` across the frame
    /// so a step does not click, then a soft-knee limiter: samples under
    /// limitKnee are untouched, louder ones bend toward limitCeiling and never
    /// reach it.
    public static func applyGain(_ pcm: UnsafeMutableBufferPointer<Float>, gainDb: Double, fromDb: Double? = nil) {
        let fromDb = fromDb ?? gainDb
        if gainDb == 0 && fromDb == 0 { return }
        let g1 = pow(10, gainDb / 20)
        let g0 = pow(10, fromDb / 20)
        let n = pcm.count
        for i in 0..<n {
            let g = g0 + (g1 - g0) * Double(i + 1) / Double(n)
            pcm[i] = Float(SoftClip.limit(Double(pcm[i]) * g))
        }
    }

    public static func applyGain(_ pcm: inout [Float], gainDb: Double, fromDb: Double? = nil) {
        pcm.withUnsafeMutableBufferPointer { applyGain($0, gainDb: gainDb, fromDb: fromDb) }
    }
}

/// The soft-knee limiter shared by applyGain and the output mixer.
public enum SoftClip {
    static let knee = AutoLevelTuning.limitKnee
    static let span = AutoLevelTuning.limitCeiling - AutoLevelTuning.limitKnee

    @inline(__always)
    public static func limit(_ y: Double) -> Double {
        let a = abs(y)
        if a <= knee { return y }
        let bent = knee + span * tanh((a - knee) / span)
        return y < 0 ? -bent : bent
    }

    /// Float version for the render thread (no Double round trip needed).
    @inline(__always)
    public static func limit(_ y: Float) -> Float {
        let a = abs(y)
        let k = Float(knee)
        if a <= k { return y }
        let s = Float(span)
        let bent = k + s * tanhf((a - k) / s)
        return y < 0 ? -bent : bent
    }
}
