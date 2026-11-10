import Foundation
import Observation

/// A server joined before, for the join window's list.
public struct RecentServer: Equatable, Sendable, Codable, Identifiable {
    public var address: String
    public var name: String
    /// Ms since epoch.
    public var lastJoined: Double
    public var id: String { Settings.serverKey(address) }
    public init(address: String, name: String, lastJoined: Double) {
        self.address = address
        self.name = name
        self.lastJoined = lastJoined
    }
}

/// The servers joined before, most recent first (at most `limit`), kept in
/// BlobStorage once a join syncs (the web's join record, web/src/state/joinMemory.ts,
/// grown into a list for the native join window).
@MainActor
@Observable
public final class RecentServers {
    nonisolated public static let key = "mumble-neo:recent-servers"
    nonisolated public static let limit = 8

    public private(set) var servers: [RecentServer]
    @ObservationIgnored private let storage: BlobStorage

    public init(storage: BlobStorage) {
        self.storage = storage
        servers = Self.decode(storage.data(forKey: Self.key))
    }

    nonisolated static func decode(_ data: Data?) -> [RecentServer] {
        guard let data, let list = try? JSONDecoder().decode([RecentServer].self, from: data) else { return [] }
        return Array(list.filter { !$0.address.isEmpty }.prefix(limit))
    }

    /// Record a join (moves the server to the top).
    public func note(address: String, name: String, at: Double) {
        let key = Settings.serverKey(address)
        var list = servers.filter { $0.id != key }
        list.insert(RecentServer(address: address.trimmingCharacters(in: .whitespaces), name: name, lastJoined: at), at: 0)
        servers = Array(list.prefix(Self.limit))
        save()
    }

    public func forget(_ address: String) {
        let key = Settings.serverKey(address)
        servers.removeAll { $0.id == key }
        save()
    }

    private func save() {
        storage.set(try? JSONEncoder().encode(servers), forKey: Self.key)
    }
}

/// Where remembered server passwords live: the Keychain in Phase 2
/// (IdentityStore's neighbour); in memory until then and in tests.
@MainActor
public protocol PasswordStoring: AnyObject {
    func password(for address: String) -> String?
    func setPassword(_ password: String?, for address: String)
}

@MainActor
public final class MemoryPasswords: PasswordStoring {
    private var values: [String: String] = [:]
    public init() {}
    public func password(for address: String) -> String? { values[Settings.serverKey(address)] }
    public func setPassword(_ password: String?, for address: String) { values[Settings.serverKey(address)] = password }
}

/// TOFU pins (SHA-256 of a server's HTTPS certificate, per address): Phase
/// 2's TrustStore (same policy as desktop-tauri/src/trust.rs). In memory until then.
@MainActor
public protocol TrustStoring: AnyObject {
    func pinned(_ address: String) -> String?
    func pin(_ fingerprint: String, for address: String)
    func forget(_ address: String)
}

@MainActor
public final class MemoryTrust: TrustStoring {
    private var pins: [String: String] = [:]
    public init() {}
    public func pinned(_ address: String) -> String? { pins[Settings.serverKey(address)] }
    public func pin(_ fingerprint: String, for address: String) { pins[Settings.serverKey(address)] = fingerprint }
    public func forget(_ address: String) { pins[Settings.serverKey(address)] = nil }
}
