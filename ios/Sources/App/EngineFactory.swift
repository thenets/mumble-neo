// Which engine this launch runs on. The iPhone counterpart of the
// EngineFactory in macos/Sources/NeoApp/LaunchOptions.swift (NeoApp is
// macOS only): FakeEngine with NEO_FAKE; otherwise the live stack (libneo,
// NeoAudio, NeoVideo through NeoLive), which does not build for iOS yet, so
// for now the join screen on FakeEngine's `join` scenario.

import Foundation
import NeoKit

@MainActor
enum EngineFactory {
    struct Made {
        var engine: Engine
        var scenario: FakeScenario?
        /// Whether this is the live engine (the Keychain and the trust store
        /// then hold passwords and pins; a fake run keeps them in memory).
        var live: Bool
    }

    static func make(_ o: LaunchOptions) -> Made {
        if let scenario = o.fake { return Made(engine: scenario.makeEngine(), scenario: scenario, live: false) }
        // LIVE: build the live stack here once NeoLive compiles for iOS, as
        // macOS does: the identity key (IdentityStore.loadOrCreate over
        // KeychainKeyStorage, MemoryKeyStorage when o.ephemeral), then
        //   let parts = try LiveStack.make(identity: key, clientVersion: version,
        //                                  audio: AudioController.Options.fromEnvironment(),
        //                                  cameras: AVCameraDevices())
        //   return Made(engine: parts.engine, scenario: nil, live: true)
        // keeping parts.audio and parts.camera on AppContext (the device
        // lists, the camera bridge), and falling back to the fake join screen
        // below when it throws.
        warn("the live engine is not available on iOS yet; running on the fake join screen")
        return Made(engine: FakeScenario.join.makeEngine(), scenario: .join, live: false)
    }

    static func warn(_ text: String) {
        FileHandle.standardError.write(Data("mumble-neo: \(text)\n".utf8))
    }
}
