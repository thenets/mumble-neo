// The few places where NeoUI meets the platform, so the components compile
// for both the Mac app and the iPhone app: the pasteboard, the app icon, the
// Settings action, and the desktop-only window sizes.

import NeoKit
import SwiftUI

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The general pasteboard.
@MainActor
enum NeoPasteboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }
}

/// The app's icon, for headers (the join form).
struct AppIconImage: View {
    var body: some View {
        #if os(macOS)
        Image(nsImage: NSApp.applicationIconImage).resizable()
        #else
        if let icon = Self.bundleIcon {
            Image(uiImage: icon).resizable().clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        } else {
            Image(systemName: "waveform.circle.fill").resizable().foregroundStyle(Neo.accent)
        }
        #endif
    }

    #if os(iOS)
    /// The largest icon the bundle declares (CFBundleIcons), if any.
    static var bundleIcon: UIImage? {
        guard let icons = Bundle.main.object(forInfoDictionaryKey: "CFBundleIcons") as? [String: Any],
            let primary = icons["CFBundlePrimaryIcon"] as? [String: Any],
            let files = primary["CFBundleIconFiles"] as? [String], let name = files.last
        else { return UIImage(named: "AppIcon") }
        return UIImage(named: name)
    }
    #endif
}

/// What opens Settings. On the Mac, by default, SwiftUI's own openSettings
/// (the Settings scene); the iPhone app has no Settings scene and sets this
/// to show its own settings screen:
///
///     RootView(...).environment(\.openNeoSettings, OpenNeoSettingsAction { showSettings = true })
public struct OpenNeoSettingsAction: Sendable {
    let handler: (@MainActor @Sendable () -> Void)?

    public init(_ handler: @escaping @MainActor @Sendable () -> Void) { self.handler = handler }

    /// The platform's own: the Settings scene on the Mac, nothing on iOS.
    public static let system = OpenNeoSettingsAction(handler: nil)
    private init(handler: (@MainActor @Sendable () -> Void)?) { self.handler = handler }
}

extension EnvironmentValues {
    @Entry public var openNeoSettings: OpenNeoSettingsAction = .system
}

/// Reads both actions and runs the injected one, else the system's.
struct SettingsOpener: DynamicProperty {
    @Environment(\.openNeoSettings) private var injected
    #if os(macOS)
    @Environment(\.openSettings) private var system
    #endif

    @MainActor func callAsFunction() {
        if let h = injected.handler { return h() }
        #if os(macOS)
        system()
        #endif
    }
}

/// The camera pickers' entry for "" (no device chosen).
enum CameraDefaults {
    static var defaultLabel: String {
        #if os(macOS)
        "System default"
        #else
        "Front camera (default)"
        #endif
    }
}

extension MemberCard {
    /// Taps that open the whole comment: a double-click on the Mac (a
    /// single click selects), one tap on the iPhone.
    static var openTaps: Int {
        #if os(macOS)
        2
        #else
        1
        #endif
    }
}

/// The device in sentences: "Mac" or "iPhone".
var thisDevice: String { ClientIdentity.device() }

extension View {
    /// The navigation subtitle where the platform has one (macOS; iOS 26).
    @ViewBuilder
    func neoNavigationSubtitle(_ text: String) -> some View {
        #if os(macOS)
        self.navigationSubtitle(text)
        #else
        if #available(iOS 26.0, *) {
            self.navigationSubtitle(text)
        } else {
            self
        }
        #endif
    }

    /// A window or sheet minimum size that only makes sense on the Mac; on
    /// the iPhone the view takes the width of the screen or sheet it is in.
    @ViewBuilder
    func desktopFrame(minWidth: CGFloat? = nil, idealWidth: CGFloat? = nil, minHeight: CGFloat? = nil) -> some View {
        #if os(macOS)
        self.frame(minWidth: minWidth, idealWidth: idealWidth, minHeight: minHeight)
        #else
        self
        #endif
    }
}
