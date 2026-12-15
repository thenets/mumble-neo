import Foundation

struct WatchServerConfiguration: Codable, Equatable, Identifiable, Sendable {
    var address: String
    var displayName: String
    var pinnedCertificate: String?
    var avatarHash: Data?

    var id: String { address.lowercased() }

    /// The connection layer uses only an HTTPS URL's host and port.
    static func endpoint(_ value: String) -> String? {
        let address = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if address.contains("://") {
            guard var components = URLComponents(string: address), components.scheme == "https",
                  let host = components.host, !host.isEmpty else { return nil }
            components.user = nil
            components.password = nil
            components.path = ""
            components.query = nil
            components.fragment = nil
            return components.string
        }
        var host = address
        while host.last == "/" { host.removeLast() }
        guard !host.isEmpty, host.rangeOfCharacter(from: CharacterSet(charactersIn: "@/?#")) == nil else { return nil }
        if !host.hasPrefix("["), host.filter({ $0 == ":" }).count > 1 { return "[\(host)]" }
        return host
    }
}

struct WatchConfigurationSnapshot: Codable, Equatable, Sendable {
    var servers: [WatchServerConfiguration]
    var displayName: String
    var defaultAddress: String
}

enum WatchConfigurationPayload {
    static let contextKey = "server-configuration"
    static let cacheKey = "mumble-neo:watch-server-configuration"

    private struct Envelope: Codable {
        var version: Int
        var snapshot: WatchConfigurationSnapshot
    }

    static func encode(_ snapshot: WatchConfigurationSnapshot) throws -> Data {
        try PropertyListEncoder().encode(Envelope(version: 1, snapshot: snapshot))
    }

    static func decode(_ data: Data?) -> WatchConfigurationSnapshot? {
        guard let data,
              let envelope = try? PropertyListDecoder().decode(Envelope.self, from: data),
              envelope.version == 1 else { return nil }
        return envelope.snapshot
    }
}
