// Self-update decisions, as pure values (NeoApp's Updater.swift runs them
// against Sparkle; docs/macos.md "Updates"). Nothing here touches Sparkle,
// the network or the real defaults, so all of it is unit-tested.
//
// The feeds are dist.thenets.org's Sparkle appcasts, one per channel
// (docs/release.md): beta also offers stable releases newer than its own,
// so a channel is only ever a choice of URL; items carry no sparkle:channel.
//
// When the updater runs at all (UpdaterSwitch.decide):
//
//   NEO_UPDATER=0           never
//   NEO_UPDATER=1           always (a debug build, test mode, a fake run)
//   otherwise               off in test mode (NEO_TEST_JOIN), on FakeEngine
//                           (NEO_FAKE), in debug builds and outside an .app
//                           bundle; on in a release build of the app
//   NEO_UPDATE_FEED=<url>   in debug builds, check this appcast instead of the channel's (a
//                           local one, for an end-to-end update test); it
//                           does not by itself turn the updater on
//
// Each is read from the environment or the defaults (a launch argument of
// the same name works too), like LaunchOptions.

import Foundation

/// Which dist.thenets.org feed the app follows.
public enum UpdateChannel: String, CaseIterable, Sendable, Equatable {
    case stable, beta

    /// The user default holding the choice (not part of Settings: the web
    /// client has no such thing, and Settings round-trips its schema).
    public static let defaultsKey = "NeoUpdateChannel"
    /// A new install follows stable.
    public static let `default` = UpdateChannel.stable

    public var label: String {
        switch self {
        case .stable: "Stable"
        case .beta: "Beta"
        }
    }

    /// A stored value, or the default for anything else.
    public init(stored: String?) {
        self = stored.flatMap(UpdateChannel.init(rawValue:)) ?? .default
    }
}

public enum UpdateFeed {
    public static let base = "https://dist.thenets.org/mumble-neo"

    /// The channel's appcast.
    public static func url(for channel: UpdateChannel) -> String {
        "\(base)/\(channel.rawValue)/appcast.xml"
    }

    /// The URL Sparkle checks: the override when it is an http(s) URL with a
    /// host (a local appcast is served over http, e.g. by
    /// `python3 -m http.server`; the EdDSA signature still has to match),
    /// else the channel's.
    public static func resolve(channel: UpdateChannel, override: String?) -> String {
        if let o = override?.trimmingCharacters(in: .whitespaces), !o.isEmpty,
           let u = URL(string: o), let scheme = u.scheme?.lowercased(),
           ["https", "http"].contains(scheme), u.host?.isEmpty == false {
            return o
        }
        return url(for: channel)
    }

    /// A user-asked check looks at the feed first (a HEAD request): a
    /// channel nothing was published on yet answers 404 (or 410), and the
    /// app says so instead of Sparkle's generic "update error". Anything
    /// else, a failure included, goes on to Sparkle's own check.
    public static func isUnpublished(httpStatus: Int?) -> Bool {
        httpStatus == 404 || httpStatus == 410
    }

    /// A signed Sparkle item must have a positive, monotonic CFBundleVersion.
    public static func acceptedBuild(_ version: String, latest: Int) -> Int? {
        guard version.utf8.allSatisfy({ (48...57).contains($0) }),
              let build = Int(version), build > 0, build >= latest else { return nil }
        return build
    }
}

/// Whether this launch runs the updater, and why not.
public enum UpdaterSwitch: Equatable, Sendable {
    case on
    case off(Reason)

    public enum Reason: String, Equatable, Sendable {
        /// NEO_UPDATER=0.
        case disabled
        /// The e2e driver's test mode (NEO_TEST_JOIN).
        case testMode
        /// A FakeEngine run (NEO_FAKE: screenshots, UI checks).
        case fake
        /// A debug build without NEO_UPDATER=1.
        case debugBuild
        /// Not running from an .app bundle (`swift run`, tests): no Info.plist keys.
        case notBundled
    }

    public struct Inputs: Equatable, Sendable {
        /// NEO_UPDATER as given (nil when unset).
        public var flag: String?
        public var testMode: Bool
        public var fake: Bool
        public var debugBuild: Bool
        public var bundled: Bool
        public init(flag: String?, testMode: Bool, fake: Bool, debugBuild: Bool, bundled: Bool) {
            self.flag = flag
            self.testMode = testMode
            self.fake = fake
            self.debugBuild = debugBuild
            self.bundled = bundled
        }
    }

    public static func decide(_ i: Inputs) -> UpdaterSwitch {
        switch i.flag?.trimmingCharacters(in: .whitespaces).lowercased() {
        case "0"?, "false"?, "no"?, "off"?: return .off(.disabled)
        case "1"?, "true"?, "yes"?, "on"?:
            // Explicitly on, but Sparkle cannot start without the bundle's keys.
            return i.bundled ? .on : .off(.notBundled)
        default: break
        }
        if !i.bundled { return .off(.notBundled) }
        if i.testMode { return .off(.testMode) }
        if i.fake { return .off(.fake) }
        if i.debugBuild { return .off(.debugBuild) }
        return .on
    }

    public var isOn: Bool { self == .on }

    /// For Settings: why "Check for Updates" is not there.
    public var explanation: String? {
        switch self {
        case .on: nil
        case .off(.disabled): "Updates are turned off for this launch (NEO_UPDATER=0)."
        case .off(.testMode): "Updates are off in test mode."
        case .off(.fake): "Updates are off while running on the fake engine."
        case .off(.debugBuild): "Updates are off in development builds (NEO_UPDATER=1 turns them on)."
        case .off(.notBundled): "Updates need the app bundle."
        }
    }
}

/// When an update may take the user's attention: the spirit of the web
/// client's web/src/update/decide.ts (never cut a live call), with the
/// difference that a native relaunch cannot resume the session, so any
/// session that is not idle (joining, connected, reconnecting) counts as busy.
public enum UpdatePolicy {
    /// A session the user would lose by relaunching.
    public static func busy(_ status: ConnectionStatus) -> Bool {
        status.phase != .idle
    }

    /// A scheduled (not user-asked) check found an update: show Sparkle's
    /// prompt now, or keep it until the session ends (the menu item brings
    /// it up at any time).
    public static func showScheduledUpdateNow(_ status: ConnectionStatus) -> Bool {
        !busy(status)
    }

    public enum Relaunch: Equatable, Sendable {
        /// Go ahead.
        case now
        /// Ask first: relaunching now disconnects.
        case confirm
    }

    /// The update is installed and the app is about to relaunch (the user
    /// chose Install and Relaunch in Sparkle's prompt).
    public static func relaunch(_ status: ConnectionStatus) -> Relaunch {
        busy(status) ? .confirm : .now
    }
}
