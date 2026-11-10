// Port of web/src/audio/gate.test.ts. Frames are tagged by their fill value
// (the web test compares identities; arrays here are values).
import NeoAudio
import Testing

private func frame(_ tag: Float = 0) -> [Float] { [Float](repeating: tag, count: 960) }
private func vad(_ change: (inout GateOptions) -> Void = { _ in }) -> Gate {
    var o = GateOptions(mode: .vad, thresholdDb: -40, releaseMs: 100, preRollFrames: 2)
    change(&o)
    return Gate(o)
}

@Suite("gate helpers")
struct GateHelperTests {
    @Test func convertsRmsToDbfsWithAFloor() {
        #expect(GateLevels.dbFromRms(1) == 0)
        #expect(abs(GateLevels.dbFromRms(0.1) - -20) < 1e-9)
        #expect(GateLevels.dbFromRms(0) == GateLevels.floorDb)
        #expect(GateLevels.dbFromRms(1e-9) == GateLevels.floorDb)
    }

    @Test func mapsTheMeterScaleBothWays() {
        #expect(GateLevels.dbToFraction(GateLevels.levelMinDb) == 0)
        #expect(GateLevels.dbToFraction(GateLevels.levelMaxDb) == 1)
        #expect(abs(GateLevels.fractionToDb(0.5) - (GateLevels.levelMinDb + GateLevels.levelMaxDb) / 2) < 1e-9)
        #expect(abs(GateLevels.fractionToDb(GateLevels.dbToFraction(-33)) - -33) < 1e-9)
    }

    @Test func measuresAFrame() {
        #expect(abs(GateLevels.frameDb([Float](repeating: 0.5, count: 960)) - -6.02) < 0.05)
        #expect(GateLevels.frameDb([]) == GateLevels.floorDb)
    }
}

@Suite("Gate (vad)")
struct GateVadTests {
    @Test func requireVoicedLoudUnvoicedFramesNeitherOpenNorHold() {
        let g = vad { $0.requireVoiced = true; $0.releaseMs = 60 }
        for _ in 0..<10 { #expect(g.push(frame(), db: -10, voiced: false).open == false) }
        #expect(g.push(frame(), db: -30, voiced: true).open == true)
        // Typing right after: inside the threshold, but not voiced, so the release runs out (60 ms = 3 frames).
        for _ in 0..<3 { #expect(g.push(frame(), db: -20, voiced: false).open == true) }
        #expect(g.push(frame(), db: -20, voiced: false).closed == true)
        // Without the option, voicing is ignored.
        #expect(vad().push(frame(), db: -10, voiced: false).open == true)
    }

    @Test func opensAtTheThresholdAndFlushesThePreRollOldestFirst() {
        let g = vad()
        let f = [1, 2, 3, 4, 5].map { frame(Float($0)) }
        #expect(g.push(f[0], db: -60).send.isEmpty)
        #expect(g.push(f[1], db: -60).send.isEmpty)
        #expect(g.push(f[2], db: -60).send.isEmpty)
        let d = g.push(f[3], db: -40)
        #expect(d.open)
        #expect(!d.closed)
        #expect(d.send.map { $0[0] } == [2, 3, 4])
        let s = g.push(f[4], db: -30).send
        #expect(s.map { $0[0] } == [5])
    }

    @Test func holdsThroughTheHysteresisBandAndClosesAfterTheRelease() {
        let g = vad { $0.releaseMs = 100 }
        _ = g.push(frame(), db: -30)
        for _ in 0..<20 { #expect(g.push(frame(), db: -40 - GateLevels.closeMarginDb + 1).open) }
        // Below the band: 100 ms = 5 frames of release, closing on the 6th.
        for _ in 0..<5 {
            let d = g.push(frame(), db: -60)
            #expect(d.open)
            #expect(d.send.count == 1)
        }
        let d = g.push(frame(), db: -60)
        #expect(!d.open)
        #expect(d.closed)
        #expect(d.send.isEmpty)
        #expect(g.push(frame(), db: -60).closed == false) // one close edge only
    }

    @Test func aLoudFrameRestartsTheReleaseClock() {
        let g = vad { $0.releaseMs = 60 }
        _ = g.push(frame(), db: -30)
        _ = g.push(frame(), db: -60)
        _ = g.push(frame(), db: -60)
        _ = g.push(frame(), db: -30)
        for _ in 0..<3 { #expect(g.push(frame(), db: -60).open) }
        #expect(g.push(frame(), db: -60).closed)
    }

    @Test func releaseZeroClosesOnTheFirstQuietFrame() {
        let g = vad { $0.releaseMs = 0 }
        _ = g.push(frame(), db: -30)
        #expect(g.push(frame(), db: -60).closed)
    }

    @Test func doesNotOpenInTheHysteresisBand() {
        #expect(vad().push(frame(), db: -42).open == false)
    }

    @Test func muteOverridesAndClearsThePreRoll() {
        let g = vad()
        _ = g.push(frame(), db: -60)
        _ = g.push(frame(), db: -30)
        g.setManual(muted: true)
        let d = g.push(frame(), db: -20)
        #expect(d.closed)
        #expect(!d.open)
        _ = g.push(frame(), db: -20)
        g.setManual(muted: false)
        let o = g.push(frame(9), db: -20)
        #expect(o.send.map { $0[0] } == [9]) // nothing captured while muted leaks out
    }

    @Test func configureRetunesWithoutLosingState() {
        let g = vad()
        _ = g.push(frame(), db: -30)
        g.configure { $0.thresholdDb = -20 }
        #expect(g.open)
        #expect(g.push(frame(), db: -22).open) // inside the new band
    }
}

@Suite("Gate (push to talk)")
struct GatePttTests {
    @Test func pttTransmitsWhileHeldWithPreRoll() {
        let g = Gate(GateOptions(mode: .ptt, thresholdDb: -40, releaseMs: 300, preRollFrames: 2))
        _ = g.push(frame(1), db: -10)
        _ = g.push(frame(2), db: -10)
        #expect(!g.open)
        g.setManual(pttDown: true)
        #expect(g.push(frame(3), db: -80).send.count == 3)
        g.setManual(pttDown: false)
        #expect(g.push(frame(), db: -10).closed)
    }

    @Test func pttMuteSendsNoPreRoll() {
        let g = Gate(GateOptions(mode: .pttMute, thresholdDb: -40, releaseMs: 300, preRollFrames: 2))
        _ = g.push(frame(1), db: -10)
        _ = g.push(frame(2), db: -10)
        g.setManual(pttDown: true)
        #expect(g.push(frame(3), db: -10).send.count == 1)
    }

    @Test func switchingFromVadToPttClosesAnOpenGate() {
        let g = vad()
        _ = g.push(frame(), db: -30)
        g.configure { $0.mode = .ptt }
        #expect(g.push(frame(), db: -30).closed)
    }
}
