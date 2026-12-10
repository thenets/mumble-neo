// The window's content: the join screen until a sync, then the call (the
// channel list with the chat and Settings pushed over it, the voice dock
// on every screen, the member sheet), with the reconnecting banner and the
// toasts on top. It also keeps the model's idea of what is being looked at
// current: the chat counts as read only while its screen is in front and
// the app is active (ChatFocus), and cameras stop while the app is in the
// background (windowHidden), as NeoApp's Notifications.swift does on macOS.

import NeoKit
import NeoUI
import SwiftUI
import UIKit

struct RootView: View {
    let appearance: Appearance?
    var landscape = false
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if model.state.synced {
                CallView()
            } else {
                JoinScreen()
            }
        }
        .overlay(alignment: .top) { ToastStack().padding(.top, 4) }
        // Shared menus and dialogs that say "open Settings" push the phone's.
        .environment(\.openNeoSettings, OpenNeoSettingsAction { [nav] in
            nav.memberSheet = nil
            nav.openSettings()
        })
        .tint(Neo.accent)
        .preferredColorScheme(colorScheme)
        .onAppear {
            updateFocus()
            if landscape { turnToLandscape() }
        }
        .onChange(of: scenePhase) { _, phase in
            updateFocus()
            let hidden = phase == .background
            if model.windowHidden != hidden { model.windowHidden = hidden }
            if phase != .active {
                // No touch can be held across this: let go of every talk button.
                model.setPushToTalk(false)
                model.stopWhisper()
            }
        }
        .onChange(of: nav.path) { _, _ in updateFocus() }
        .onReceive(NotificationCenter.default.publisher(for: PhoneTestModeHost.focusChanged)) { _ in updateFocus() }
        .onChange(of: model.state.synced) { _, synced in
            if !synced { nav.reset() }
            updateFocus()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            nav.keyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            nav.keyboardVisible = false
        }
    }

    var colorScheme: ColorScheme? {
        switch appearance {
        case .dark?: return .dark
        case .light?: return .light
        case nil: break
        }
        switch model.settings.settings.theme {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    /// NEO_ORIENTATION=landscape.
    func turnToLandscape() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            scene?.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight)) { e in
                EngineFactory.warn("cannot turn to landscape: \(e.localizedDescription)")
            }
        }
    }

    func updateFocus() {
        // Test mode's "focus on|off" stands in for the real focus while set.
        let focused = PhoneTestModeHost.focusOverride ?? ChatFocus.focused(sceneActive: scenePhase == .active, path: nav.path)
        if model.windowFocused != focused { model.windowFocused = focused }
    }
}

/// A member sheet's subject, as a sheet item.
struct SheetSession: Identifiable, Hashable {
    let id: SessionID
}

/// The call: a navigation stack over the channel list, the voice dock below
/// every screen of it, the connection banner above.
struct CallView: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        @Bindable var nav = nav
        NavigationStack(path: $nav.path) {
            HomeView()
                .voiceDock()
                .navigationDestination(for: PhoneRoute.self) { route in
                    switch route {
                    case .chat: ChatScreen()  // the dock under its composer
                    case .settings: SettingsScreen().voiceDock()
                    case .settingsPane(let pane): SettingsPaneScreen(pane: pane).voiceDock()
                    case .cameras: CamerasScreen()  // its own dock
                    }
                }
        }
        .confirmationDialog(
            "Disconnect from \(model.state.config?.serverName.nilIfEmpty ?? model.address)?",
            isPresented: $nav.confirmDisconnect,
            titleVisibility: .visible
        ) {
            Button("Disconnect", role: .destructive) { model.disconnect() }
            Button("Stay", role: .cancel) {}
        } message: {
            Text("You leave the voice channel and the chat.")
        }
        .sheet(item: Binding(get: { nav.memberSheet.map(SheetSession.init) }, set: { nav.memberSheet = $0?.id })) { s in
            MemberSheet(session: s.id)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        // While a card is up, its dialogs show over it (MemberSheet).
        .dialogSheet(active: nav.memberSheet == nil)
        // A shared menu's "Send message" picks the person: open the chat.
        .onChange(of: model.selectedUser) { _, s in
            guard let s else { return }
            model.selectedUser = nil
            nav.openChat(model, target: .user(s))
        }
    }
}

/// While the session is lost: reconnecting in n s, with Retry Now (macOS's ConnectionBanner).
struct ConnectionBanner: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if case let .reconnecting(attempt, retryAt, lastError) = model.state.status {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let secs = max(0, Int(((retryAt / 1000) - ctx.date.timeIntervalSince1970).rounded(.up)))
                HStack(spacing: 10) {
                    ProgressView()
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Connection lost. Reconnecting\(secs > 0 ? " in \(secs) s" : "…")")
                            .font(.subheadline.weight(.semibold))
                        Text("\(lastError.message) Attempt \(attempt).")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 4)
                    Button("Retry Now") { model.retryNow() }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .frame(minHeight: 44)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .background(Neo.warn.opacity(0.18))
                .background(.bar)
            }
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Connection lost, reconnecting")
        }
    }
}

/// The toasts (macOS's ToastStack).
struct ToastStack: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 6) {
            ForEach(model.toasts) { t in
                HStack(spacing: 8) {
                    Image(systemName: t.kind == .error ? "exclamationmark.triangle.fill" : "info.circle.fill")
                        .foregroundStyle(t.kind == .error ? Neo.danger : Neo.accent)
                    Text(t.message).font(.subheadline)
                    Button {
                        model.dismissToast(t.id)
                    } label: {
                        Image(systemName: "xmark").font(.caption.weight(.semibold)).frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss")
                }
                .padding(.leading, 14)
                .padding(.trailing, 6)
                .padding(.vertical, 6)
                .neoGlass(in: Capsule())
                .padding(.horizontal, 16)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.spring(duration: 0.25), value: model.toasts)
    }
}

extension View {
    /// The open dialog (AppModel.dialog) as a sheet over this view: NeoUI's
    /// DialogHost. Inactive, it leaves the dialog to another presenter.
    func dialogSheet(active: Bool = true) -> some View {
        modifier(DialogSheet(active: active))
    }
}

struct DialogSheet: ViewModifier {
    let active: Bool
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.sheet(item: Binding(get: { active ? model.dialog : nil }, set: { model.dialog = $0 })) { route in
            DialogHost(route: route)
                .presentationDetents(route.phoneDetents)
                .presentationDragIndicator(.visible)
        }
    }
}

extension DialogRoute {
    /// How tall a dialog's sheet opens: the short ones (a warning, a
    /// volume slider) at half height first, the rest full height: forms and
    /// editors overflow a half-height sheet and lose their header.
    var phoneDetents: Set<PresentationDetent> {
        switch self {
        case .classicWarning, .localVolume: [.medium, .large]
        default: [.large]
        }
    }
}
