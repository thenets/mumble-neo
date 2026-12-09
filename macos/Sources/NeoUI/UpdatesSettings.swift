// The Updates section of the Connection settings pane. NeoUI does not know
// Sparkle: NeoApp's Updater.swift fills an UpdaterModel and acts on what
// the user picks through its closures.

import NeoKit
import Observation
import SwiftUI

@MainActor
@Observable
public final class UpdaterModel {
    /// Whether this launch runs the updater at all.
    public let status: UpdaterSwitch
    public var channel: UpdateChannel
    public var automaticChecks: Bool
    /// Sparkle's canCheckForUpdates (false while a check runs).
    public var canCheck = false
    public var lastCheck: Date?

    @ObservationIgnored public var onChannel: (UpdateChannel) -> Void = { _ in }
    @ObservationIgnored public var onAutomaticChecks: (Bool) -> Void = { _ in }
    @ObservationIgnored public var onCheck: () -> Void = {}

    public init(status: UpdaterSwitch, channel: UpdateChannel = .default, automaticChecks: Bool = true) {
        self.status = status
        self.channel = channel
        self.automaticChecks = automaticChecks
    }

    public func setChannel(_ c: UpdateChannel) {
        guard c != channel else { return }
        channel = c
        onChannel(c)
    }

    public func setAutomaticChecks(_ on: Bool) {
        guard on != automaticChecks else { return }
        automaticChecks = on
        onAutomaticChecks(on)
    }

    public func check() { onCheck() }
}

/// "Check for Updates…" for the app menu.
public struct CheckForUpdatesButton: View {
    let model: UpdaterModel
    public init(model: UpdaterModel) { self.model = model }
    public var body: some View {
        Button("Check for Updates…") { model.check() }
            .disabled(!model.canCheck)
    }
}

struct UpdatesSection: View {
    let model: UpdaterModel

    var body: some View {
        Section {
            if let why = model.status.explanation {
                Text(why).foregroundStyle(.secondary)
            } else {
                Picker("Channel", selection: Binding(get: { model.channel }, set: { model.setChannel($0) })) {
                    ForEach(UpdateChannel.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                Toggle("Check for updates automatically", isOn: Binding(get: { model.automaticChecks }, set: { model.setAutomaticChecks($0) }))
                LabeledContent("Last checked", value: model.lastCheck?.formatted(date: .abbreviated, time: .shortened) ?? "Never")
                Button("Check for Updates…") { model.check() }
                    .disabled(!model.canCheck)
            }
        } header: {
            Text("Updates")
        } footer: {
            if model.status.isOn {
                Text("Beta gets new versions first, and every newer stable release too. While you are connected to a server, an update waits until you leave.")
                    .foregroundStyle(.secondary)
            }
        }
    }
}
