// The transmit gate: decides, per 20 ms capture frame, whether the frame is
// sent. Voice activity (hysteresis + release), push-to-talk, mute, and a
// pre-roll of frames from just before the gate opened so the first syllable
// is not clipped. Closing the gate makes the encoder send a terminator
// (twice).
//
// A faithful port of web/src/audio/gate.ts; Tests/NeoAudioTests/GateTests.swift
// carries its test vectors. Runs on the TX thread (not real-time).

import Foundation

public enum GateLevels {
    /// Below this the reading is room tone and not worth acting on at all.
    public static let floorDb: Double = -70
    /// The gate closes only this far below the open threshold (hysteresis).
    public static let closeMarginDb: Double = 4
    /// At or above this a frame counts as clipping.
    public static let clipDb: Double = -3
    /// The level meter's scale: `levelMinDb` at the left edge, `levelMaxDb` at the right.
    public static let levelMinDb: Double = -60
    public static let levelMaxDb: Double = -6
    /// Duration of one gate frame.
    public static let frameMs: Double = 20

    /// RMS (linear, 0..1) to dBFS, floored at `floorDb`.
    public static func dbFromRms(_ rms: Double) -> Double {
        if rms <= 0 { return floorDb }
        return max(floorDb, 20 * log10(rms))
    }

    /// RMS of a frame, in dBFS.
    public static func frameDb(_ pcm: UnsafeBufferPointer<Float>) -> Double {
        var sum = 0.0
        for v in pcm { sum += Double(v) * Double(v) }
        return dbFromRms(pcm.isEmpty ? 0 : (sum / Double(pcm.count)).squareRoot())
    }

    public static func frameDb(_ pcm: [Float]) -> Double {
        pcm.withUnsafeBufferPointer { frameDb($0) }
    }

    /// dBFS to a 0..1 position on the meter (not clamped).
    public static func dbToFraction(_ db: Double) -> Double {
        (db - levelMinDb) / (levelMaxDb - levelMinDb)
    }

    /// A 0..1 meter position to dBFS.
    public static func fractionToDb(_ fraction: Double) -> Double {
        levelMinDb + fraction * (levelMaxDb - levelMinDb)
    }
}

public enum GateMode: String, Sendable, Codable, CaseIterable {
    case vad
    case ptt
    case pttMute = "ptt-mute"
}

public struct GateOptions: Sendable, Equatable {
    public var mode: GateMode
    public var thresholdDb: Double
    public var releaseMs: Double
    /// Frames kept from before opening (default 2 = 40 ms).
    public var preRollFrames: Int
    /// VAD only opens on frames that also sound like speech (automatic audio).
    public var requireVoiced: Bool

    public init(mode: GateMode = .vad, thresholdDb: Double = -40, releaseMs: Double = 300,
                preRollFrames: Int = 2, requireVoiced: Bool = false) {
        self.mode = mode
        self.thresholdDb = thresholdDb
        self.releaseMs = releaseMs
        self.preRollFrames = preRollFrames
        self.requireVoiced = requireVoiced
    }
}

/// The gate's verdict for one frame.
public struct GateDecision {
    /// Frames to encode now, oldest first: pre-roll on opening, else the frame itself.
    public var send: [[Float]]
    /// The gate just closed: the encoder sends a terminator.
    public var closed: Bool
    public var open: Bool
}

/// Per-frame transmit gate (see web/src/audio/gate.ts for the rules).
///
/// Hysteresis: closing needs the level `closeMarginDb` below the threshold.
/// Release: the gate stays open `releaseMs` after the level drops. Frames in
/// the hysteresis band neither open the gate nor restart the release clock
/// once it is running; a frame at or above the threshold stops it.
/// With `requireVoiced`, an unvoiced frame counts as silence however loud.
/// Modes: vad; ptt (with pre-roll); ptt-mute (no pre-roll). Mute overrides
/// everything and clears the pre-roll.
public final class Gate {
    private var options: GateOptions
    private var pttDown = false
    private var muted = false
    private var isOpen = false
    /// ms the level has been below the close level, or -1 when not counting.
    private var belowMs: Double = -1
    private var preRoll: [[Float]] = []

    public init(_ options: GateOptions) {
        self.options = options
    }

    public var currentOptions: GateOptions { options }

    /// Retune without losing state.
    public func configure(_ change: (inout GateOptions) -> Void) {
        change(&options)
        let limit = preRollLimit()
        if preRoll.count > limit { preRoll.removeFirst(preRoll.count - limit) }
    }

    public func configure(_ options: GateOptions) {
        configure { $0 = options }
    }

    /// Push-to-talk key state and mute; both override VAD.
    public func setManual(pttDown: Bool? = nil, muted: Bool? = nil) {
        if let pttDown { self.pttDown = pttDown }
        if let muted {
            self.muted = muted
            if muted { preRoll.removeAll(keepingCapacity: true) }
        }
    }

    public var open: Bool { isOpen }

    /// Close and forget the pre-roll (e.g. capture restarted); returns whether it was open.
    @discardableResult
    public func reset() -> Bool {
        let was = isOpen
        isOpen = false
        belowMs = -1
        preRoll.removeAll(keepingCapacity: true)
        return was
    }

    /// Feed one 20 ms frame, its level and whether it sounds like speech.
    public func push(_ pcm: [Float], db: Double, voiced: Bool = true) -> GateDecision {
        if wantOpen(db: db, voiced: voiced) {
            if isOpen { return GateDecision(send: [pcm], closed: false, open: true) }
            isOpen = true
            var send = preRoll
            send.append(pcm)
            preRoll.removeAll(keepingCapacity: true)
            return GateDecision(send: send, closed: false, open: true)
        }
        let closed = isOpen
        isOpen = false
        belowMs = -1
        if !muted {
            preRoll.append(pcm)
            let limit = preRollLimit()
            if preRoll.count > limit { preRoll.removeFirst(preRoll.count - limit) }
        }
        return GateDecision(send: [], closed: closed, open: false)
    }

    private func preRollLimit() -> Int {
        options.mode == .pttMute ? 0 : max(0, options.preRollFrames)
    }

    private func wantOpen(db dbIn: Double, voiced: Bool) -> Bool {
        if muted { return false }
        if options.mode != .vad { return pttDown }
        var db = dbIn
        // Not speech: as good as silence, so typing cannot hold the gate in its hysteresis band either.
        if options.requireVoiced && !voiced { db = -.infinity }
        let threshold = options.thresholdDb
        if db >= threshold {
            belowMs = -1
            return true
        }
        if !isOpen { return false }
        if belowMs < 0 {
            if db >= threshold - GateLevels.closeMarginDb { return true } // hysteresis band
            belowMs = 0
        }
        belowMs += GateLevels.frameMs
        if belowMs <= options.releaseMs { return true }
        if db < threshold - GateLevels.closeMarginDb { return false }
        // Release ran out inside the band: keep going and wait for a clear drop.
        belowMs = -1
        return true
    }
}
