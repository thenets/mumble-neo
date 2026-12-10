// Trust on first use for a server's HTTPS certificate, with the policy of
// desktop-tauri/src/trust.rs (and desktop/src/certs.ts):
//
//   - a certificate the system verifies is never asked about (libneo
//     accepts it silently and never reports it);
//   - the first time a server presents one no authority vouches for, the
//     app shows its SHA-256 fingerprint and asks; a yes pins it for the
//     address;
//   - later the pinned certificate is accepted silently, and a different
//     one is refused with a loud warning, with no one-click trust: the user
//     forgets the server's pin first, then is asked again;
//   - the rotating QUIC certificate is never pinned: libneo accepts it when
//     the info fetched over the pinned HTTPS connection lists its hash.
//
// Pins are kept per normalised address (host:port) as lowercase hex in one
// blob in the settings storage: a fingerprint is public, not a secret.

import Foundation

public enum TrustPolicy {
    /// What to do with a certificate libneo reported as untrusted.
    public enum Decision: Equatable, Sendable {
        /// It is the pinned one (libneo would not have reported it; kept for completeness).
        case accept
        /// Nothing is pinned: ask, and pin on a yes.
        case ask
        /// Another certificate than the pinned one: refuse until the pin is forgotten.
        case refuse(pinned: String)
    }

    public static func decide(pinned: String?, presented: String) -> Decision {
        guard let pinned, let p = normalize(pinned) else { return .ask }
        return p == normalize(presented) ? .accept : .refuse(pinned: p)
    }

    /// A fingerprint as lowercase hex without separators, or nil when it is
    /// not 32 bytes of hex ("AA:BB:…", "aabb…" and "aa bb …" all parse).
    public static func normalize(_ fp: String) -> String? {
        let hex = fp.lowercased().filter { $0.isHexDigit }
        let rest = fp.filter { !$0.isHexDigit && $0 != ":" && $0 != " " }
        guard hex.count == 64, rest.isEmpty else { return nil }
        return hex
    }

    /// The 32 bytes libneo's ConnectOptions.pinned_cert_sha256 takes.
    public static func bytes(_ fp: String) -> Data? {
        guard let hex = normalize(fp) else { return nil }
        var out = Data(capacity: 32)
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            out.append(UInt8(hex[i..<j], radix: 16)!)
            i = j
        }
        return out
    }

    /// "AA:BB:…", the form openssl and trust.rs print and the sheet shows.
    public static func display(_ fp: Data) -> String { fp.map { String(format: "%02X", $0) }.joined(separator: ":") }

    public static func display(_ fp: String) -> String {
        guard let b = bytes(fp) else { return fp }
        return display(b)
    }

    /// The key pins are stored under: host:port, lowercase, the port
    /// defaulting to 443 as libneo's does (DefaultPort), with or without https://.
    public static func addressKey(_ address: String) -> String {
        var a = address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let defaultPort = "443"
        if a.hasPrefix("https://") { a.removeFirst("https://".count) }
        if let slash = a.firstIndex(of: "/") { a = String(a[..<slash]) }
        if a.hasPrefix("[") {
            // [v6] or [v6]:port
            if let close = a.firstIndex(of: "]") {
                let after = a[a.index(after: close)...]
                return after.hasPrefix(":") && after.count > 1 ? a : String(a[...close]) + ":" + defaultPort
            }
            return a
        }
        if let colon = a.lastIndex(of: ":") {
            // Two colons or more: a bare IPv6 address.
            if a.firstIndex(of: ":") != colon { return "[" + a + "]:" + defaultPort }
            return a[a.index(after: colon)...].isEmpty ? a + defaultPort : a
        }
        return a + ":" + defaultPort
    }
}

/// TOFU pins in BlobStorage (UserDefaults in the app, memory in tests).
@MainActor
public final class TrustStore: TrustStoring {
    nonisolated public static let key = "mumble-neo:trusted-certificates"
    private let storage: BlobStorage
    private var pins: [String: String]

    public init(storage: BlobStorage) {
        self.storage = storage
        pins = (storage.data(forKey: Self.key)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }

    public func pinned(_ address: String) -> String? { pins[TrustPolicy.addressKey(address)] }

    public func pin(_ fingerprint: String, for address: String) {
        guard let fp = TrustPolicy.normalize(fingerprint) else { return }
        pins[TrustPolicy.addressKey(address)] = fp
        save()
    }

    public func forget(_ address: String) {
        pins[TrustPolicy.addressKey(address)] = nil
        save()
    }

    public var all: [String: String] { pins }

    private func save() {
        storage.set(try? JSONEncoder().encode(pins), forKey: Self.key)
    }
}

/// One secret string per account, for remembered passwords.
public protocol SecretStore: Sendable {
    func secret(_ account: String) -> String?
    func setSecret(_ value: String?, _ account: String)
}

/// The Keychain (service org.thenets.mumbleneo.mac.password; …ios.password on iOS).
public struct KeychainSecrets: SecretStore {
    public static let passwordService = ClientIdentity.passwordKeychainService()
    public let service: String
    public init(service: String = KeychainSecrets.passwordService) { self.service = service }

    public func secret(_ account: String) -> String? {
        do {
            guard let (data, _) = try Keychain.read(service: service, account: account) else { return nil }
            return String(data: data, encoding: .utf8)
        } catch {
            Self.warn("cannot read a remembered password (\(error))")
            return nil
        }
    }

    public func setSecret(_ value: String?, _ account: String) {
        do {
            if let value, !value.isEmpty {
                try Keychain.write(Data(value.utf8), service: service, account: account)
            } else {
                try Keychain.delete(service: service, account: account)
            }
        } catch {
            Self.warn("cannot remember the password (\(error))")
        }
    }

    /// A refused Keychain call on stderr: the join form still works, it
    /// just forgets the password, and this says why.
    static func warn(_ text: String) {
        FileHandle.standardError.write(Data("mumble-neo: \(text)\n".utf8))
    }
}

public final class MemorySecrets: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]
    public init() {}
    public func secret(_ account: String) -> String? { lock.withLock { values[account] } }
    public func setSecret(_ value: String?, _ account: String) { lock.withLock { values[account] = value?.isEmpty == false ? value : nil } }
}

/// Remembered server passwords ("remember password" on the join form), by address.
@MainActor
public final class PasswordStore: PasswordStoring {
    private let secrets: SecretStore
    public init(secrets: SecretStore = KeychainSecrets()) { self.secrets = secrets }
    public func password(for address: String) -> String? { secrets.secret(TrustPolicy.addressKey(address)) }
    public func setPassword(_ password: String?, for address: String) { secrets.setSecret(password, TrustPolicy.addressKey(address)) }
}
