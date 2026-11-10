// The TX and decode pipelines end to end, without devices or threads.
import Foundation
@testable import NeoAudio
import Synchronization
import Testing

/// A VoicePort that records what was sent and answers a scripted result.
final class RecordingPort: VoicePort, @unchecked Sendable {
    struct Sent: Equatable {
        var target: UInt8
        var seq: UInt16
        var flags: VoiceFlags
        var bytes: Int
    }

    let lock = Mutex<[Sent]>([])
    var answer: VoiceSendResult = .sent
    var receiver: VoiceReceiver?

    func sendVoice(_ f: OutboundVoiceFrame) -> VoiceSendResult {
        lock.withLock { $0.append(Sent(target: f.target, seq: f.seq, flags: f.flags, bytes: f.opus.count)) }
        return answer
    }

    func setVoiceReceiver(_ r: VoiceReceiver?) { receiver = r }
    var sent: [Sent] { lock.withLock { $0 } }
}

private func tx(_ port: RecordingPort, _ change: (inout TransmitSettings) -> Void = { _ in }) throws -> TransmitPipeline {
    let p = try TransmitPipeline(levels: TransmitLevels(), firstSeq: 1001) { port }
    var s = TransmitSettings()
    s.auto = false
    s.thresholdDb = -40
    s.releaseMs = 0
    s.preRollFrames = 2
    change(&s)
    p.apply(s)
    return p
}

@Suite("Transmit pipeline")
struct TransmitTests {
    let loud = SineSource(freq: 300, amplitude: 0.3)

    @Test func framesSeqAndTheDoubleTerminator() throws {
        let port = RecordingPort()
        let p = try tx(port)
        var src = loud
        let quiet = [Float](repeating: 0, count: 960)
        p.feedFrame(quiet) // pre-roll
        p.feedFrame(quiet)
        for _ in 0..<5 { p.feedFrame(src.next(960)) }
        p.feedFrame(quiet) // release 0: closes
        p.feedFrame(quiet) // the second terminator rides on the next tick
        let s = port.sent
        // Two pre-roll frames + 5 voiced, from the even start 1000, +2 each.
        let audio = s.filter { !$0.flags.contains(.terminator) }
        #expect(audio.map(\.seq) == (0..<7).map { UInt16(1000 + 2 * $0) })
        #expect(audio.allSatisfy { $0.bytes == 100 && $0.target == 0 })
        let term = s.filter { $0.flags.contains(.terminator) }
        #expect(term.count == 2)
        #expect(term.allSatisfy { $0.seq == 1014 && $0.bytes == 0 })
        #expect(p.levels.framesSent == 9)
    }

    @Test func resamplesTheInputRateIntoWholeFrames() throws {
        let port = RecordingPort()
        let p = try tx(port) { $0.mode = .ptt; $0.pttDown = true }
        p.setInputRate(44_100)
        var src = SineSource(freq: 300, amplitude: 0.3, rate: 44_100)
        // One second at 44.1 kHz in odd chunks: 50 frames (one sample short at most).
        for _ in 0..<100 { p.feed(src.next(441)) }
        #expect(abs(port.sent.count - 50) <= 1)
    }

    @Test func waitDropsTheFrameButSeqMovesOn() throws {
        let port = RecordingPort()
        let p = try tx(port) { $0.mode = .ptt; $0.pttDown = true; $0.preRollFrames = 0 }
        var src = loud
        port.answer = .wait
        p.feedFrame(src.next(960))
        port.answer = .sent
        p.feedFrame(src.next(960))
        #expect(port.sent.map(\.seq) == [1000, 1002])
        #expect(p.stats.waits == 1)
        #expect(p.levels.framesDropped == 1)
        #expect(p.levels.sending)
    }

    @Test func muteClosesTheGateWithATerminatorAndTargetsFollowTheSpurt() throws {
        let port = RecordingPort()
        let p = try tx(port) { $0.mode = .vad; $0.target = 3; $0.preRollFrames = 0 }
        var src = loud
        p.feedFrame(src.next(960))
        var s = p.currentSettings
        s.muted = true
        s.target = 0 // the whisper key went up as mute came on
        p.apply(s)
        p.feedFrame(src.next(960))
        let sent = port.sent
        #expect(sent.first?.target == 3)
        #expect(sent.last?.flags.contains(.terminator) == true)
        #expect(sent.last?.target == 3) // the terminator goes where the spurt went
        #expect(!p.levels.gateOpen)
    }

    @Test func aHeldVoiceTargetTransmitsLikePushToTalk() throws {
        let port = RecordingPort()
        let p = try tx(port) { $0.mode = .vad; $0.thresholdDb = 0 } // VAD would never open
        var s = p.currentSettings
        s.target = 2
        s.pttDown = true
        p.apply(s)
        p.feedFrame([Float](repeating: 0, count: 960))
        #expect(port.sent.first?.target == 2)
    }

    @Test func automaticAudioDrivesTheGate() throws {
        let port = RecordingPort()
        let p = try tx(port) { $0.auto = true }
        let quiet = SineSource(freq: 100, amplitude: 0.0003)
        var room = quiet
        for _ in 0..<100 { p.feedFrame(room.next(960)) }
        #expect(port.sent.isEmpty)
        // Speech-like: harmonic, syllable-rate envelope (passes the energy detector's crest and variance checks).
        let v = voiceLike(frames: 100)
        for k in 0..<100 { p.feedFrame(frame(v, k)) }
        #expect(!port.sent.isEmpty)
        #expect(p.levels.thresholdDb.load() < -20)
    }
}

/// Encode a signal into voice packets with seq from `seq0`.
func packets(_ x: [Float], frames: Int, seq0: UInt16 = 100) throws -> [(UInt16, [UInt8])] {
    let enc = try OpusVoiceEncoder()
    return try (0..<frames).map { k in (seq0 &+ UInt16(2 * k), try enc.encode(frame(x, k))) }
}

func voice(_ sender: UInt32, _ seq: UInt16, _ opus: [UInt8], ctx: VoiceContext = .normal, term: Bool = false) -> ReceivedVoice {
    opus.withUnsafeBufferPointer { p in
        ReceivedVoice(InboundVoiceFrame(sender: sender, context: ctx.rawValue, flags: term ? .terminator : [], seq: seq,
                                        pos: nil, opus: p, recvMonoNs: 0, viaStream: false))
    }
}

/// Drive the receive pipeline and the mixer in 20 ms steps; returns the mix.
final class RxHarness {
    let mixer = MixerStorage(slots: 8)
    let board = TalkingBoard(slots: 8)
    let rx: ReceivePipeline
    var now = 0.0
    var out: [Float] = []

    init() { rx = ReceivePipeline(mixer: mixer, board: board) }

    /// One 20 ms step: deliver frames, run timers, fill, render 960 samples.
    func step(_ frames: [ReceivedVoice] = []) {
        for f in frames { rx.receive(f, now: now) }
        rx.tick(now: now)
        // Fill in 10 ms halves, rendering in between, as the threads would.
        for _ in 0..<2 {
            rx.fill(ahead: 480 + 128, now: now)
            var buf = [Float](repeating: 0, count: 480)
            buf.withUnsafeMutableBufferPointer { mixer.core.render($0.baseAddress!, 480) }
            out += buf
            now += 10
        }
    }
}

@Suite("Receive pipeline")
struct ReceiveTests {
    @Test func decodesAndPlaysAToneThroughTheMixer() throws {
        let tone = SineSource(freq: 440, amplitude: 0.3)
        var src = tone
        let x = src.next(960 * 100)
        let pk = try packets(x, frames: 100)
        let h = RxHarness()
        for (seq, p) in pk { h.step([voice(7, seq, p)]) }
        for _ in 0..<10 { h.step() }
        let tail = Array(h.out[(30 * 960)..<(90 * 960)])
        #expect(Goertzel.purity(tail, freq: 440, rate: 48_000) > 0.9)
        #expect(rms(tail, 0, tail.count) > 0.15)
        let st = h.rx.stats().first!
        #expect(st.framesDecoded == 100)
        #expect(st.playout.underruns == 0)
    }

    @Test func aLostFrameIsRecoveredByFec() throws {
        let x = voiceLike(frames: 60)
        let pk = try packets(x, frames: 60)
        let h = RxHarness()
        for (i, (seq, p)) in pk.enumerated() where i != 30 { h.step([voice(7, seq, p)]) }
        let st = h.rx.stats().first!
        #expect(st.fecRecovered == 1)
        #expect(st.plcFrames == 0)
        #expect(st.reorder.lost == 1)
    }

    @Test func aBurstLossUsesPlcThenFec() throws {
        let x = voiceLike(frames: 60)
        let pk = try packets(x, frames: 60)
        let h = RxHarness()
        for (i, (seq, p)) in pk.enumerated() where !(30...32).contains(i) { h.step([voice(7, seq, p)]) }
        let st = h.rx.stats().first!
        #expect(st.plcFrames == 2)
        #expect(st.fecRecovered == 1)
    }

    @Test func talkingEdgesReachTheBoard() throws {
        var src = SineSource(freq: 300)
        let pk = try packets(src.next(960 * 10), frames: 10)
        let h = RxHarness()
        for (seq, p) in pk.prefix(5) { h.step([voice(9, seq, p, ctx: .whisper)]) }
        #expect(h.board.snapshot() == [9: .whisper])
        h.step([voice(9, pk[5].0, [], ctx: .whisper, term: true)])
        #expect(h.board.snapshot().isEmpty)
        #expect(h.rx.takeEdges().map(\.on) == [true, false])
    }

    @Test func deafenAndLocalMuteDropAudio() throws {
        var src = SineSource(freq: 300)
        let pk = try packets(src.next(960 * 40), frames: 40)
        let h = RxHarness()
        var s = ListenSettings()
        s.muted = [7]
        h.rx.apply(s)
        for (seq, p) in pk.prefix(20) { h.step([voice(7, seq, p)]) }
        #expect(h.out.allSatisfy { $0 == 0 })
        #expect(h.board.snapshot().isEmpty)
        s.muted = []
        s.deafened = true
        h.rx.apply(s)
        for (seq, p) in pk.suffix(20) { h.step([voice(7, seq, p)]) }
        #expect(h.out.allSatisfy { $0 == 0 })
    }

    @Test func aPrioritySpeakerDucksTheOthers() throws {
        var a = SineSource(freq: 300, amplitude: 0.2)
        let pa = try packets(a.next(960 * 60), frames: 60)
        let h = RxHarness()
        var s = ListenSettings()
        s.priority = [2]
        s.volume = [1: 0.5]
        h.rx.apply(s)
        for (seq, p) in pa.prefix(10) { h.step([voice(1, seq, p)]) }
        let slot1 = h.rx.stats().first { $0.session == 1 }!.slot
        #expect(h.mixer.gain(slot: slot1) == 0.5)
        // Session 2 (priority) starts talking: 1 is ducked.
        for (i, (seq, p)) in pa.dropFirst(10).prefix(10).enumerated() {
            h.step([voice(1, seq, p), voice(2, UInt16(5000 + 2 * i), p)])
        }
        #expect(abs(h.mixer.gain(slot: slot1) - 0.5 * MixerTuning.duckGain) < 1e-6)
        let slot2 = h.rx.stats().first { $0.session == 2 }!.slot
        #expect(h.mixer.gain(slot: slot2) == 1)
        // 2 goes quiet: after the talking timeout 1 comes back.
        for (seq, p) in pa.dropFirst(20).prefix(20) { h.step([voice(1, seq, p)]) }
        #expect(h.mixer.gain(slot: slot1) == 0.5)
    }

    @Test func loopbackEncodeThenDecodeLocally() throws {
        let port = LoopbackVoicePort(session: 99)
        let inbox = VoiceInbox()
        port.setVoiceReceiver(InboxReceiver(inbox))
        let p = try TransmitPipeline(levels: TransmitLevels()) { port }
        var s = TransmitSettings()
        s.auto = false
        s.mode = .ptt
        s.pttDown = true
        p.apply(s)
        let h = RxHarness()
        var src = SineSource(freq: 523, amplitude: 0.3)
        var frames: [ReceivedVoice] = []
        for _ in 0..<80 {
            p.feedFrame(src.next(960))
            inbox.drain(into: &frames)
            h.step(frames)
        }
        let tail = Array(h.out[(20 * 960)..<(80 * 960)])
        #expect(Goertzel.purity(tail, freq: 523, rate: 48_000) > 0.9)
        #expect(port.sentFrames == 80)
    }
}
