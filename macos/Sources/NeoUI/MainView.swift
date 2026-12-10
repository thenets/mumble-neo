// The main window's content: the join view until a sync, then the
// workspace (sidebar, chat, member inspector, voice dock), with the
// connection banner and toasts on top and the dialog sheets.

import NeoKit
import SwiftUI

/// SwiftUI's openSettings action, for AppKit callers (the toolbar, launch
/// options): RootView records it when it appears.
@MainActor
public enum SettingsLauncher {
    public static var open: (() -> Void)?
}

public struct RootView: View {
    @Environment(AppModel.self) private var model
    private var openSettings = SettingsOpener()
    let devices: AudioDeviceProviding

    public init(devices: AudioDeviceProviding) { self.devices = devices }

    public var body: some View {
        Group {
            if model.state.synced {
                MainView(devices: devices)
            } else {
                JoinView()
            }
        }
        .overlay(alignment: .top) { ToastStack().padding(.top, 8) }
        .tint(Neo.accent)
        .onAppear { SettingsLauncher.open = { openSettings() } }
    }
}

public struct MainView: View {
    @Environment(AppModel.self) private var model
    let devices: AudioDeviceProviding

    public init(devices: AudioDeviceProviding) { self.devices = devices }

    public var body: some View {
        @Bindable var m = model
        NavigationSplitView {
            ChannelSidebar()
        } detail: {
            // The dock sits on the chat column, so the composer stays above it
            // (a window-wide inset does not move the split view's columns).
            ChatWithCameras()
                .safeAreaInset(edge: .top, spacing: 0) { ConnectionBanner() }
                .safeAreaInset(edge: .bottom, spacing: 0) { VoiceDock(devices: devices) }
        }
        .inspector(isPresented: $m.showMembers) {
            MemberInspector()
        }
        .sheet(item: $m.dialogBinding) { route in
            DialogHost(route: route)
        }
        .desktopFrame(minWidth: 760, minHeight: 480)
    }
}

extension AppModel {
    /// The open dialog as a sheet binding (local volume included).
    var dialogBinding: DialogRoute? {
        get { dialog }
        set { dialog = newValue }
    }
}

/// While the session is lost: reconnecting in n s, with Retry now.
public struct ConnectionBanner: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        if case let .reconnecting(attempt, retryAt, lastError) = model.state.status {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                let secs = max(0, Int(((retryAt / 1000) - ctx.date.timeIntervalSince1970).rounded(.up)))
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Connection lost. Reconnecting\(secs > 0 ? " in \(secs) s" : "…")")
                            .font(.callout.weight(.semibold))
                        Text("\(lastError.message) Attempt \(attempt).").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Retry Now") { model.retryNow() }
                        .neoGlassButton()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Neo.warn.opacity(0.16))
            }
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Connection lost, reconnecting")
        }
    }
}

public struct ToastStack: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        VStack(spacing: 6) {
            ForEach(model.toasts) { t in
                HStack(spacing: 8) {
                    Image(systemName: t.kind == .error ? "exclamationmark.triangle.fill" : "info.circle.fill")
                        .foregroundStyle(t.kind == .error ? Neo.danger : Neo.accent)
                    Text(t.message).font(.callout)
                    Button {
                        model.dismissToast(t.id)
                    } label: {
                        Image(systemName: "xmark").font(.caption2)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .neoGlass(in: Capsule())
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.spring(duration: 0.25), value: model.toasts)
    }
}
