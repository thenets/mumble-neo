// Where Settings live: one Codable blob, {"version": 12, "settings": {...}},
// in UserDefaults (the web keeps the same shape in localStorage). The
// storage is injectable so tests never touch the real defaults.

import Foundation
import Observation

/// A place to keep one blob of bytes per key.
public protocol BlobStorage: AnyObject, Sendable {
    func data(forKey key: String) -> Data?
    func set(_ data: Data?, forKey key: String)
}

/// UserDefaults as BlobStorage (the app's).
public final class UserDefaultsStorage: BlobStorage, @unchecked Sendable {
    private let defaults: UserDefaults
    public init(_ defaults: UserDefaults = .standard) { self.defaults = defaults }
    public func data(forKey key: String) -> Data? { defaults.data(forKey: key) }
    public func set(_ data: Data?, forKey key: String) {
        if let data { defaults.set(data, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
}

/// In-memory BlobStorage (tests, previews, FakeEngine runs that must not persist).
public final class MemoryStorage: BlobStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: Data] = [:]
    public init(_ values: [String: Data] = [:]) { self.values = values }
    public func data(forKey key: String) -> Data? { lock.withLock { values[key] } }
    public func set(_ data: Data?, forKey key: String) { lock.withLock { values[key] = data } }
}

@MainActor
@Observable
public final class SettingsStore {
    nonisolated public static let key = "mumble-neo:settings"

    /// The current settings; assigning saves them.
    public var settings: Settings {
        didSet { if settings != oldValue { save() } }
    }

    @ObservationIgnored private let storage: BlobStorage

    public init(storage: BlobStorage) {
        self.storage = storage
        settings = Self.load(storage.data(forKey: Self.key))
    }

    /// Parse a stored blob: any version, any garbage.
    public nonisolated static func load(_ data: Data?) -> Settings {
        guard let data, let blob = JSONValue.parse(data) else { return Settings() }
        return SettingsCoercion.migrate(version: blob["version"], settings: blob["settings"])
    }

    /// The blob for a Settings value.
    public nonisolated static func encode(_ s: Settings) -> Data {
        JSONValue.object(["version": .number(Double(Settings.schemaVersion)), "settings": s.json]).serialized()
    }

    public func update(_ change: (inout Settings) -> Void) {
        var s = settings
        change(&s)
        settings = SettingsCoercion.coerce(s.json)
    }

    private func save() {
        storage.set(Self.encode(settings), forKey: Self.key)
    }
}
