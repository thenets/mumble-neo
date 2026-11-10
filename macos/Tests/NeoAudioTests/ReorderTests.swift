// Port of web/src/audio/reorder.test.ts.
import NeoAudio
import Testing

private let P: [UInt8] = [1, 2, 3]
private let EMPTY: [UInt8] = []
private let HOLD = ReorderTuning.holdMs

private final class Harness {
    var out: [ReorderEvent] = []
    var r: Reorder!
    init() { r = Reorder { [unowned self] e in self.out.append(e) } }
    func push(_ seq: Int, _ at: Double = 0, _ terminator: Bool = false, _ payload: [UInt8] = P) {
        r.push(VoicePacket(seq: UInt16(seq & 0xffff), payload: payload, terminator: terminator), at)
    }
    /// frame 4 -> f4, lost 6 -> l6, end, spurt 8 -> s8.
    var trace: [String] {
        out.map {
            switch $0 {
            case .frame(let s, _): "f\(s)"
            case .lost(let s): "l\(s)"
            case .spurt(let s): "s\(s)"
            case .end: "end"
            }
        }
    }
}

@Suite("seqDiff")
struct SeqDiffTests {
    @Test func isRfc1982SerialArithmeticOnU16() {
        #expect(seqDiff(0, 2) == 2)
        #expect(seqDiff(2, 0) == -2)
        #expect(seqDiff(65534, 0) == 2)
        #expect(seqDiff(0, 65534) == -2)
    }
}

@Suite("Reorder")
struct ReorderTests {
    @Test func passesInOrderPacketsStraightThrough() {
        let h = Harness()
        for s in stride(from: 100, to: 110, by: 2) { h.push(s) }
        #expect(h.trace == ["s100", "f100", "f102", "f104", "f106", "f108"])
    }

    @Test func dropsDuplicatesAndLatePackets() {
        let h = Harness()
        h.push(0); h.push(2); h.push(2); h.push(4); h.push(0)
        #expect(h.trace == ["s0", "f0", "f2", "f4"])
        #expect(h.r.stats.dup == 2)
        h.push(8, 0)
        h.r.poll(HOLD)
        h.push(6, HOLD + 1)
        #expect(h.trace == ["s0", "f0", "f2", "f4", "l6", "f8"])
        #expect(h.r.stats.late == 1)
    }

    @Test func fixesASwapWithoutLoss() {
        let h = Harness()
        h.push(0, 0); h.push(4, 1); h.push(2, 2); h.push(6, 3)
        #expect(h.trace == ["s0", "f0", "f2", "f4", "f6"])
        #expect(h.r.stats.lost == 0)
        #expect(h.r.deadline() == nil)
    }

    @Test func declaresAGapLostAfterHoldMs() {
        let h = Harness()
        h.push(0, 0); h.push(4, 10)
        #expect(h.trace == ["s0", "f0"])
        #expect(h.r.deadline() == 10 + HOLD)
        h.r.poll(10 + HOLD - 1)
        #expect(h.trace == ["s0", "f0"])
        h.r.poll(10 + HOLD)
        #expect(h.trace == ["s0", "f0", "l2", "f4"])
    }

    @Test func declaresAGapLostOnceTwoLaterPacketsAreHeld() {
        let h = Harness()
        h.push(0, 0); h.push(4, 1); h.push(6, 2)
        #expect(h.trace == ["s0", "f0", "l2", "f4", "f6"])
    }

    @Test func marksEveryFrameOfABurstLoss() {
        let h = Harness()
        h.push(0); h.push(2); h.push(12); h.push(14)
        #expect(h.trace == ["s0", "f0", "f2", "l4", "l6", "l8", "l10", "f12", "f14"])
        #expect(h.r.stats.lost == 4)
    }

    @Test func wrapsAt16Bits() {
        let h = Harness()
        h.push(65532); h.push(65534); h.push(2); h.push(0); h.push(4)
        #expect(h.trace == ["s65532", "f65532", "f65534", "f0", "f2", "f4"])
        #expect(h.r.stats.lost == 0)
        #expect(h.r.stats.late == 0)
    }

    @Test func startsANewSpurtOnAJumpOfMoreThanTenFrames() {
        let h = Harness()
        h.push(0); h.push(2); h.push(500); h.push(502); h.push(40000)
        #expect(h.trace == ["s0", "f0", "f2", "s500", "f500", "f502", "s40000", "f40000"])
        #expect(h.r.stats.spurts == 3)
        #expect(h.r.stats.lost == 0)
    }

    @Test func endsOnATerminatorAndResetsForTheNextSpurt() {
        let h = Harness()
        h.push(10); h.push(12)
        h.push(14, 0, true, EMPTY)
        h.push(14, 20, true, EMPTY) // the repeated terminator
        h.push(12, 21) // straggler
        h.push(9000, 30)
        h.push(9002, 31)
        #expect(h.trace == ["s10", "f10", "f12", "end", "s9000", "f9000", "f9002"])
        #expect(h.r.stats.dup == 2)
    }

    @Test func aTerminatorWithAudioEmitsItsFrameFirst() {
        let h = Harness()
        h.push(0); h.push(2, 0, true)
        #expect(h.trace == ["s0", "f0", "f2", "end"])
    }

    @Test func aTerminatorHeldBehindAGapStillEndsTheSpurt() {
        let h = Harness()
        h.push(0, 0)
        h.push(4, 1, true, EMPTY)
        h.r.poll(1 + HOLD)
        #expect(h.trace == ["s0", "f0", "l2", "end"])
    }

    @Test func resetForgetsTheSpurt() {
        let h = Harness()
        h.push(0)
        h.r.reset()
        h.push(2)
        #expect(h.trace == ["s0", "f0", "s2", "f2"])
    }
}
