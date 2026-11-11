// The dialogs, shown as sheets for the open DialogRoute. M1 lane C drew the
// simpler ones (local volume here); Phase 3 lanes add theirs in their own
// files; the rest are stubs that later milestones fill.

import NeoKit
import SwiftUI

public struct DialogHost: View {
    let route: DialogRoute
    @Environment(AppModel.self) private var model

    public init(route: DialogRoute) { self.route = route }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content
            Divider()
            HStack {
                Spacer()
                Button("Done") { model.closeDialog() }
                    .keyboardShortcut(.defaultAction)
            }
            .padding(14)
        }
        .frame(minWidth: 420, idealWidth: 480)
    }

    @ViewBuilder
    var content: some View {
        switch route {
        case .serverInfo: ServerInfoView()
        case .encryption: EncryptionView()
        case .classicWarning: ClassicWarningView()
        case .localVolume(let s): LocalVolumeView(session: s)
        case .identity: IdentityDialogView()
        case .userInfo(let s): UserInfoView(session: s)
        default: StubDialogView(route: route)
        }
    }
}

/// A dialog header: symbol, title, one line.
struct DialogHeader: View {
    let symbol: String
    let title: String
    let subtitle: String
    var tint: Color = Neo.accent
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).font(.system(size: 28)).foregroundStyle(tint).frame(width: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.title3.weight(.semibold))
                Text(subtitle).font(.callout).foregroundStyle(.secondary)
            }
        }
        .padding([.horizontal, .top], 20)
        .padding(.bottom, 12)
    }
}

// ServerInfoView, EncryptionView and ClassicWarningView: InfoDialogs.swift.
// IdentityDialogView: IdentityDialog.swift. UserInfoView: UserInfoDialog.swift.

struct LocalVolumeView: View {
    let session: SessionID
    @Environment(AppModel.self) private var model

    var body: some View {
        let u = model.state.users[session]
        let local = model.localSettings(for: session)
        VStack(alignment: .leading, spacing: 14) {
            DialogHeader(symbol: "speaker.wave.2.fill", title: u?.name ?? "Local volume", subtitle: "Only on this Mac: nobody else hears the change.")
            HStack {
                Image(systemName: "speaker.fill").foregroundStyle(.secondary)
                Slider(value: Binding(get: { local.volume ?? 1 }, set: { model.setLocal(session, volume: $0) }), in: 0...2) {
                    Text("Volume")
                }
                .labelsHidden()
                Image(systemName: "speaker.wave.3.fill").foregroundStyle(.secondary)
                Text("\(Int(((local.volume ?? 1) * 100).rounded()))%").monospacedDigit().frame(width: 44, alignment: .trailing)
            }
            .padding(.horizontal, 20)
            HStack {
                Toggle("Mute locally", isOn: Binding(get: { local.muted == true }, set: { model.setLocal(session, muted: $0) }))
                Spacer()
                Button("Reset") { model.setLocal(session, volume: 1, muted: false) }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
        }
    }
}

/// A dialog this build does not draw yet.
struct StubDialogView: View {
    let route: DialogRoute
    var body: some View {
        DialogHeader(symbol: "hammer", title: route.title, subtitle: "Coming in a later update of the Mac app. The web client has it today.")
            .padding(.bottom, 12)
    }
}
