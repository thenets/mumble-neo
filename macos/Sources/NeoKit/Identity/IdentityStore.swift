// This client's identity: one P-256 signing key (CryptoKit), created on
// first launch and kept as its 32 raw bytes in the Keychain (generic
// password, service org.thenets.mumbleneo.mac.identity). The private key
// never leaves Swift: libneo gets the 91-byte DER SPKI in ClientConfig and
// asks for signatures through the sign callback, which IdentityKey.sign
// answers with P1363 r||s, the form WebCrypto produces (and the server and
// internal/identity expect).
//
// The fingerprint is what the web client shows and the server keys
// accounts by: the lowercase hex SHA-256 of the SPKI.
//
// Tests and NEO_EPHEMERAL runs use FileKeyStorage or MemoryKeyStorage, so
// nothing on the host touches the Keychain.

import CryptoKit
import Foundation
import Security

/// The key, immutable and Sendable: the sign callback runs on a Go thread
/// and must never wait for the main actor, so it holds one of these.
public final class IdentityKey: Sendable {
    public let privateKey: P256.Signing.PrivateKey
    /// When the key was created (ms since the epoch).
    public let created: Double

    public init(privateKey: P256.Signing.PrivateKey, created: Double) {
        self.privateKey = privateKey
        self.created = created
    }

    /// The DER SubjectPublicKeyInfo (91 bytes), what Authenticate carries.
    public var spki: Data { privateKey.publicKey.derRepresentation }

    public var fingerprint: String { IdentityStore.fingerprint(spki: spki) }

    public var info: IdentityInfo { IdentityInfo(fingerprint: fingerprint, created: created) }

    /// ECDSA P-256 / SHA-256 over `message`, as 64 bytes r||s (P1363).
    public func sign(_ message: Data) -> Data? {
        try? privateKey.signature(for: message).rawRepresentation
    }
}

/// Where the raw key bytes live.
public protocol KeyStorage: Sendable {
    /// The stored key and when it was stored, or nil when there is none.
    func load() throws -> (raw: Data, created: Date?)?
    func save(_ raw: Data) throws
    func delete() throws
}

public enum IdentityStore {
    /// org.thenets.mumbleneo.mac.identity on macOS, …ios.identity on iOS.
    public static let keychainService = ClientIdentity.identityKeychainService()

    /// Lowercase hex SHA-256 of a DER SPKI (the web client's fingerprint).
    public static func fingerprint(spki: Data) -> String {
        SHA256.hash(data: spki).map { String(format: "%02x", $0) }.joined()
    }

    /// The stored key, or a new one (saved) when there is none or the stored
    /// bytes are not a P-256 key.
    public static func loadOrCreate(_ storage: KeyStorage, now: Date = Date()) throws -> IdentityKey {
        if let (raw, created) = try storage.load(), let key = try? P256.Signing.PrivateKey(rawRepresentation: raw) {
            return IdentityKey(privateKey: key, created: (created ?? now).timeIntervalSince1970 * 1000)
        }
        let key = P256.Signing.PrivateKey()
        try storage.save(key.rawRepresentation)
        return IdentityKey(privateKey: key, created: now.timeIntervalSince1970 * 1000)
    }
}

/// The key in memory only (NEO_EPHEMERAL, tests): a new identity per launch.
public final class MemoryKeyStorage: KeyStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var value: (Data, Date)?
    public init() {}
    public func load() throws -> (raw: Data, created: Date?)? { lock.withLock { value.map { ($0.0, $0.1) } } }
    public func save(_ raw: Data) throws { lock.withLock { value = (raw, Date()) } }
    public func delete() throws { lock.withLock { value = nil } }
}

/// The key in a file (mode 0600): tests, and NEO_IDENTITY_FILE in test runs.
public struct FileKeyStorage: KeyStorage {
    public let url: URL
    public init(url: URL) { self.url = url }

    public func load() throws -> (raw: Data, created: Date?)? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let raw = try Data(contentsOf: url)
        let created = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.creationDate] as? Date
        return (raw, created)
    }

    public func save(_ raw: Data) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try raw.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    public func delete() throws {
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }
}

/// A Keychain generic password, as KeyStorage and as one secret per account
/// (KeychainSecrets builds on the same calls).
public struct KeychainKeyStorage: KeyStorage {
    public let service: String
    public let account: String
    public init(service: String = IdentityStore.keychainService, account: String = "default") {
        self.service = service
        self.account = account
    }

    public func load() throws -> (raw: Data, created: Date?)? {
        try Keychain.read(service: service, account: account)
    }

    public func save(_ raw: Data) throws {
        try Keychain.write(raw, service: service, account: account)
    }

    public func delete() throws {
        try Keychain.delete(service: service, account: account)
    }
}

public struct KeychainError: Error, CustomStringConvertible {
    public let status: OSStatus
    public var description: String {
        let text = SecCopyErrorMessageString(status, nil) as String? ?? "OSStatus \(status)"
        return "Keychain: \(text)"
    }
}

/// The few Keychain calls the app makes: generic passwords, this device only.
enum Keychain {
    static func base(service: String, account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func read(service: String, account: String) throws -> (raw: Data, created: Date?)? {
        var q = base(service: service, account: account)
        q[kSecReturnData as String] = true
        q[kSecReturnAttributes as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let st = SecItemCopyMatching(q as CFDictionary, &out)
        if st == errSecItemNotFound { return nil }
        guard st == errSecSuccess, let item = out as? [String: Any], let data = item[kSecValueData as String] as? Data else {
            throw KeychainError(status: st)
        }
        return (data, item[kSecAttrCreationDate as String] as? Date)
    }

    static func write(_ data: Data, service: String, account: String) throws {
        let q = base(service: service, account: account)
        let st = SecItemUpdate(q as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if st == errSecSuccess { return }
        guard st == errSecItemNotFound else { throw KeychainError(status: st) }
        var add = q
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        add[kSecAttrLabel as String] = service == IdentityStore.keychainService ? "Mumble Neo identity key" : "Mumble Neo server password"
        let st2 = SecItemAdd(add as CFDictionary, nil)
        guard st2 == errSecSuccess else { throw KeychainError(status: st2) }
    }

    static func delete(service: String, account: String) throws {
        let st = SecItemDelete(base(service: service, account: account) as CFDictionary)
        guard st == errSecSuccess || st == errSecItemNotFound else { throw KeychainError(status: st) }
    }
}
