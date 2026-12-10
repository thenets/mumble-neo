// The real-time plumbing: the SPSC ring under two threads, the mixer's gain,
// duck, soft clip and deafen, and the capture sink's downmix.
import CoreAudio
import Foundation
@testable import NeoAudio
import Synchronization
import Testing

@Suite("SPSC ring")
struct SPSCRingTests {
    @Test func wrapsAndCounts() {
        let s = SPSCRingStorage(capacity: 8)
        let r = s.ring
        #expect(r.capacity == 8)
        var out = [Float](repeating: 0, count: 8)
        for round in 0..<10 {
            let v = (0..<5).map { Float(round * 10 + $0) }
            #expect(v.withUnsafeBufferPointer { r.write($0.baseAddress!, 5) } == 5)
            #expect(r.availableToRead() == 5)
            #expect(r.availableToWrite() == 3)
            #expect(out.withUnsafeMutableBufferPointer { r.read($0.baseAddress!, 8) } == 5)
            #expect(Array(out[0..<5]) == v)
        }
        // Full: the producer gets only what fits.
        let nine = [Float](repeating: 1, count: 9)
        #expect(nine.withUnsafeBufferPointer { r.write($0.baseAddress!, 9) } == 8)
        #expect(r.writeZeros(1) == 0)
        #expect(r.skip(3) == 3)
        #expect(r.availableToRead() == 5)
    }

    /// One producer and one consumer thread hammer a small ring with odd
    /// chunk sizes; the consumer must see the exact sequence 0, 1, 2, ...
    @Test func twoThreadStress() async {
        let storage = SPSCRingStorage(capacity: 1024)
        let ring = storage.ring
        let total = 2_000_000
        let mismatches = Atomic<Int>(0)
        let received = Atomic<Int>(0)
        let producer = Thread {
            var next = 0
            var chunk = [Float](repeating: 0, count: 777)
            var size = 1
            while next < total {
                size = size % 777 + 1
                let n = min(size, total - next)
                for i in 0..<n { chunk[i] = Float(next + i) }
                var off = 0
                while off < n {
                    off += chunk.withUnsafeBufferPointer { ring.write($0.baseAddress! + off, n - off) }
                }
                next += n
            }
        }
        let consumer = Thread {
            var expect = 0
            var buf = [Float](repeating: 0, count: 513)
            var size = 3
            while expect < total {
                size = size % 513 + 1
                let got = buf.withUnsafeMutableBufferPointer { ring.read($0.baseAddress!, size) }
                for i in 0..<got where buf[i] != Float(expect + i) { mismatches.wrappingAdd(1, ordering: .relaxed) }
                expect += got
            }
            received.store(expect, ordering: .releasing)
        }
        producer.start()
        consumer.start()
        while received.load(ordering: .acquiring) < total { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(mismatches.load(ordering: .relaxed) == 0)
        #expect(ring.availableToRead() == 0)
        withExtendedLifetime(storage) {}
    }
}

@Suite("Mixer")
struct MixerTests {
    /// Fill slot `s` with n samples of DC `v`.
    func feed(_ m: MixerStorage, _ s: Int, _ v: Float, _ n: Int) {
        let x = [Float](repeating: v, count: n)
        x.withUnsafeBufferPointer { _ = m.core.ring(s).write($0.baseAddress!, n) }
    }

    func render(_ m: MixerStorage, _ n: Int) -> [Float] {
        var out = [Float](repeating: 9, count: n)
        out.withUnsafeMutableBufferPointer { m.core.render($0.baseAddress!, n) }
        return out
    }

    @Test func speakerGainMatchesTheWebGraph() {
        #expect(speakerGain(volume: 0.8, muted: false, priorityTalking: false, isPriority: false) == 0.8)
        #expect(speakerGain(volume: 0.8, muted: true, priorityTalking: false, isPriority: false) == 0)
        #expect(speakerGain(volume: 1, muted: false, priorityTalking: true, isPriority: false) == MixerTuning.duckGain)
        #expect(speakerGain(volume: 1, muted: false, priorityTalking: true, isPriority: true) == 1)
        #expect(speakerGain(volume: -1, muted: false, priorityTalking: false, isPriority: false) == 0)
    }

    @Test func mixesActiveSlotsWithTheirGain() {
        let m = MixerStorage(slots: 4)
        m.activate(slot: 0, gain: 0.5)
        m.activate(slot: 2, gain: 0.25)
        feed(m, 0, 0.4, 256)
        feed(m, 1, 0.9, 256) // inactive: ignored
        feed(m, 2, 0.4, 256)
        let out = render(m, 256)
        // The first render snaps to the target gain: 0.4*0.5 + 0.4*0.25 = 0.3, under the limiter's knee.
        #expect(abs(out[0] - 0.3) < 1e-6)
        #expect(abs(out[255] - 0.3) < 1e-6)
        // An empty ring is silence, not stale data.
        #expect(render(m, 64).allSatisfy { $0 == 0 })
    }

    @Test func gainChangesGlideAndDuckReachesTheTarget() {
        let m = MixerStorage(slots: 2)
        m.setOutputRate(48_000)
        m.activate(slot: 0, gain: 1)
        feed(m, 0, 0.5, 4800)
        _ = render(m, 480)
        m.setGain(slot: 0, MixerTuning.duckGain)
        let ramp = render(m, 4320)
        // No step: the first sample after the change has barely moved...
        #expect(ramp[0] > 0.49)
        // ...after 15 ms (one time constant) it is ~63 % of the way...
        let expected15 = 0.5 * (MixerTuning.duckGain + (1 - MixerTuning.duckGain) * Float(exp(-1.0)))
        #expect(abs(ramp[720] - expected15) < 0.01)
        // ...and after 90 ms it sits at the ducked level.
        #expect(abs(ramp[4319] - 0.5 * MixerTuning.duckGain) < 1e-3)
    }

    @Test func outputVolumeAndSoftClip() {
        let m = MixerStorage(slots: 3)
        for s in 0..<3 { m.activate(slot: s, gain: 1); feed(m, s, 0.6, 128) }
        m.setOutputVolume(1)
        let hot = render(m, 128)
        // 1.8 would clip: the limiter bends it under -1 dBFS.
        #expect(hot[0] < Float(AutoLevelTuning.limitCeiling))
        #expect(hot[0] > 0.85)
        for s in 0..<3 { feed(m, s, 0.2, 128) }
        m.setOutputVolume(0.5)
        let quiet = render(m, 128)
        #expect(abs(quiet[0] - 0.3) < 1e-6) // under the knee: untouched
        // Even far over full scale the output stays at the ceiling (Float tanh saturates to it).
        #expect(SoftClip.limit(Float(-5)) >= -Float(AutoLevelTuning.limitCeiling))
        #expect(SoftClip.limit(Float(1.2)) < Float(AutoLevelTuning.limitCeiling))
        #expect(SoftClip.limit(Float(0.5)) == 0.5)
    }

    @Test func deafenGivesSilenceAndStillDrainsTheSlots() {
        let m = MixerStorage(slots: 1)
        m.activate(slot: 0, gain: 1)
        feed(m, 0, 0.3, 512)
        m.setDeafened(true)
        #expect(render(m, 256).allSatisfy { $0 == 0 })
        #expect(m.core.ring(0).availableToRead() == 256)
        m.setDeafened(false)
        #expect(abs(render(m, 256)[0] - 0.3) < 1e-6)
    }

    @Test func rendersIntoAnInterleavedStereoBufferList() {
        let m = MixerStorage(slots: 1)
        m.activate(slot: 0, gain: 1)
        feed(m, 0, 0.25, 64)
        var samples = [Float](repeating: 0, count: 128)
        samples.withUnsafeMutableBufferPointer { p in
            var abl = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: 512,
                                                                                 mData: UnsafeMutableRawPointer(p.baseAddress!)))
            m.core.render(into: &abl, frames: 64)
        }
        #expect(samples.allSatisfy { abs($0 - 0.25) < 1e-6 })
    }

    @Test func recordsTheMix() {
        let m = MixerStorage(slots: 1)
        let rec = m.enableRecording(capacity: 1024)
        m.activate(slot: 0, gain: 1)
        feed(m, 0, 0.1, 100)
        _ = render(m, 100)
        #expect(rec.availableToRead() == 100)
    }

    @Test func silentOutputStillRecordsTheMix() {
        let m = MixerStorage(slots: 1)
        let rec = m.enableRecording(capacity: 1024)
        m.activate(slot: 0, gain: 1)
        m.setSilent(true)
        feed(m, 0, 0.25, 64)
        #expect(render(m, 64).allSatisfy { $0 == 0 })
        var tapped = [Float](repeating: 0, count: 64)
        #expect(tapped.withUnsafeMutableBufferPointer { rec.read($0.baseAddress!, 64) } == 64)
        #expect(tapped.allSatisfy { abs($0 - 0.25) < 1e-6 })
        m.setSilent(false)
        feed(m, 0, 0.25, 64)
        #expect(abs(render(m, 64)[0] - 0.25) < 1e-6)
    }
}

@Suite("Capture sink")
struct CaptureSinkTests {
    @Test func downmixesNonInterleavedChannels() {
        let c = CaptureStorage(capacity: 1024)
        var left = [Float](repeating: 0.2, count: 32)
        var right = [Float](repeating: 0.6, count: 32)
        left.withUnsafeMutableBufferPointer { l in
            right.withUnsafeMutableBufferPointer { r in
                let abl = AudioBufferList.allocate(maximumBuffers: 2)
                defer { free(abl.unsafeMutablePointer) }
                abl[0] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 128, mData: UnsafeMutableRawPointer(l.baseAddress!))
                abl[1] = AudioBuffer(mNumberChannels: 1, mDataByteSize: 128, mData: UnsafeMutableRawPointer(r.baseAddress!))
                c.sink.write(abl.unsafePointer, frames: 32)
            }
        }
        var out = [Float](repeating: 0, count: 64)
        let n = out.withUnsafeMutableBufferPointer { c.ring.read($0.baseAddress!, 64) }
        #expect(n == 32)
        #expect(abs(out[0] - 0.4) < 1e-6)
    }

    @Test func countsOverruns() {
        let c = CaptureStorage(capacity: 16)
        var x = [Float](repeating: 0.1, count: 40)
        x.withUnsafeMutableBufferPointer { p in
            var abl = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 1, mDataByteSize: 160,
                                                                                 mData: UnsafeMutableRawPointer(p.baseAddress!)))
            c.sink.write(&abl, frames: 40)
        }
        #expect(c.overruns == 24)
    }
}

@Suite("PLC (Concealer)")
struct ConcealerTests {
    @Test func repeatsWholePitchPeriodsWithADecayThenSilence() {
        let c = Concealer()
        // 200 Hz: a 240-sample period (10 ms).
        let tone = (0..<1920).map { Float(0.3 * sin(2 * Double.pi * 200 * Double($0) / 48000)) }
        c.remember(Array(tone[0..<960]))
        c.remember(Array(tone[960..<1920]))
        c.begin()
        #expect(c.concealing)
        var out = [Float](repeating: 0, count: 2880)
        out.withUnsafeMutableBufferPointer { c.fill($0.baseAddress!, 2880) }
        // Continues the waveform: the first concealed samples follow the tone.
        for i in 0..<48 {
            let ideal = Float(0.3 * sin(2 * Double.pi * 200 * Double(1920 + i) / 48000))
            #expect(abs(out[i] - ideal) < 0.02)
        }
        #expect(rms(out, 0, 480) > rms(out, 1920, 2400))
        #expect(rms(out, 2400, 2880) < 0.05)
        #expect(c.exhausted)
        #expect(c.next() == 0) // past 60 ms: silence
        // A real frame ends the concealment.
        c.remember(Array(tone[0..<960]))
        #expect(!c.concealing)
    }

    @Test func withoutHistoryItIsSilent() {
        let c = Concealer()
        c.begin()
        #expect(c.next() == 0)
    }
}
