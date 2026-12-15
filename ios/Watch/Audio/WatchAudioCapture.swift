import AVFAudio
import Foundation
import os

// The lock protects tap admission. The worker owns the encoder, sequence and
// converters. Only private PCM copies are passed from the tap to the worker.
final class WatchAudioCapture: @unchecked Sendable {
    private struct Gate {
        var valid = true
        var transmitting = false
        var generation: UInt64 = 0
    }

    private let gate = OSAllocatedUnfairLock(initialState: Gate())
    private let slots = DispatchSemaphore(value: 3)
    private let worker = DispatchQueue(label: "WatchAudio.capture", qos: .userInitiated)
    private let encoder: WatchOpusEncoder
    private let send: @Sendable (Data, UInt16) -> Void
    private var nextSequence: UInt16 = 0
    private var sentVoice = false

    init(send: @escaping @Sendable (Data, UInt16) -> Void) throws {
        self.send = send
        encoder = try WatchOpusEncoder()
    }

    func setTransmitting(_ on: Bool) {
        gate.withLock { state in
            guard state.valid, state.transmitting != on else { return }
            state.transmitting = on
            state.generation &+= 1
            if on {
                worker.async { self.encoder.reset() }
            } else {
                worker.async { self.endSpurt() }
            }
        }
    }

    func invalidate() {
        gate.withLock { $0.valid = false }
    }

    func makeTap(input: AVAudioFormat, output: AVAudioFormat) throws -> AVAudioNodeTapBlock {
        guard let converter = AVAudioConverter(from: input, to: output) else {
            throw WatchAudioError.inputUnavailable
        }
        let resampler = WatchAudioResampler(converter: converter, format: output)
        return { [weak self] buffer, _ in
            self?.submit(buffer, resampler: resampler)
        }
    }

    private func submit(_ input: AVAudioPCMBuffer, resampler: WatchAudioResampler) {
        guard let generation = gate.withLock({ $0.valid && $0.transmitting ? $0.generation : nil }),
              slots.wait(timeout: .now()) == .success else { return }
        guard let copy = WatchAudioPCM(buffer: input) else {
            slots.signal()
            return
        }

        worker.async {
            defer { self.slots.signal() }
            guard self.isOpen(generation) else { return }
            resampler.convert(copy.buffer, generation: generation) { samples in
                guard self.isOpen(generation), let packet = try? self.encoder.encode(samples),
                      self.isOpen(generation) else { return }
                let seq = self.nextSequence
                self.nextSequence &+= 2
                self.sentVoice = true
                self.send(packet, seq)
            }
        }
    }

    private func isOpen(_ generation: UInt64) -> Bool {
        gate.withLock { $0.valid && $0.transmitting && $0.generation == generation }
    }

    private func endSpurt() {
        guard sentVoice else { return }
        sentVoice = false
        let seq = nextSequence
        nextSequence &+= 2
        guard gate.withLock({ $0.valid }) else { return }
        send(Data(), seq)
        worker.asyncAfter(deadline: .now() + .milliseconds(20)) {
            guard self.gate.withLock({ $0.valid }) else { return }
            self.send(Data(), seq)
        }
    }
}

// A one-way transfer. The tap creates the copy, then the worker reads it.
private final class WatchAudioPCM: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer

    init?(buffer input: AVAudioPCMBuffer) {
        guard input.frameLength > 0,
              let copy = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: input.frameLength) else {
            return nil
        }
        copy.frameLength = input.frameLength
        let source = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard source.count == destination.count else { return nil }
        for index in source.indices {
            guard let from = source[index].mData, let to = destination[index].mData,
                  source[index].mDataByteSize == destination[index].mDataByteSize else { return nil }
            memcpy(to, from, Int(source[index].mDataByteSize))
        }
        buffer = copy
    }
}

// Used exclusively on WatchAudioCapture.worker after construction.
private final class WatchAudioResampler: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let format: AVAudioFormat
    private var output: AVAudioPCMBuffer?
    private var frame = [Float](repeating: 0, count: WatchOpus.samples)
    private var filled = 0
    private var generation: UInt64?

    init(converter: AVAudioConverter, format: AVAudioFormat) {
        self.converter = converter
        self.format = format
    }

    func convert(_ input: AVAudioPCMBuffer, generation: UInt64, emit: ([Float]) -> Void) {
        if self.generation != generation {
            self.generation = generation
            filled = 0
            converter.reset()
        }
        let ratio = format.sampleRate / input.format.sampleRate
        let capacity = AVAudioFrameCount(ceil(Double(input.frameLength) * ratio)) + 64
        if (output?.frameCapacity ?? 0) < capacity {
            output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity)
        }
        guard let output else { return }
        output.frameLength = 0
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        guard status != .error, let samples = output.floatChannelData?[0] else { return }

        var consumed = 0
        while consumed < Int(output.frameLength) {
            let count = min(WatchOpus.samples - filled, Int(output.frameLength) - consumed)
            frame.withUnsafeMutableBufferPointer {
                $0.baseAddress!.advanced(by: filled).update(from: samples + consumed, count: count)
            }
            filled += count
            consumed += count
            if filled == WatchOpus.samples {
                emit(frame)
                filled = 0
            }
        }
    }
}
