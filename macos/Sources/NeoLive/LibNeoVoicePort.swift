// NeoAudio's VoicePort over the protocol core (NeoCore, libneo in the app):
//
//   TX thread --sendVoice--> NeoCore.sendVoice (neo_send_voice: sealed on
//                            the calling thread, so one thread in order)
//   on_voice  --coreVoice--> VoiceReceiver.voiceArrived (the decode inbox)
//
// Neither direction touches the main actor, locks only around the receiver
// pointer, and never runs on a Core Audio thread.

import Foundation
import NeoAudio
import NeoKit
import Synchronization

public final class LibNeoVoicePort: VoicePort, CoreVoiceReceiver {
    private let core: NeoCore
    private let receiver = Mutex<(any VoiceReceiver)?>(nil)
    private let counters = Mutex<(sent: Int, waits: Int, notSynced: Int, received: Int)>((0, 0, 0, 0))

    /// Registers itself as the core's voice receiver (until the core is closed).
    public init(core: NeoCore) {
        self.core = core
        core.setVoiceReceiver(self)
    }

    public func sendVoice(_ f: OutboundVoiceFrame) -> VoiceSendResult {
        let rc = core.sendVoice(target: f.target, seq: f.seq, flags: f.flags.rawValue, pos: f.pos, opus: f.opus)
        let r = Self.result(rc)
        counters.withLock {
            switch r {
            case .sent: $0.sent += 1
            case .wait: $0.waits += 1
            case .notSynced: $0.notSynced += 1
            }
        }
        return r
    }

    /// neo_send_voice's code as NeoAudio's result.
    public static func result(_ rc: Int32) -> VoiceSendResult {
        switch rc {
        case NeoResult.ok: .sent
        case NeoResult.wait: .wait
        default: .notSynced
        }
    }

    public func setVoiceReceiver(_ r: (any VoiceReceiver)?) { receiver.withLock { $0 = r } }

    public func coreVoice(_ f: CoreVoiceFrame) {
        guard let r = receiver.withLock({ $0 }) else { return }
        counters.withLock { $0.received += 1 }
        r.voiceArrived(InboundVoiceFrame(
            sender: f.sender, context: f.context, flags: VoiceFlags(rawValue: f.flags), seq: f.seq, pos: f.pos,
            opus: f.opus, recvMonoNs: f.recvMonoNs, viaStream: f.viaStream))
    }

    public var stats: (sent: Int, waits: Int, notSynced: Int, received: Int) { counters.withLock { $0 } }
}
