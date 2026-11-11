// The audio side of LiveEngine, as NeoKit sees it. NeoKit does not import
// NeoAudio (the two share type names, and NeoKit's tests need no audio
// stack): NeoLive's AudioBridge implements this over NeoAudio's
// AudioController, and its LibNeoVoicePort carries the voice itself
// (TX thread -> NeoCore.sendVoice, on_voice -> the decode inbox) without
// going through the main actor at all.

import Foundation

@MainActor
public protocol LiveAudio: AnyObject {
    /// Open the devices and start the TX and decode threads (on connect).
    func start()
    /// Stop everything (back on the join screen).
    func stop()
    var micStatus: MicStatus { get }
    func retryMic()

    /// Your session (nil: not connected): never shown as talking from received audio.
    func setSelfSession(_ session: SessionID?)
    /// Who has which identity; local volumes and mutes are kept by fingerprint.
    func bind(session: SessionID, fingerprint: String?)
    func removeSession(_ session: SessionID)
    /// A new roster (after a sync): forget every session.
    func resetSessions()
    func setPrioritySpeakers(_ sessions: Set<SessionID>)
    /// The Opus bitrate for the server's ServerConfig.max_bandwidth.
    func setBitrate(_ bps: Int32)

    /// Nothing is sent (self mute, server mute or suppress).
    func setMuted(_ on: Bool)
    /// Nothing is heard (self deafen or server deafen).
    func setDeafened(_ on: Bool)
    /// 0 your channel, 1..30 a voice target, 31 loopback.
    func setTarget(_ target: UInt32)
    func setPushToTalk(_ down: Bool)

    func setGate(_ config: GateConfig)
    func setCapture(_ config: CaptureConfig)
    func setDevices(_ devices: DeviceSettings)
    func setPlayout(_ settings: PlayoutSettings)
    func setLocal(_ session: SessionID, _ settings: LocalUserSettings)

    /// The TX side's counters for EngineStats.
    var transmitStats: (framesEncoded: Int, gateOpen: Bool, inputDb: Double) { get }

    /// Talking edges, levels (about 20 Hz) and mic changes, on the main actor.
    var onEvent: (@MainActor (EngineEvent) -> Void)? { get set }
}

/// No audio at all: tests, and a build that cannot open devices.
@MainActor
public final class SilentAudio: LiveAudio {
    public private(set) var started = false
    public private(set) var muted = false
    public private(set) var deafened = false
    public private(set) var target: UInt32 = 0
    public private(set) var selfSession: SessionID?
    public private(set) var bound: [SessionID: String?] = [:]
    public private(set) var bitrate: Int32 = 0
    public private(set) var priority: Set<SessionID> = []
    public var onEvent: (@MainActor (EngineEvent) -> Void)?

    public init() {}

    public func start() { started = true }
    public func stop() { started = false }
    public var micStatus: MicStatus { .off }
    public func retryMic() {}
    public func setSelfSession(_ session: SessionID?) { selfSession = session }
    public func bind(session: SessionID, fingerprint: String?) { bound[session] = fingerprint }
    public func removeSession(_ session: SessionID) { bound[session] = nil }
    public func resetSessions() { bound = [:] }
    public func setPrioritySpeakers(_ sessions: Set<SessionID>) { priority = sessions }
    public func setBitrate(_ bps: Int32) { bitrate = bps }
    public func setMuted(_ on: Bool) { muted = on }
    public func setDeafened(_ on: Bool) { deafened = on }
    public func setTarget(_ target: UInt32) { self.target = target }
    public func setPushToTalk(_ down: Bool) {}
    public func setGate(_ config: GateConfig) {}
    public func setCapture(_ config: CaptureConfig) {}
    public func setDevices(_ devices: DeviceSettings) {}
    public func setPlayout(_ settings: PlayoutSettings) {}
    public func setLocal(_ session: SessionID, _ settings: LocalUserSettings) {}
    public var transmitStats: (framesEncoded: Int, gateOpen: Bool, inputDb: Double) { (0, false, -100) }
}

public enum Bitrate {
    public static let `default`: Int32 = 40_000
    static let min: Int32 = 6_000
    static let max: Int32 = 128_000
    /// Bytes of overhead per packet the server counts against max_bandwidth.
    static let packetOverhead: Int32 = 104

    /// web/src/audio/encoder.ts bitrateFor: the default, capped by the
    /// server's per-user bandwidth (less the packet overhead at 50 frames/s).
    public static func forServer(maxBandwidth: UInt32, requested: Int32 = Bitrate.default) -> Int32 {
        var b = Int64(requested)
        if maxBandwidth > 0 { b = Swift.min(b, Int64(maxBandwidth) - Int64(packetOverhead) * 8 * 50) }
        return Int32(Swift.max(Int64(min), Swift.min(Int64(max), b)))
    }
}
