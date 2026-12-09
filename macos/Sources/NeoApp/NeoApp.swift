import AppKit
import NeoKit
import NeoUI
import SwiftUI

@main
struct NeoApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate

    var body: some Scene {
        // The main window is AppKit's (AppDelegate), for its NSToolbar; the
        // Settings window is SwiftUI's, so ⌘, and the app menu just work.
        Settings {
            SettingsView(devices: delegate.context.devices, versions: AppContext.versions, pane: delegate.context.launch.settingsPane ?? .profile)
                .environment(delegate.context.model)
                .environment(delegate.context.blobs) // lane 3.5
                .environment(delegate.context.keys)  // lane 3.2
                .environment(delegate.context.cameraFrames)
                .environment(delegate.context.updater.model)
        }
        .commands {
            CommandGroup(replacing: .appInfo) {
                Button("About Mumble Neo") { delegate.showAbout() }
                if delegate.context.updater.model.status.isOn {
                    CheckForUpdatesButton(model: delegate.context.updater.model)
                }
            }
            CommandGroup(replacing: .newItem) {
                Button("Show Main Window") { delegate.showMainWindow() }
                    .keyboardShortcut("0", modifiers: .command)
            }
            CommandMenu("Voice") {
                VoiceCommands(model: delegate.context.model)
            }
        }
    }
}

/// The Voice menu: mute, deafen, disconnect.
struct VoiceCommands: View {
    let model: AppModel
    var body: some View {
        let connected = model.state.synced
        Button(model.selfUser?.selfMute == true ? "Unmute" : "Mute") { model.toggleSelfMute() }
            .keyboardShortcut("m", modifiers: [.command, .shift])
            .disabled(!connected)
        Button(model.selfUser?.selfDeaf == true ? "Undeafen" : "Deafen") { model.toggleSelfDeaf() }
            .keyboardShortcut("d", modifiers: [.command, .shift])
            .disabled(!connected)
        Divider()
        Button("Show Members") { model.showMembers.toggle() }
            .keyboardShortcut("i", modifiers: [.command, .option])
            .disabled(!connected)
        Divider()
        Button("Disconnect") { model.disconnect() }
            .disabled(!connected && !model.state.status.isJoining)
    }
}
