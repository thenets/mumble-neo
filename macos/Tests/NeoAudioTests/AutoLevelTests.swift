// Port of web/src/audio/autoLevel.test.ts.
import Foundation
import NeoAudio
import Testing

private let FPS = 50
/// A speech frame's crest: peak this far above RMS.
private let CREST = 12.0
private typealias T = AutoLevelTuning

/// Feed n frames of (db, p); the peak is CREST over the RMS.
@discardableResult
private func feed(_ a: AutoLevel, _ n: Int, _ db: (Int) -> Double, _ p: Double?) -> [AutoLevelState] {
    (0..<n).map { i in
        let d = db(i)
        return a.analyse(db: d, p: p, peakDb: d + CREST)
    }
}

@discardableResult
private func feed(_ a: AutoLevel, _ n: Int, _ db: Double, _ p: Double?) -> [AutoLevelState] {
    feed(a, n, { _ in db }, p)
}

/// Speech as RNNoise sees it: p high, the level wobbling a few dB per syllable.
private func speech(_ db: Double) -> (Int) -> Double { { i in db + 3 * sin(Double(i) / 3) } }

@Suite("AutoLevel: gain never rises without speech")
struct AutoLevelNoSpeechTests {
    @Test(arguments: [-70.0, -60, -45, -30, -15])
    func steadyNoiseWithSpeechProbabilityHoldsTheGain(level: Double) {
        let a = AutoLevel(startGainDb: 0)
        let states = feed(a, 60 * FPS, level, 0.05)
        #expect(states.map(\.gainDb).max()! <= 0)
    }

    @Test(arguments: [-70.0, -60, -45, -30, -15])
    func steadyNoiseWithoutSpeechProbabilityHoldsTheGain(level: Double) {
        let a = AutoLevel(startGainDb: 0)
        var states: [AutoLevelState] = []
        for _ in 0..<(60 * FPS) { states.append(a.analyse(db: level, p: nil, peakDb: level + 11)) }
        #expect(states.map(\.gainDb).max()! <= 0)
        #expect(!states.contains { $0.attempt })
    }

    @Test func silenceAfterQuietSpeechHoldsTheLearnedGain() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -70, 0.01)
        feed(a, 6 * FPS, speech(-42), 0.9)
        let after = a.gainDb
        #expect(after > 0)
        let quiet = feed(a, 30 * FPS, -70, 0.01)
        #expect(abs(quiet.map(\.gainDb).max()! - after) < 1e-6)
    }
}

@Suite("AutoLevel: quiet speech")
struct AutoLevelQuietSpeechTests {
    @Test func raisesTowardTheTargetSlowlyAndOnlyAfterOneSecond() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -70, 0.02)
        let states = feed(a, 15 * FPS, speech(-31), 0.9)
        let firstRaise = states.firstIndex { $0.gainDb > 0 }!
        #expect(firstRaise >= FPS)
        for i in 1..<states.count {
            #expect(states[i].gainDb - states[i - 1].gainDb <= T.gainUpDbPerS / Double(FPS) + 1e-9)
        }
        let last = states.last!
        #expect(last.speechDb! > T.targetDb - T.targetBandDb)
        #expect(last.speechDb! <= T.targetDb)
    }

    @Test func belowTheMeterFloorANearSilentRoomDoesNotHoldAQuietTalkerBack() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -110, 0.01)
        feed(a, 20 * FPS, speech(-46), 0.9)
        #expect(abs(a.gainDb - T.gainMaxDb) < 1e-6)
    }

    @Test func neverBoostsTheRoomPastMinus50() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -58, 0.02)
        feed(a, 20 * FPS, speech(-45), 0.9)
        #expect(a.gainDb <= 8 + 1e-9)
        #expect(a.state().noiseDb <= -50 + 1e-9)
    }

    @Test func shortVoicedBlipsAreNotAnAttempt() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -65, 0.02)
        for _ in 0..<100 {
            let blip = feed(a, 7, -40, 0.9)
            #expect(!blip.contains { $0.attempt })
            feed(a, 20, -65, 0.02)
        }
        #expect(a.gainDb == 0)
        #expect(a.state().speechDb == nil)
    }

    @Test func speechThatIsTooLoudComesDown() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, FPS, -65, 0.02)
        feed(a, 10 * FPS, speech(-8), 0.9)
        #expect(a.state().speechDb! <= T.targetDb + T.targetBandDb)
        #expect(a.gainDb < -6)
    }
}

@Suite("AutoLevel: clipping")
struct AutoLevelClipTests {
    @Test func cutsTheGainBy3dBAtOnceInAnyState() {
        let a = AutoLevel(startGainDb: 10)
        a.analyse(db: -70, p: 0.01, peakDb: -70)
        let s = a.analyse(db: -30, p: 0.0, peakDb: -0.5)
        #expect(s.gainDb == 7)
        #expect(AutoLevel(startGainDb: 0).analyse(db: -30, p: nil, peakDb: -40, clip: true).gainDb == -3)
    }
}

@Suite("AutoLevel: threshold")
struct AutoLevelThresholdTests {
    @Test func staysBetweenFloorAndSpeechAndFollowsARisingFloor() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -65, 0.02)
        feed(a, 3 * FPS, speech(-20), 0.9)
        var s = a.state()
        #expect(s.thresholdDb >= s.noiseDb + 8)
        #expect(s.thresholdDb <= s.speechDb! - 6)
        let before = s.thresholdDb
        feed(a, 25 * FPS, -45, 0.05)
        s = a.state()
        #expect(abs(s.noiseDb - -45) < 0.05)
        #expect(s.thresholdDb > before)
        #expect(s.thresholdDb >= s.noiseDb + 8 - 1e-9)
        #expect(s.thresholdDb <= s.speechDb! - 6 + 1e-9)
    }

    @Test func beforeAnySpeechSits12dBOverTheFloorNeverAboveMinus40() {
        let a = AutoLevel(startGainDb: 0)
        #expect(abs(feed(a, FPS, -66, 0.02).last!.thresholdDb - -54) < 1e-6)
        let b = AutoLevel(startGainDb: 0)
        #expect(feed(b, FPS, -45, 0.02).last!.thresholdDb == -40)
    }

    @Test func staysOnTheMeterScaleInANearSilentRoom() {
        #expect(feed(AutoLevel(startGainDb: 0), FPS, -110, 0.01).last!.thresholdDb == -60)
    }

    @Test func speechNeverDragsTheFloorUp() {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 2 * FPS, -65, 0.02)
        feed(a, 20 * FPS, speech(-25), 0.95)
        #expect(abs(a.state().noiseDb - (-65 + a.gainDb)) < 1e-6)
    }
}

@Suite("AutoLevel with a requireVoiced gate")
struct AutoLevelGateTests {
    @Test func keyboardBurstsDoNotOpenTheGateSpeechDoes() {
        let a = AutoLevel(startGainDb: 0)
        let gate = Gate(GateOptions(mode: .vad, thresholdDb: -40, releaseMs: 400, preRollFrames: 2, requireVoiced: true))
        let empty = [Float](repeating: 0, count: 960)
        func step(_ db: Double, _ p: Double) -> GateDecision {
            let s = a.analyse(db: db, p: p, peakDb: db + CREST)
            gate.configure { $0.thresholdDb = s.thresholdDb }
            return gate.push(empty, db: db + s.gainDb, voiced: s.voiced)
        }
        for _ in 0..<(2 * FPS) { _ = step(-65, 0.02) }
        for i in 0..<(5 * FPS) { #expect(step(i % 7 < 2 ? -15 : -65, 0.1).open == false) }
        var opened = false
        for i in 0..<FPS { opened = step(speech(-30)(i), 0.9).open || opened }
        #expect(opened)
    }
}

@Suite("applyGain")
struct ApplyGainTests {
    @Test func scalesRampsAndNeverReachesTheCeiling() {
        var pcm = [Float](repeating: 0.1, count: 960)
        AutoLevel.applyGain(&pcm, gainDb: 6)
        #expect(abs(Double(pcm[500]) - 0.1 * pow(10, 6.0 / 20)) < 1e-6)
        var ramp = [Float](repeating: 0.1, count: 960)
        AutoLevel.applyGain(&ramp, gainDb: 6, fromDb: 0)
        #expect(ramp[0] < ramp[959])
        #expect(abs(Double(ramp[959]) - 0.1 * pow(10, 6.0 / 20)) < 1e-6)
        var hot = (0..<960).map { $0 % 2 == 1 ? Float(0.9) : -0.9 }
        AutoLevel.applyGain(&hot, gainDb: 24)
        #expect(AutoLevel.framePeakDb(hot) < -1)
        #expect(Double(hot.map(abs).max()!) < T.limitCeiling)
    }

    @Test func isANoOpAtZero() {
        var pcm: [Float] = [0.5, -0.95]
        AutoLevel.applyGain(&pcm, gainDb: 0)
        #expect(pcm == [0.5, -0.95])
    }
}

@Suite("AutoLevel: a long quiet stretch does not build up boost")
struct AutoLevelQuietStretchTests {
    @Test(arguments: [60, 240, 400])
    func quietWithAMurmurEverySecondKeepsTheGain(ms: Int) {
        let a = AutoLevel(startGainDb: 0)
        feed(a, 3 * FPS, speech(-20), 0.9)
        let before = a.gainDb
        let n = ms / 20
        for _ in 0..<60 {
            feed(a, FPS - n, -62, 0.1)
            feed(a, n, speech(-48), 0.75)
        }
        #expect(a.gainDb <= before + 0.5)
    }

    @Test func theBoostIsCappedAt12dB() {
        let a = AutoLevel(startGainDb: 0)
        for _ in 0..<30 {
            feed(a, 40, speech(-60), 0.9)
            feed(a, 10, -100, 0.05)
        }
        #expect(a.gainDb <= 12)
    }

    @Test func loudSpeechAfterABoostLosesItOnItsFirstFrame() {
        let a = AutoLevel(startGainDb: 12)
        let st = a.analyse(db: -8, p: 0.9, peakDb: -8 + CREST)
        #expect(-8 + st.gainDb <= -8)
    }
}
