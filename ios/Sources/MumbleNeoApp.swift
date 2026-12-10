// Mumble Neo for iPhone: for now a skeleton over the shared package
// (../macos): one screen with the app's name and libneo's version.
//
// At launch it prints one line to stdout, the first of the test mode's
// "neotest <word> key=value…" lines (macos/Sources/NeoApp/TestMode.swift):
//
//   neotest ready version=<libneo version>
//
// with spaces in a value written as underscores, as TestMode.say does.
import Foundation
import NeoKit
import SwiftUI

@main
struct MumbleNeoApp: App {
    init() {
        let version = LibNeoClient.version.replacingOccurrences(of: " ", with: "_")
        FileHandle.standardOutput.write(Data("neotest ready version=\(version)\n".utf8))
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    private let version = LibNeoClient.version

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "mic.fill")
                .font(.system(size: 48))
                .foregroundStyle(.tint)
            Text("Mumble Neo")
                .font(.largeTitle.bold())
            Text(version)
                .font(.footnote.monospaced())
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
        }
        .padding()
    }
}
