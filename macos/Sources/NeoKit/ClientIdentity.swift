// What the client calls itself and where it keeps things, per platform: the
// macOS app and the iPhone app share this package, and each needs its own
// names on the wire, in the keychain and on disk.
//
// The macOS values are frozen: existing installs find their identity key,
// remembered passwords and blob cache under them (ClientIdentityTests pins
// them byte for byte).

import Foundation

public enum ClientPlatform: String, Sendable, CaseIterable {
    case macOS
    case iOS

    /// The platform this build runs on.
    public static var current: ClientPlatform {
        #if os(iOS)
        .iOS
        #else
        .macOS
        #endif
    }
}

public enum ClientIdentity {
    /// The device in user-facing sentences ("this Mac", "this iPhone").
    public static func device(_ p: ClientPlatform = .current) -> String {
        switch p {
        case .macOS: "Mac"
        case .iOS: "iPhone"
        }
    }

    /// The client name sent to the server (shown in user info).
    public static func clientName(_ p: ClientPlatform = .current) -> String {
        "Mumble Neo for \(device(p))"
    }

    /// The operating system as sent to the server: "macOS 15.2.0", "iOS 18.1.0".
    public static func os(_ p: ClientPlatform = .current, version v: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion) -> String {
        "\(p.rawValue) \(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }

    /// The prefix of the keychain services and the cache folder name.
    static func storagePrefix(_ p: ClientPlatform) -> String {
        switch p {
        case .macOS: "org.thenets.mumbleneo.mac"
        case .iOS: "org.thenets.mumbleneo.ios"
        }
    }

    /// The keychain service of the identity key.
    public static func identityKeychainService(_ p: ClientPlatform = .current) -> String {
        storagePrefix(p) + ".identity"
    }

    /// The keychain service of remembered server passwords.
    public static func passwordKeychainService(_ p: ClientPlatform = .current) -> String {
        storagePrefix(p) + ".password"
    }

    /// Where the blob cache (avatars, comment images) lives. macOS:
    /// ~/Library/Application Support/org.thenets.mumbleneo.mac/blobs (where
    /// it always was). iOS: Library/Caches/blobs inside the app's container,
    /// which is not backed up and which the system may purge.
    public static func blobCacheDirectory(_ p: ClientPlatform = .current, fileManager fm: FileManager = .default) throws -> URL {
        switch p {
        case .macOS:
            let base = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            return base.appendingPathComponent(storagePrefix(p), isDirectory: true).appendingPathComponent("blobs", isDirectory: true)
        case .iOS:
            let base = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            return base.appendingPathComponent("blobs", isDirectory: true)
        }
    }
}
