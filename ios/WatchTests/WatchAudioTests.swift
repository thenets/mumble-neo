import AVFAudio
import Foundation
import os
import Testing

@testable import MumbleNeoWatch

@WatchAudioActor
@Suite struct WatchAudioTests {
    @Test func rendersOpusThroughTheEngineWithoutAnInputDevice() throws {
        let audio = WatchAudio()
        try audio.startPlaybackOnly(manualRendering: true)
        defer { audio.stop() }

        let tone = try WatchAudio.makeTestTone(frameCount: 5)
        audio.play(sender: 12, seq: 0, opus: tone[0])
        audio.play(sender: 12, seq: 4, opus: tone[2])
        audio.play(sender: 12, seq: 2, opus: tone[1])
        audio.play(sender: 12, seq: 6, opus: tone[3])
        audio.play(sender: 12, seq: 8, opus: tone[4])
        audio.play(sender: 12, seq: 10, opus: Data())

        let first = try audio.renderTestAudio()
        let second = try audio.renderTestAudio()
        #expect(first.count == WatchOpus.samples)
        #expect(second.count == WatchOpus.samples)
        #expect(rms(first) == 0)
        #expect(rms(second) == 0)
        var rendered: [Float] = []
        for _ in tone { rendered += try audio.renderTestAudio() }
        // The player can still have the final scheduled 20 ms buffer when
        // the mixer consumes the terminator. Drain it, then require silence.
        rendered += try audio.renderTestAudio()
        #expect(rms(rendered) > 0.08)
        #expect(toneAmplitude(rendered, hz: 440) > 0.10)
        for _ in 0..<2 {
            let afterTerminator = try audio.renderTestAudio()
            #expect(rms(afterTerminator) == 0)
        }
    }

    @Test func mixesTwoIndependentDecodersAndHandlesMissingAndWrappedFrames() throws {
        let playout = WatchAudioPlayout()
        let start = ContinuousClock().now
        let low = try WatchAudio.makeTestTone(frameCount: 6, frequency: 440)
        let high = try WatchAudio.makeTestTone(frameCount: 6, frequency: 880)
        for index in [1, 0, 2, 3, 4, 5] {
            let seq = UInt16.max &- 1 &+ UInt16(index * 2)
            playout.enqueue(sender: 1, seq: seq, opus: low[index], now: start)
            if index != 2 {
                playout.enqueue(sender: 2, seq: UInt16(80 + index * 2), opus: high[index], now: start)
            }
        }
        playout.enqueue(sender: 1, seq: 0, opus: low[5], now: start) // Duplicate.
        playout.enqueue(sender: 1, seq: 10, opus: Data(), now: start)
        playout.enqueue(sender: 2, seq: 92, opus: Data(), now: start)

        #expect(!mix(playout, at: start).0)
        var rendered: [Float] = []
        for index in 0..<6 {
            let (audible, pcm) = mix(playout, at: start + .milliseconds(40 + 20 * index))
            #expect(audible)
            #expect(pcm.allSatisfy { (-1...1).contains($0) })
            rendered += pcm
        }
        #expect(toneAmplitude(rendered, hz: 440) > 0.10)
        #expect(toneAmplitude(rendered, hz: 880) > 0.08)
        #expect(!mix(playout, at: start + .milliseconds(160)).0)
        #expect(!playout.hasWork)
    }

    @Test func rejectsInvalidPayloadsAndStopsConcealmentDuringSilence() throws {
        let playout = WatchAudioPlayout()
        let start = ContinuousClock().now
        playout.enqueue(sender: 1, seq: 0, opus: Data(repeating: 0, count: 1_276), now: start)
        playout.enqueue(sender: 1, seq: 0, opus: Data([0]), now: start) // 10 ms TOC.
        #expect(!playout.hasWork)

        let packets = try WatchAudio.makeTestTone(frameCount: 1)
        let tone = try #require(packets.first)
        playout.enqueue(sender: 1, seq: 0, opus: tone, now: start)
        for index in 0..<4 {
            #expect(mix(playout, at: start + .milliseconds(40 + 20 * index)).0)
        }
        #expect(!mix(playout, at: start + .milliseconds(120)).0)
        #expect(!playout.hasWork)

        let resumed = start + .milliseconds(250)
        playout.enqueue(sender: 1, seq: 3, opus: tone, now: resumed)
        #expect(!mix(playout, at: resumed).0)
        #expect(mix(playout, at: resumed + .milliseconds(40)).0)
    }

    @Test nonisolated func encodesSyntheticMicrophoneInputOnlyDuringPTT() throws {
        let input = try #require(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let output = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: input, frameCapacity: 640))
        buffer.frameLength = 640
        let pcm = try #require(buffer.floatChannelData?[0])
        for index in 0..<640 {
            pcm[index] = 0.25 * sin(2 * Float.pi * 440 * Float(index) / 16_000)
        }
        let received = OSAllocatedUnfairLock(initialState: [(packet: Data, seq: UInt16)]())
        let audioReady = DispatchSemaphore(value: 0)
        let terminatorReady = DispatchSemaphore(value: 0)
        let capture = try WatchAudioCapture { packet, seq in
            received.withLock { $0.append((packet, seq)) }
            if packet.isEmpty { terminatorReady.signal() } else { audioReady.signal() }
        }
        defer { capture.invalidate() }

        let tap = try capture.makeTap(input: input, output: output)
        let time = AVAudioTime(sampleTime: 0, atRate: 16_000)
        tap(buffer, time)
        capture.setTransmitting(true)
        tap(buffer, time)
        try #require(audioReady.wait(timeout: .now() + .seconds(1)) == .success)
        capture.setTransmitting(false)
        tap(buffer, time)
        try #require(terminatorReady.wait(timeout: .now() + .seconds(1)) == .success)
        try #require(terminatorReady.wait(timeout: .now() + .seconds(1)) == .success)

        let spurt = received.withLock { $0 }
        let voice = spurt.dropLast(2)
        #expect((1...2).contains(voice.count))
        #expect(voice.allSatisfy { WatchOpus.isVoicePacket($0.packet) })
        #expect(voice.map(\.seq) == voice.indices.map { UInt16(2 * $0) })
        #expect(spurt.suffix(2).allSatisfy { $0.packet.isEmpty && $0.seq == UInt16(2 * voice.count) })
    }

    private func mix(_ playout: WatchAudioPlayout, at time: ContinuousClock.Instant) -> (Bool, [Float]) {
        var pcm = [Float](repeating: 0, count: WatchOpus.samples)
        let audible = pcm.withUnsafeMutableBufferPointer { playout.mix(at: time, into: $0) }
        return (audible, pcm)
    }

    private func rms(_ samples: [Float]) -> Float {
        sqrt(samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count))
    }

    private func toneAmplitude(_ samples: [Float], hz: Double) -> Double {
        let phase = 2 * Double.pi * hz / Double(WatchOpus.rate)
        var real = 0.0
        var imaginary = 0.0
        for (index, sample) in samples.enumerated() {
            real += Double(sample) * cos(phase * Double(index))
            imaginary += Double(sample) * sin(phase * Double(index))
        }
        return 2 * hypot(real, imaginary) / Double(samples.count)
    }
}
