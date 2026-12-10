// The output mixer (render thread) and the capture sink (input thread): the
// only code that runs on Core Audio's real-time threads. See RealTime.swift
// for the rules; everything here is trivial structs over raw memory.
//
// Mixer: one slot per remote speaker (assigned by the decode thread), each an
// SPSC ring the decode thread fills with playout output at the output rate.
// Per slot an atomic target gain (local volume, local mute, priority duck,
// computed off the real-time thread as in web/src/audio/graph.ts) that the
// render thread glides toward with a 15 ms time constant (no zipper noise).
// Then output volume and the soft limiter (the same knee as autoLevel's).
// Deafen gives silence (the slots are still drained).

import CoreAudio
import Synchronization

public enum MixerTuning {
    /// Speaker slots (a 64-bit talking bitmap covers them).
    public static let slots = 64
    /// Samples per slot ring (~170 ms at 48 kHz).
    public static let slotCapacity = 8192
    /// Largest render quantum handled in one pass; bigger ones are split.
    public static let maxFrames = 4096
    /// Gain changes glide with this time constant, s (graph.ts GLIDE_S).
    public static let glideS = 0.015
    /// Gain applied to everyone else while a priority speaker talks (~ -10 dB, graph.ts DUCK_GAIN).
    public static let duckGain: Float = 0.3
}

/// The per-slot gain the web's AudioGraph.gainOf computes: muted gives 0,
/// else the local volume, ducked while a priority speaker other than this
/// one talks.
public func speakerGain(volume: Float, muted: Bool, priorityTalking: Bool, isPriority: Bool) -> Float {
    if muted { return 0 }
    let ducked = priorityTalking && !isPriority
    return max(0, volume) * (ducked ? MixerTuning.duckGain : 1)
}

/// What the render thread holds: pointers only.
public struct MixerCore: @unchecked Sendable {
    let slotCount: Int
    let rings: UnsafeMutablePointer<SPSCRing>
    /// 1 while the decode thread has a speaker in the slot.
    let active: UnsafeMutablePointer<Atomic<UInt32>>
    /// 1: jump to the target gain instead of gliding (a new speaker in the slot).
    let snap: UnsafeMutablePointer<Atomic<UInt32>>
    let target: UnsafeMutablePointer<Atomic<UInt32>>
    /// Render-thread-only.
    let current: UnsafeMutablePointer<Float>
    let scratch: UnsafeMutablePointer<Float>
    let control: UnsafeMutablePointer<Atomic<UInt32>> // see Control
    /// Optional tap of the mixed output (NEO_TEST_RECORD); mask 0 = none.
    let record: UnsafeMutablePointer<SPSCRing?>

    enum Control: Int {
        case outputVolume = 0, deafened, glideAlpha, lastFrames, renders, silent
        static let count = 6
    }

    @inline(__always) func ctl(_ c: Control) -> UnsafeMutablePointer<Atomic<UInt32>> { control + c.rawValue }

    @inline(__always) public func ring(_ slot: Int) -> SPSCRing { rings[slot] }

    /// Render n mono samples into out. Real-time safe.
    public func render(_ out: UnsafeMutablePointer<Float>, _ n: Int) {
        var done = 0
        while done < n {
            let m = min(n - done, MixerTuning.maxFrames)
            renderChunk(out + done, m)
            done += m
        }
        ctl(.lastFrames).pointee.store(UInt32(min(n, Int(UInt32.max))), ordering: .relaxed)
        ctl(.renders).pointee.wrappingAdd(1, ordering: .relaxed)
    }

    @inline(__always)
    private func renderChunk(_ out: UnsafeMutablePointer<Float>, _ n: Int) {
        out.update(repeating: 0, count: n)
        let deaf = ctl(.deafened).pointee.load(ordering: .relaxed) != 0
        let alpha = Float(bitPattern: ctl(.glideAlpha).pointee.load(ordering: .relaxed))
        for s in 0..<slotCount where active[s].load(ordering: .acquiring) != 0 {
            let got = rings[s].read(scratch, n)
            if deaf || got == 0 { continue }
            let t = Float(bitPattern: target[s].load(ordering: .relaxed))
            var g = current[s]
            if snap[s].exchange(0, ordering: .relaxed) != 0 { g = t }
            for i in 0..<got {
                g += (t - g) * alpha
                out[i] += scratch[i] * g
            }
            current[s] = g
        }
        if deaf {
            out.update(repeating: 0, count: n)
        } else {
            let vol = Float(bitPattern: ctl(.outputVolume).pointee.load(ordering: .relaxed))
            for i in 0..<n { out[i] = SoftClip.limit(out[i] * vol) }
        }
        if let rec = record.pointee { rec.write(out, n) }
        // Silent output (test mode's NEO_TEST_SILENT): the recording above
        // keeps the mix, the device gets zeros.
        if ctl(.silent).pointee.load(ordering: .relaxed) != 0 { out.update(repeating: 0, count: n) }
    }

    /// Render into an AudioBufferList (any channel count, interleaved or
    /// not): the mono mix goes to every channel. Real-time safe.
    public func render(into abl: UnsafeMutablePointer<AudioBufferList>, frames n: Int) {
        let list = UnsafeMutableAudioBufferListPointer(abl)
        guard list.count > 0, let first = list[0].mData else { return }
        let mono = first.assumingMemoryBound(to: Float.self)
        let ch0 = Int(list[0].mNumberChannels)
        if ch0 <= 1 {
            render(mono, n)
            for b in 1..<list.count {
                if let d = list[b].mData { d.assumingMemoryBound(to: Float.self).update(from: mono, count: n) }
            }
        } else {
            // Interleaved: mix into the scratch-sized tail first, then spread.
            var done = 0
            while done < n {
                let m = min(n - done, MixerTuning.maxFrames)
                let tmp = scratch + MixerTuning.maxFrames // second half of scratch
                render(tmp, m)
                for i in 0..<m {
                    for c in 0..<ch0 { mono[(done + i) * ch0 + c] = tmp[i] }
                }
                done += m
            }
        }
    }
}

/// Owns the mixer's memory and is the non-real-time side's handle on it:
/// the decode thread assigns slots and sets gains; the controller sets output
/// volume and deafen.
public final class MixerStorage: @unchecked Sendable {
    public let core: MixerCore
    private let ringStorage: [SPSCRingStorage]
    private var recordStorage: SPSCRingStorage?

    public init(slots: Int = MixerTuning.slots, slotCapacity: Int = MixerTuning.slotCapacity) {
        ringStorage = (0..<slots).map { _ in SPSCRingStorage(capacity: slotCapacity) }
        let rings = UnsafeMutablePointer<SPSCRing>.allocate(capacity: slots)
        for i in 0..<slots { (rings + i).initialize(to: ringStorage[i].ring) }
        let active = UnsafeMutablePointer<Atomic<UInt32>>.allocate(capacity: slots)
        let snap = UnsafeMutablePointer<Atomic<UInt32>>.allocate(capacity: slots)
        for i in 0..<slots {
            (active + i).initialize(to: Atomic(0))
            (snap + i).initialize(to: Atomic(1))
        }
        let target = AtomicFloatRef.allocate(slots, initial: 1)
        let current = UnsafeMutablePointer<Float>.allocate(capacity: slots)
        current.initialize(repeating: 1, count: slots)
        let scratch = UnsafeMutablePointer<Float>.allocate(capacity: 2 * MixerTuning.maxFrames)
        scratch.initialize(repeating: 0, count: 2 * MixerTuning.maxFrames)
        let control = UnsafeMutablePointer<Atomic<UInt32>>.allocate(capacity: MixerCore.Control.count)
        for i in 0..<MixerCore.Control.count { (control + i).initialize(to: Atomic(0)) }
        let record = UnsafeMutablePointer<SPSCRing?>.allocate(capacity: 1)
        record.initialize(to: nil)
        core = MixerCore(slotCount: slots, rings: rings, active: active, snap: snap, target: target,
                         current: current, scratch: scratch, control: control, record: record)
        setOutputVolume(1)
        setOutputRate(48_000)
    }

    deinit {
        core.rings.deinitialize(count: core.slotCount)
        core.rings.deallocate()
        core.active.deinitialize(count: core.slotCount)
        core.active.deallocate()
        core.snap.deinitialize(count: core.slotCount)
        core.snap.deallocate()
        AtomicFloatRef.free(core.target, core.slotCount)
        core.current.deallocate()
        core.scratch.deallocate()
        core.control.deinitialize(count: MixerCore.Control.count)
        core.control.deallocate()
        core.record.deinitialize(count: 1)
        core.record.deallocate()
    }

    public var slotCount: Int { core.slotCount }

    // Controller side.
    public func setOutputVolume(_ v: Float) {
        core.ctl(.outputVolume).pointee.store(max(0, v).bitPattern, ordering: .relaxed)
    }

    public func setDeafened(_ on: Bool) { core.ctl(.deafened).pointee.store(on ? 1 : 0, ordering: .relaxed) }

    /// Zeros to the device after the record tap (NEO_TEST_SILENT).
    public func setSilent(_ on: Bool) { core.ctl(.silent).pointee.store(on ? 1 : 0, ordering: .relaxed) }
    public var silent: Bool { core.ctl(.silent).pointee.load(ordering: .relaxed) != 0 }
    public var deafened: Bool { core.ctl(.deafened).pointee.load(ordering: .relaxed) != 0 }

    /// The rate the render thread runs at (sets the glide coefficient).
    public func setOutputRate(_ rate: Double) {
        let alpha = Float(1 - exp(-1 / (MixerTuning.glideS * rate)))
        core.ctl(.glideAlpha).pointee.store(alpha.bitPattern, ordering: .relaxed)
    }

    /// Frames in the last render call (the decode thread fills rings to a
    /// multiple of it).
    public var lastRenderFrames: Int { Int(core.ctl(.lastFrames).pointee.load(ordering: .relaxed)) }
    public var renderCount: UInt32 { core.ctl(.renders).pointee.load(ordering: .relaxed) }

    /// Tap the mixed output into a ring (call while no engine runs).
    public func enableRecording(capacity: Int) -> SPSCRing {
        let s = SPSCRingStorage(capacity: capacity)
        recordStorage = s
        core.record.pointee = s.ring
        return s.ring
    }

    // Decode-thread side.
    public func activate(slot: Int, gain: Float) {
        core.target[slot].store(gain.bitPattern, ordering: .relaxed)
        core.snap[slot].store(1, ordering: .relaxed)
        core.active[slot].store(1, ordering: .releasing)
    }

    public func deactivate(slot: Int) { core.active[slot].store(0, ordering: .releasing) }

    public func setGain(slot: Int, _ g: Float) { core.target[slot].store(g.bitPattern, ordering: .relaxed) }
    public func gain(slot: Int) -> Float { Float(bitPattern: core.target[slot].load(ordering: .relaxed)) }
}

// MARK: - capture sink

/// The input side's real-time half: downmix whatever the input bus delivers
/// to mono and push it into the capture ring for the TX thread.
public struct CaptureSink: @unchecked Sendable {
    public let ring: SPSCRing
    /// Samples dropped because the TX thread fell behind (counter).
    let overruns: UnsafeMutablePointer<Atomic<Int>>

    /// `firstChannelOnly`: take channel 0 instead of the mean of all
    /// channels (voice processing puts the processed voice there).
    public func write(_ abl: UnsafePointer<AudioBufferList>, frames n: Int, firstChannelOnly: Bool = false) {
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: abl))
        let buffers = list.count
        guard buffers > 0, let d0 = list[0].mData else { return }
        let ch0 = max(1, Int(list[0].mNumberChannels))
        let p0 = UnsafePointer(d0.assumingMemoryBound(to: Float.self))
        var written: Int
        if ch0 == 1 && (buffers == 1 || firstChannelOnly) {
            written = ring.write(p0, n)
        } else if firstChannelOnly {
            written = ring.write(count: n) { i in p0[i * ch0] }
        } else if buffers == 1 {
            let inv = 1 / Float(ch0)
            written = ring.write(count: n) { i in
                var s: Float = 0
                for c in 0..<ch0 { s += p0[i * ch0 + c] }
                return s * inv
            }
        } else {
            let inv = 1 / Float(buffers)
            written = ring.write(count: n) { i in
                var s: Float = 0
                for b in 0..<buffers {
                    if let d = list[b].mData { s += d.assumingMemoryBound(to: Float.self)[i] }
                }
                return s * inv
            }
        }
        if written < n { overruns.pointee.wrappingAdd(n - written, ordering: .relaxed) }
    }
}

public final class CaptureStorage: @unchecked Sendable {
    private let ringStorage: SPSCRingStorage
    public let sink: CaptureSink

    public init(capacity: Int = 1 << 15) {
        ringStorage = SPSCRingStorage(capacity: capacity)
        let o = UnsafeMutablePointer<Atomic<Int>>.allocate(capacity: 1)
        o.initialize(to: Atomic(0))
        sink = CaptureSink(ring: ringStorage.ring, overruns: o)
    }

    deinit {
        sink.overruns.deinitialize(count: 1)
        sink.overruns.deallocate()
    }

    public var ring: SPSCRing { sink.ring }
    public var overruns: Int { sink.overruns.pointee.load(ordering: .relaxed) }
}

import Foundation
