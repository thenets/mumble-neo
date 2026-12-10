import Foundation
import Testing

@testable import NeoKit

/// The per-platform names. The macOS ones must never change: existing
/// installs find their identity key, passwords and blob cache under them.
@Suite("ClientIdentity")
struct ClientIdentityTests {
    @Test func macOSValuesAreFrozen() throws {
        #expect(ClientIdentity.device(.macOS) == "Mac")
        #expect(ClientIdentity.clientName(.macOS) == "Mumble Neo for Mac")
        #expect(ClientIdentity.os(.macOS, version: OperatingSystemVersion(majorVersion: 15, minorVersion: 2, patchVersion: 1)) == "macOS 15.2.1")
        #expect(ClientIdentity.identityKeychainService(.macOS) == "org.thenets.mumbleneo.mac.identity")
        #expect(ClientIdentity.passwordKeychainService(.macOS) == "org.thenets.mumbleneo.mac.password")
        let dir = try ClientIdentity.blobCacheDirectory(.macOS)
        #expect(dir.lastPathComponent == "blobs")
        #expect(dir.deletingLastPathComponent().lastPathComponent == "org.thenets.mumbleneo.mac")
        #expect(dir.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent == "Application Support")
    }

    @Test func iOSValues() throws {
        #expect(ClientIdentity.device(.iOS) == "iPhone")
        #expect(ClientIdentity.clientName(.iOS) == "Mumble Neo for iPhone")
        #expect(ClientIdentity.os(.iOS, version: OperatingSystemVersion(majorVersion: 18, minorVersion: 4, patchVersion: 0)) == "iOS 18.4.0")
        #expect(ClientIdentity.identityKeychainService(.iOS) == "org.thenets.mumbleneo.ios.identity")
        #expect(ClientIdentity.passwordKeychainService(.iOS) == "org.thenets.mumbleneo.ios.password")
        // A cache: under Caches, which is not backed up.
        let dir = try ClientIdentity.blobCacheDirectory(.iOS)
        #expect(dir.lastPathComponent == "blobs")
        #expect(dir.deletingLastPathComponent().lastPathComponent == "Caches")
    }

    @Test func currentPlatformIsWired() throws {
        #if os(iOS)
        let p = ClientPlatform.iOS
        #else
        let p = ClientPlatform.macOS
        #endif
        #expect(ClientPlatform.current == p)
        #expect(IdentityStore.keychainService == ClientIdentity.identityKeychainService(p))
        #expect(KeychainSecrets.passwordService == ClientIdentity.passwordKeychainService(p))
        #expect(try DiskBlobCache.defaultDirectory() == ClientIdentity.blobCacheDirectory(p))
    }
}
