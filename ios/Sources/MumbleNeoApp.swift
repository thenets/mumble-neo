// Mumble Neo for iPhone: the app over the shared package (../macos), on the
// live engine (libneo, NeoAudio, NeoVideo through NeoLive) or FakeEngine
// (NEO_FAKE). The code lives under Sources/: App (context, engine factory,
// launch switches, navigation, the root view), Join, Call (home, voice
// dock, member sheet, cameras), Chat, Settings, Audio (the audio session's
// state in the UI), TestMode (NeoTestMode's host) and Shared (small things
// the screens share; the look is NeoUI's). docs/ios.md describes the app.
//
// At launch it prints one line to stdout, the first of the test mode's
// "neotest <word> key=value…" lines (macos/Sources/NeoTestMode/TestMode.swift):
//
//   neotest ready version=<libneo version>
//
// with spaces in a value written as underscores, as TestMode.say does.
import Foundation
import NeoKit
import NeoUI
import SwiftUI
import UIKit

@main
struct MumbleNeoApp: App {
    @State private var context: AppContext
    @Environment(\.scenePhase) private var scenePhase
    #if WATCH_COMPANION
    private let watchConfiguration: PhoneWatchConfigurationPublisher?
    #endif

    init() {
        let version = LibNeoClient.version.replacingOccurrences(of: " ", with: "_")
        FileHandle.standardOutput.write(Data("neotest ready version=\(version)\n".utf8))
        let context = AppContext()
        _context = State(initialValue: context)
        #if WATCH_COMPANION
        watchConfiguration = context.launch.ephemeral ? nil : PhoneWatchConfigurationPublisher(model: context.model)
        watchConfiguration?.start()
        #endif
        context.start()
        // Leave the server cleanly when the system ends the app (it rarely
        // says so; a suspended app is just killed), as macOS's
        // applicationWillTerminate does.
        NotificationCenter.default.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { context.model.engine.dispose() }
        }
    }

    var body: some Scene {
        WindowGroup {
            RootView(appearance: context.launch.appearance, landscape: context.launch.landscape)
                .environment(context.model)
                .environment(context.nav)
                .environment(context.blobs)
                .environment(context.cameraFrames)
                .environment(context.phoneAudio)
                .environment(\.phoneAudioDevices, context.devices)
        }
        .onChange(of: scenePhase) { _, phase in
            // The audio keeps running in the background (UIBackgroundModes
            // audio); coming back may find the microphone allowed.
            if phase == .active {
                context.phoneAudio?.appBecameActive()
                #if WATCH_COMPANION
                watchConfiguration?.refresh()
                #endif
            }
        }
    }
}
