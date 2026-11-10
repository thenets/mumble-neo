// The seam between the audio pipeline and the network core (libneo), wired
// in Phase 2:
//
//   TX thread --VoicePort.sendVoice--> neo_send_voice
//   on_voice  --VoiceReceiver.voiceArrived--> inbox --> decode thread
//
// NeoAudio does not import LibNeo: Phase 2's LiveEngine implements VoicePort
// over a neo_handle and forwards its on_voice callback to the receiver the
// AudioController registers with setVoiceReceiver.

import Synchronization

/// The T and P bits of a voice frame (libneo.h NEO_VOICE_*).
public struct VoiceFlags: OptionSet, Sendable, Hashable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }
    /// Last frame of a talk spurt; the Opus payload is empty.
    public static let terminator = VoiceFlags(rawValue: 0x1)
    /// A position comes with the frame.
    public static let positional = VoiceFlags(rawValue: 0x2)
}

/// Voice targets for sendVoice (libneo.h NEO_TARGET_*): 0 your channel,
/// 1..30 a VoiceTargetSet id, 31 loopback (the server echoes it back).
public enum VoiceTarget {
    public static let channel: UInt8 = 0
    public static let loopback: UInt8 = 31
}

/// Why a received frame is heard (libneo.h NEO_CONTEXT_*).
public enum VoiceContext: UInt8, Sendable, Hashable {
    case normal = 0
    case shout = 1
    case whisper = 2
    case listen = 3
    case loopback = 31

    public init(wire: UInt8) { self = VoiceContext(rawValue: wire) ?? .normal }
}

/// neo_send_voice's answer.
public enum VoiceSendResult: Sendable, Equatable {
    /// Sealed and handed to the transport (NEO_OK).
    case sent
    /// The transport cannot take it now; the frame was dropped (NEO_EWAIT).
    case wait
    /// No session or no E2EE sender key yet (NEO_ENOTSYNCED).
    case notSynced
}

/// One outbound 20 ms frame. The Opus bytes are valid only during the call.
public struct OutboundVoiceFrame {
    public var target: UInt8
    /// 10 ms units, +2 per frame.
    public var seq: UInt16
    public var flags: VoiceFlags
    /// x right, y up, z forward, metres; set with `.positional`.
    public var pos: SIMD3<Float>?
    public var opus: UnsafeBufferPointer<UInt8>

    public init(target: UInt8, seq: UInt16, flags: VoiceFlags, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) {
        self.target = target
        self.seq = seq
        self.flags = flags
        self.pos = pos
        self.opus = opus
    }
}

/// One received, decrypted frame, as libneo's neo_voice_frame. The Opus
/// bytes are valid only during the call.
public struct InboundVoiceFrame {
    public var sender: UInt32
    public var context: UInt8
    public var flags: VoiceFlags
    public var seq: UInt16
    public var pos: SIMD3<Float>?
    public var opus: UnsafeBufferPointer<UInt8>
    /// libneo's monotonic receive time (compare only with other values of it).
    public var recvMonoNs: UInt64
    /// It came on the reliable fallback stream rather than as a datagram.
    public var viaStream: Bool

    public init(sender: UInt32, context: UInt8, flags: VoiceFlags, seq: UInt16, pos: SIMD3<Float>?,
                opus: UnsafeBufferPointer<UInt8>, recvMonoNs: UInt64, viaStream: Bool) {
        self.sender = sender
        self.context = context
        self.flags = flags
        self.seq = seq
        self.pos = pos
        self.opus = opus
        self.recvMonoNs = recvMonoNs
        self.viaStream = viaStream
    }
}

/// Where received voice goes. AudioController implements it; voiceArrived
/// copies the frame into a lock-protected inbox and returns at once, so it is
/// safe to call from libneo's on_voice on any thread, concurrently. Never
/// call it from a real-time thread.
public protocol VoiceReceiver: AnyObject, Sendable {
    func voiceArrived(_ frame: InboundVoiceFrame)
}

/// The network side of voice. Phase 2 implements it over libneo.
public protocol VoicePort: AnyObject, Sendable {
    /// Seal and send one frame (neo_send_voice). Called from the TX thread
    /// (never a real-time one); must not block.
    func sendVoice(_ frame: OutboundVoiceFrame) -> VoiceSendResult
    /// Start (or with nil stop) delivering received frames to `receiver`.
    func setVoiceReceiver(_ receiver: VoiceReceiver?)
}

/// A VoicePort with no network: every sent frame comes straight back as if
/// the server had looped it (sender `session`, context loopback). For the
/// audio diagnostics and tests.
public final class LoopbackVoicePort: VoicePort {
    private let receiver = Mutex<VoiceReceiver?>(nil)
    public let session: UInt32
    private let counters = Mutex<(sent: Int, terminators: Int)>((0, 0))

    public init(session: UInt32 = 0xFFFF_FFFF) { self.session = session }

    public func setVoiceReceiver(_ r: VoiceReceiver?) { receiver.withLock { $0 = r } }

    public func sendVoice(_ f: OutboundVoiceFrame) -> VoiceSendResult {
        counters.withLock {
            $0.sent += 1
            if f.flags.contains(.terminator) { $0.terminators += 1 }
        }
        let r = receiver.withLock { $0 }
        r?.voiceArrived(InboundVoiceFrame(sender: session, context: VoiceContext.loopback.rawValue, flags: f.flags,
                                          seq: f.seq, pos: f.pos, opus: f.opus, recvMonoNs: monoNanos(),
                                          viaStream: false))
        return .sent
    }

    public var sentFrames: Int { counters.withLock { $0.sent } }
    public var sentTerminators: Int { counters.withLock { $0.terminators } }
}

/// A received frame copied out of the callback, waiting for the decode thread.
public struct ReceivedVoice: Sendable {
    public var sender: UInt32
    public var context: VoiceContext
    public var flags: VoiceFlags
    public var seq: UInt16
    public var pos: SIMD3<Float>?
    public var opus: [UInt8]
    public var recvMonoNs: UInt64
    public var viaStream: Bool

    public init(_ f: InboundVoiceFrame) {
        sender = f.sender
        context = VoiceContext(wire: f.context)
        flags = f.flags
        seq = f.seq
        pos = f.pos
        opus = Array(f.opus)
        recvMonoNs = f.recvMonoNs
        viaStream = f.viaStream
    }
}

/// The lock-protected inbox between on_voice (any thread, concurrently) and
/// the decode thread. Bounded: past `limit` frames the oldest are dropped
/// (the decode thread stalled; that audio is stale anyway).
public final class VoiceInbox: Sendable {
    private let state: Mutex<(frames: [ReceivedVoice], dropped: Int)>
    public let limit: Int

    public init(limit: Int = 2048) {
        self.limit = limit
        var frames: [ReceivedVoice] = []
        frames.reserveCapacity(256)
        state = Mutex((frames, 0))
    }

    public func push(_ v: ReceivedVoice) {
        state.withLock {
            if $0.frames.count >= limit {
                $0.frames.removeFirst()
                $0.dropped += 1
            }
            $0.frames.append(v)
        }
    }

    /// Take everything queued (swapping in `spare`'s storage to avoid churn).
    public func drain(into out: inout [ReceivedVoice]) {
        out.removeAll(keepingCapacity: true)
        state.withLock { swap(&$0.frames, &out) }
    }

    public var dropped: Int { state.withLock { $0.dropped } }
}
