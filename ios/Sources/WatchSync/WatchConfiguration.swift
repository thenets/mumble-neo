import Foundation

struct WatchServerConfiguration: Codable, Equatable, Identifiable, Sendable {
    var address: String
    var displayName: String
    var pinnedCertificate: String?
    var avatarHash: Data?
    var channels: [WatchChannel]? = nil

    var id: String { address.lowercased() }

    // A guest cannot reuse the active phone's name. Reserve the suffix
    // within the server's 64 Unicode scalar limit.
    var suggestedGuestName: String {
        guard channels != nil else { return displayName }
        return String(displayName.unicodeScalars.prefix(58)) + "-watch"
    }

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

struct WatchChannel: Identifiable, Codable, Equatable, Sendable {
    let id: UInt32
    var name = ""
    var parent: UInt32?
    var position: Int32 = 0
    var depth = 0
    var canEnter = true

    static func ordered(_ channels: [UInt32: WatchChannel]) -> [WatchChannel] {
        let children = Dictionary(grouping: channels.values, by: { $0.parent ?? 0 })
        var seen: Set<UInt32> = []
        var result: [WatchChannel] = []
        var stack: [(UInt32, Int)] = [(0, 0)]
        while let (id, depth) = stack.popLast() {
            guard seen.insert(id).inserted else { continue }
            if var channel = channels[id] {
                channel.depth = depth
                result.append(channel)
            }
            let next = (children[id] ?? []).sorted { ($0.position, $0.name, $0.id) > ($1.position, $1.name, $1.id) }
            stack.append(contentsOf: next.map { ($0.id, depth + 1) })
        }
        return result
    }
}
