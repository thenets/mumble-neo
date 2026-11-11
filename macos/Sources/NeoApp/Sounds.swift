// The chat cues (message, join, leave), synthesised once by NeoKit's
// ChatSounds (a port of the web's beep.ts) and played with NSSound, on the
// system's output: they never go through the voice engine, so they are
// neither sent nor recorded.

import AppKit
import NeoKit

@MainActor
final class ChatSoundPlayer {
    private var sounds: [ChatSound: NSSound] = [:]

    func play(_ s: ChatSound) {
        let sound: NSSound
        if let cached = sounds[s] {
            sound = cached
        } else {
            guard let made = NSSound(data: ChatSounds.wav(s)) else { return }
            sounds[s] = made
            sound = made
        }
        // A cue that is still playing starts over rather than overlapping.
        if sound.isPlaying { sound.stop() }
        sound.play()
    }
}
