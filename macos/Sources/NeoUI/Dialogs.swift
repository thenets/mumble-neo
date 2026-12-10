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
        // lane 3.3: the voice targets editor has its own Cancel / Save.
        if route == .voiceTargets {
            VoiceTargetsEditor()
        } else {
            #if os(iOS)
            phoneBody
            #else
            desktopBody
            #endif
        }
    }

    #if os(iOS)
    /// On the iPhone, a sheet: Done at the top right (where a sheet puts it,
    /// and big enough to hit), the dialog's own header and content under it,
    /// pinned to the top so a half-height sheet cuts off the bottom, not the
    /// header.
    var phoneBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !route.drawsOwnFooter {
                HStack {
                    Spacer()
                    Button("Done") { model.closeDialog() }
                        .fontWeight(.semibold)
                        .neoGlassButton()
                        .buttonBorderShape(.capsule)
                        .controlSize(.large)
                        .accessibilityIdentifier("dialog-done")
                }
                .padding(.horizontal, 16)
                .padding(.top, 14)
            }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
    #else
    var desktopBody: some View {
        Group {
            VStack(alignment: .leading, spacing: 0) {
                content
                // lane 3.5: the avatar and comment dialogs draw their own buttons
                if !route.drawsOwnFooter {
                    Divider()
                    HStack {
                        Spacer()
                        Button("Done") { model.closeDialog() }
                            .keyboardShortcut(.defaultAction)
                    }
                    .padding(14)
                }
            }
            .desktopFrame(minWidth: 420, idealWidth: 480)
        }
    }
    #endif

    @ViewBuilder
    var content: some View {
        switch route {
        case .serverInfo: ServerInfoView()
        case .encryption: EncryptionView()
        case .classicWarning: ClassicWarningView()
        case .localVolume(let s): LocalVolumeView(session: s)
        case .identity: IdentityDialogView()
        case .userInfo(let s): UserInfoView(session: s)
        // lane 3.5: avatars and comments
        case .comment(let s): CommentDialog(session: s)
        case .avatar: AvatarEditor()
        default: StubDialogView(route: route)
        }
    }
}

// lane 3.5: avatars and comments
extension DialogRoute {
    /// Dialogs with their own Cancel / Save row instead of Done.
    var drawsOwnFooter: Bool {
        switch self {
        case .comment, .avatar: true
        default: false
        }
    }
}

/// A dialog header: symbol, title, one line.
public struct DialogHeader: View {
    let symbol: String
    let title: String
    let subtitle: String
    var tint: Color = Neo.accent
    public init(symbol: String, title: String, subtitle: String, tint: Color = Neo.accent) {
        self.symbol = symbol
        self.title = title
        self.subtitle = subtitle
        self.tint = tint
    }

    public var body: some View {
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

public struct LocalVolumeView: View {
    let session: SessionID
    @Environment(AppModel.self) private var model

    public init(session: SessionID) { self.session = session }

    public var body: some View {
        let u = model.state.users[session]
        VStack(alignment: .leading, spacing: 14) {
            DialogHeader(symbol: "speaker.wave.2.fill", title: u?.name ?? "Local volume", subtitle: "Only on this \(thisDevice): nobody else hears the change.")
            LocalVolumeControls(session: session)
                .padding(.horizontal, 20)
                .padding(.bottom, 16)
        }
    }
}

/// A dialog this build does not draw yet.
public struct StubDialogView: View {
    let route: DialogRoute
    public init(route: DialogRoute) { self.route = route }

    public var body: some View {
        DialogHeader(symbol: "hammer", title: route.title, subtitle: "Coming in a later update of the \(thisDevice) app. The web client has it today.")
            .padding(.bottom, 12)
    }
}
