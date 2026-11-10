// Port of web/src/audio/playout.test.ts (the mono cases; the web's stereo
// share-audio mode is not part of the native voice path).
import Foundation
import NeoAudio
import Testing

/// Seeded PRNG (mulberry32), bit-exact with the web test's.
struct Mulberry32 {
    var a: UInt32
    init(_ seed: Int) { a = UInt32(truncatingIfNeeded: seed) }
    mutating func next() -> Double {
        a = a &+ 0x6d2b79f5
        var t = a
        t = (t ^ (t >> 15)) &* (t | 1)
        t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
        return Double(t ^ (t >> 14)) / 4294967296
    }
}

/// 200 Hz is exactly four cycles per 20 ms frame, so repeating one frame is a continuous tone.
let TONE: [Float] = (0..<960).map { Float(0.3 * sin(2 * Double.pi * 200 * Double($0) / 48000)) }

private let MIN_MS = PlayoutTuning.defaultMinMs
private let BOOST = PlayoutTuning.underrunBoostMs

struct SimOptions {
    var seconds: Double
    var ctxRate: Double = 48000
    var driftPpm: Double = 0
    var delay: ((Int, Double) -> Double)?
    var lose: ((Int) -> Bool)?
    var pcm: ((Int) -> [Float])?
    var frames: Int?
    var onQuantum: ((PlayoutBuffer, Double, [Float]) -> Void)?
}

struct SimResult {
    var buf: PlayoutBuffer
    var minBuffered: Double
    var maxBuffered: Double
    var firstSoundMs: Double
    var out: [Float]?
}

/// Drive a PlayoutBuffer in 128-sample render quanta at the output rate, with
/// frames that arrived since the last quantum delivered just before it.
func simulate(_ o: SimOptions, keepOutput: Bool = false) -> SimResult {
    let buf = PlayoutBuffer(outputRate: o.ctxRate)
    let framePeriod = 20 / (1 + o.driftPpm * 1e-6)
    let totalFrames = o.frames ?? Int((o.seconds * 1000 / framePeriod).rounded(.down))
    let baseDelay = 5.0
    var arrivals = [Double](repeating: 0, count: totalFrames)
    var prev = 0.0
    for i in 0..<totalFrames {
        let sent = Double(i) * framePeriod
        let at = max(prev, sent + baseDelay + (o.delay?(i, sent) ?? 0))
        arrivals[i] = at
        prev = at
    }
    let quanta = Int((o.seconds * o.ctxRate / 128).rounded(.down))
    var out = [Float](repeating: 0, count: 128)
    var all: [Float]? = keepOutput ? [Float](repeating: 0, count: quanta * 128) : nil
    var next = 0
    var minBuffered = Double.infinity
    var maxBuffered = 0.0
    var firstSoundMs = -1.0
    var ended = false
    for q in 0..<quanta {
        let t = Double(q * 128) * 1000 / o.ctxRate
        while next < totalFrames && arrivals[next] <= t {
            let seq = UInt16((1000 + 2 * next) & 0xffff)
            if !(o.lose?(next) ?? false) { buf.pushPcm(seq, o.pcm?(next) ?? TONE, t) }
            next += 1
        }
        if next >= totalFrames && !ended && o.frames != nil {
            buf.end()
            ended = true
        }
        buf.render(&out, 128, t)
        if all != nil { all!.replaceSubrange(q * 128..<(q + 1) * 128, with: out) }
        if firstSoundMs < 0 && out.contains(where: { $0 != 0 }) { firstSoundMs = t }
        o.onQuantum?(buf, t, out)
        if buf.state == .playing && t > 2000 {
            let b = buf.bufferedMs
            minBuffered = min(minBuffered, b)
            maxBuffered = max(maxBuffered, b)
        }
    }
    return SimResult(buf: buf, minBuffered: minBuffered, maxBuffered: maxBuffered, firstSoundMs: firstSoundMs, out: all)
}

func rms(_ a: [Float], _ from: Int, _ to: Int) -> Double {
    var s = 0.0
    for i in from..<to { s += Double(a[i]) * Double(a[i]) }
    return (s / Double(max(1, to - from))).squareRoot()
}

@Suite("PlayoutBuffer")
struct PlayoutTests {
    @Test func prebuffersToTheMinimumTargetBeforePlaying() {
        var states: [PlayoutState] = []
        let r = simulate(SimOptions(seconds: 1, onQuantum: { b, _, _ in
            if states.last != b.state { states.append(b.state) }
        }))
        #expect(states == [.idle, .buffering, .playing])
        #expect(r.firstSoundMs >= 25)
        #expect(r.firstSoundMs < 35)
        let s = r.buf.stats()
        #expect(s.targetMs == MIN_MS)
        #expect(s.underruns == 0)
        #expect(s.concealedMs == 0)
        #expect(s.framesPlayed > 45)
    }

    @Test func playsACleanStreamAtTheMinimumDelay() {
        let r = simulate(SimOptions(seconds: 20))
        let s = r.buf.stats()
        #expect(s.underruns == 0)
        #expect(s.dropped == 0)
        #expect(s.concealedMs == 0)
        #expect(r.maxBuffered <= 2 * s.targetMs)
    }

    @Test func adaptsTheTargetToJitterAndBack() {
        var rand = Mulberry32(1)
        var targets: [Double] = []
        let r = simulate(SimOptions(seconds: 120, delay: { _, sent in
            sent < 30_000 ? rand.next() * 60 : 0
        }, onQuantum: { b, t, _ in
            if abs(t.truncatingRemainder(dividingBy: 1000)) < 2.7 { targets.append(b.targetMs) }
        }))
        let during = targets[25]
        #expect(during >= 60)
        #expect(during <= 160)
        #expect(r.buf.stats().targetMs <= MIN_MS + 2 * BOOST)
        #expect(r.buf.stats().jitterMs < 2)
    }

    @Test func concealsAnUnderrunThenRaisesTheTarget() {
        var concealStart = -1.0
        var concealOut: [Double] = []
        let r = simulate(SimOptions(seconds: 5, delay: { _, sent in
            sent >= 2000 && sent < 2150 ? 2150 - sent : 0
        }, onQuantum: { b, t, out in
            let s = b.stats()
            if concealStart < 0 && s.concealedMs > 0 { concealStart = t }
            if concealStart >= 0 && t - concealStart < 100 { concealOut.append(rms(out, 0, 128)) }
        }), keepOutput: true)
        let s = r.buf.stats()
        #expect(s.underruns == 1)
        #expect(s.targetMs == MIN_MS + BOOST)
        #expect(s.concealedMs > 0)
        #expect(concealOut[0] > 0.05)
        let at70 = 70 * 48 / 128
        #expect(concealOut[at70] == 0)
        #expect(rms(r.out!, 3 * 48000, 4 * 48000) > 0.2)
    }

    @Test func takesTheUnderrunBoostBackAfterCleanPlayback() {
        let r = simulate(SimOptions(seconds: 60, delay: { _, sent in
            sent >= 2000 && sent < 2150 ? 2150 - sent : 0
        }))
        let s = r.buf.stats()
        #expect(s.underruns == 1)
        #expect(s.targetMs == MIN_MS)
    }

    @Test func concealsLostFramesInsideTheStream() {
        let r = simulate(SimOptions(seconds: 5, lose: { $0 % 10 == 5 }), keepOutput: true)
        let s = r.buf.stats()
        #expect(s.underruns == 0)
        #expect(s.concealedMs >= 20 * 20)
        #expect(s.concealedMs <= 26 * 20)
        let out = r.out!
        for ms in stride(from: 500, to: 4500, by: 10) { #expect(rms(out, ms * 48, (ms + 10) * 48) > 0.1) }
    }

    @Test(arguments: [(200.0, 48000.0), (200, 44100), (-200, 48000), (-200, 44100)])
    func followsDriftForTenMinutesWithoutUnderruns(ppm: Double, ctxRate: Double) {
        var rand = Mulberry32(Int(ppm + ctxRate))
        let r = simulate(SimOptions(seconds: 600, ctxRate: ctxRate, driftPpm: ppm, delay: { _, _ in rand.next() * 8 }))
        let s = r.buf.stats()
        #expect(s.underruns == 0)
        #expect(s.concealedMs == 0)
        #expect(r.minBuffered > 0)
        #expect(r.maxBuffered < 80)
        #expect(s.dropped == 0)
    }

    @Test func dropsFramesAfterABurstToGetBackUnderTwiceTarget() {
        var afterBurstMax = 0.0
        let r = simulate(SimOptions(seconds: 6, delay: { _, sent in
            sent >= 2000 && sent < 2400 ? 2400 - sent : 0
        }, onQuantum: { b, t, _ in
            if t > 2450 && t < 3000 { afterBurstMax = max(afterBurstMax, b.bufferedMs / b.targetMs) }
        }))
        #expect(r.buf.stats().dropped > 5)
        #expect(afterBurstMax <= 2)
    }

    @Test func dropsTheQuietestFramesFirst() {
        let b = PlayoutBuffer(outputRate: 48000)
        let dc = { (v: Float) in [Float](repeating: v, count: 960) }
        let values: [Float] = [0.5, 0.6, 0.01, 0.7, 0.8, 0.02, 0.9]
        for (i, v) in values.enumerated() { b.pushPcm(UInt16(2 * i), dc(v), 0) }
        #expect(b.stats().dropped == 3)
        var plateau: [Float: Int] = [:]
        var out = [Float](repeating: 0, count: 128)
        for q in 0..<60 {
            b.render(&out, 128, Double(q) * 2.67)
            for x in out { plateau[x, default: 0] += 1 }
        }
        let played = { (v: Float) in (plateau[v] ?? 0) > 500 }
        #expect(!played(0.01))
        #expect(!played(0.02))
        #expect([0.5, 0.6, 0.7, 0.8, 0.9].filter(played).count == 4)
    }

    @Test func drainsAfterTheTerminatorAndGoesIdle() {
        var states = Set<PlayoutState>()
        let r = simulate(SimOptions(seconds: 2, frames: 25, onQuantum: { b, _, _ in states.insert(b.state) }))
        #expect(states.contains(.draining))
        #expect(r.buf.state == .idle)
        let s = r.buf.stats()
        #expect(s.framesPlayed == 25)
        #expect(s.underruns == 0)
        #expect(s.concealedMs == 0)
    }

    @Test func aShortSpurtPlaysEvenBelowTheTarget() {
        let b = PlayoutBuffer(outputRate: 48000)
        b.pushPcm(0, TONE, 0)
        b.end()
        var out = [Float](repeating: 0, count: 128)
        var sound = 0.0
        for q in 0..<20 {
            b.render(&out, 128, Double(q) * 2.67)
            sound += rms(out, 0, 128)
        }
        #expect(sound > 0)
        #expect(b.state == .idle)
        #expect(b.stats().framesPlayed == 1)
    }

    @Test func dropsLateAndDuplicateFramesAndFillsSmallGaps() {
        let b = PlayoutBuffer(outputRate: 48000)
        b.pushPcm(10, TONE, 0)
        b.pushPcm(10, TONE, 0)
        b.pushPcm(8, TONE, 0)
        #expect(b.stats().late == 2)
        b.pushPcm(16, TONE, 0) // 12 and 14 missing: two lost marks
        #expect(b.bufferedMs == 80)
    }

    @Test func followsASequenceRestartWithoutATerminator() {
        let b = PlayoutBuffer(outputRate: 48000)
        b.pushPcm(40000, TONE, 0)
        for i in 0..<3 { b.pushPcm(UInt16(100 + 2 * i), TONE, 0) }
        #expect(b.stats().late == 0)
        #expect(b.bufferedMs == 80)
    }

    @Test func resetDropsEverything() {
        let b = PlayoutBuffer(outputRate: 48000)
        for i in 0..<3 { b.pushPcm(UInt16(2 * i), TONE, 0) }
        b.reset()
        #expect(b.state == .idle)
        #expect(b.bufferedMs == 0)
        var out = [Float](repeating: 1, count: 128)
        b.render(&out, 128, 0)
        #expect(rms(out, 0, 128) == 0)
    }

    @Test func honoursConfiguredBounds() {
        let b = PlayoutBuffer(outputRate: 48000, minMs: 100, maxMs: 120)
        #expect(b.targetMs == 100)
        b.configure(minMs: 30, maxMs: 50)
        #expect(b.targetMs == 40)
    }
}
