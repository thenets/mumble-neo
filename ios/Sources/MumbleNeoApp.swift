// Mumble Neo for iPhone: the app over the shared package (../macos). For
// now it runs on NeoKit alone (FakeEngine; the live engine, audio, video and
// the shared NeoUI screens follow as they build for iOS: see the LIVE and
// SHARED markers). The screens live under Sources/: App (entry, context,
// launch switches, navigation), Join, Call (home, voice dock, member sheet),
// Chat, Settings and Shared (the theme and the placeholders NeoUI replaces).
//
// At launch it prints one line to stdout, the first of the test mode's
// "neotest <word> key=value…" lines (macos/Sources/NeoApp/TestMode.swift):
//
//   neotest ready version=<libneo version>
//
// with spaces in a value written as underscores, as TestMode.say does.
import Foundation
import NeoKit
import NeoUI
import SwiftUI

@main
struct MumbleNeoApp: App {
    @State private var context: AppContext

    init() {
        let version = LibNeoClient.version.replacingOccurrences(of: " ", with: "_")
        FileHandle.standardOutput.write(Data("neotest ready version=\(version)\n".utf8))
        let context = AppContext()
        _context = State(initialValue: context)
        context.start()
    }

    var body: some Scene {
        WindowGroup {
            RootView(appearance: context.launch.appearance, landscape: context.launch.landscape)
                .environment(context.model)
                .environment(context.nav)
                .environment(context.blobs)
                .environment(context.cameraFrames)
        }
    }
}
