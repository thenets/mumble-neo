// Which engine this launch runs on. The iPhone counterpart of the
// EngineFactory in macos/Sources/NeoApp/LaunchOptions.swift (NeoApp is
// macOS only): FakeEngine with NEO_FAKE; otherwise the live stack (libneo,
// NeoAudio, NeoVideo through NeoLive's LiveStack) with the identity key from
// the Keychain (a file with NEO_IDENTITY_FILE, memory with NEO_EPHEMERAL or
// in test mode). When the live stack cannot start, the join screen on
// FakeEngine, with a line on stderr.

import Foundation
import NeoAudio
import NeoKit
import NeoLive
import NeoVideo

@MainActor
enum EngineFactory {
    struct Made {
        var engine: Engine
        var scenario: FakeScenario?
        /// The live engine's audio and cameras (nil on FakeEngine).
        var audio: AudioBridge?
        var camera: CameraBridge?
        /// Whether this is the live engine (the Keychain and the trust store
        /// then hold passwords and pins; a fake run keeps them in memory).
        var live: Bool { audio != nil }
    }

    static func make(_ o: LaunchOptions) -> Made {
        if let scenario = o.fake { return Made(engine: scenario.makeEngine(), scenario: scenario) }
        let key = identity(o)
        let audio = audioOptions(o)
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
        do {
            let parts = try LiveStack.make(identity: key, clientVersion: version, audio: audio, cameras: cameras(o))
            return Made(engine: parts.engine, scenario: nil, audio: parts.audio, camera: parts.camera)
        } catch {
            warn("cannot start the live engine (\(error)); running on the fake join screen")
            return Made(engine: FakeScenario.join.makeEngine(), scenario: .join)
        }
    }

    /// NeoAudio's options: the test hooks from the environment (or the
    /// launch arguments). The test tone replaces the microphone: no capture,
    /// no permission prompt, the host's microphone untouched on the
    /// simulator. NEO_TEST_SILENT=1 (the e2e suite sets it) keeps the
    /// speaker silent while NEO_TEST_RECORD still records the mix.
    static func audioOptions(_ o: LaunchOptions) -> AudioController.Options {
        var env = ProcessInfo.processInfo.environment
        for k in ["NEO_TEST_TONE_HZ", "NEO_TEST_RECORD", "NEO_TEST_SILENT"] where env[k] == nil {
            if let v = LaunchOptions.value(k) { env[k] = v }
        }
        var audio = AudioController.Options.fromEnvironment(env)
        if audio.testToneHz != nil { audio.captureEnabled = false }
        return audio
    }

    /// The cameras: AVFoundation's, or in test mode the synthetic test
    /// pattern (NEO_TEST_CAMERA=synthetic, the default there; =device keeps
    /// the real cameras, =off sends none), as on macOS.
    static func cameras(_ o: LaunchOptions) -> (any CameraDevices)? {
        let want = LaunchOptions.value("NEO_TEST_CAMERA")
        if want == "off" { return nil }
        if want == "synthetic" || (o.test != nil && want != "device") { return SyntheticCameraDevices() }
        return AVCameraDevices()
    }

    static func identity(_ o: LaunchOptions) -> IdentityKey {
        let storage: KeyStorage =
            if let f = o.identityFile { FileKeyStorage(url: URL(fileURLWithPath: f)) }
            else if o.ephemeral { MemoryKeyStorage() }
            else { KeychainKeyStorage() }
        do {
            return try IdentityStore.loadOrCreate(storage)
        } catch {
            // The Keychain refused: a key for this launch only, so the app
            // still works; the next launch tries again.
            warn("cannot keep the identity key (\(error)); using a temporary one")
            return (try? IdentityStore.loadOrCreate(MemoryKeyStorage()))!
        }
    }

    static func warn(_ text: String) {
        FileHandle.standardError.write(Data("mumble-neo: \(text)\n".utf8))
    }
}
