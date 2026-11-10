import NeoAudio
import NeoKit
import NeoUI
import SwiftUI

@main
struct NeoApp: App {
    @State private var hello = HelloModel()

    var body: some Scene {
        WindowGroup("Mumble Neo") {
            HelloView(model: hello)
                .navigationSubtitle(OpusInfo.version)
        }
        .windowResizability(.contentSize)
    }
}
