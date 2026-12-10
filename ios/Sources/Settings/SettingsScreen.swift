// Settings, pushed over the channel list: NeoUI's settings panes (the
// macOS app's, minus Shortcuts: the phone has the talk button), one row
// each, every pane pushed as its own grouped form (SettingsPaneView). The
// panes write SettingsStore and push the audio settings into the engine as
// they change, exactly as on macOS.

import NeoKit
import NeoUI
import SwiftUI

struct SettingsScreen: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            Section {
                ForEach(SettingsPane.available) { p in
                    NavigationLink(value: PhoneRoute.settingsPane(p)) {
                        Label(p.title, systemImage: p.symbol)
                    }
                    .accessibilityIdentifier("settings-pane-\(p.rawValue)")
                }
            } footer: {
                Text(AppContext.versions.map { "\($0.0) \($0.1)" }.joined(separator: " · "))
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// One pane, with the device list the root provides (or the fixed one).
struct SettingsPaneScreen: View {
    let pane: SettingsPane
    @Environment(\.phoneAudioDevices) private var devices
    @State private var fallback = PhoneFakeDevices.make()

    var body: some View {
        SettingsPaneView(pane, devices: devices ?? fallback, versions: AppContext.versions)
            .navigationBarTitleDisplayMode(.inline)
    }
}
