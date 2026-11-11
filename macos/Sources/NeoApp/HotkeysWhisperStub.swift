// lane 3.2: stand-ins for lane 3.3's AppModel.startWhisper(target:),
// stopWhisper(target:) and setPushToTalk(_:) (its TransmitArbiter), which
// the keyboard's transmit control calls (AppContext.makeTransmitKeys).
// Same signatures as lane 3.3's: delete this file when those are merged.

import NeoKit

extension AppModel {
    /// Voice to VoiceTarget `target` while a voice-target key is held.
    func startWhisper(target: UInt32) { engine.setTransmit(TransmitState(target: target)) }
    /// Release a held target (nil: everything), back to the Whisper menu's choice.
    func stopWhisper(target: UInt32? = nil) { engine.setTransmit(TransmitState(target: whisperTarget)) }
    /// The push-to-talk input.
    func setPushToTalk(_ down: Bool) { engine.setTransmit(TransmitState(pttDown: down)) }
}
