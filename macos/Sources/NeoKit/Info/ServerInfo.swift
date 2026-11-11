// What the server info dialog shows (a port of
// web/src/components/dialogs/ServerInfoDialog.tsx). The web client fetches
// /api/v1/info itself; here libneo already fetched it for the connection
// (over the pinned HTTPS connection) and reports it in every STATUS
// (libneo.v1.ServerInfo), so LiveEngine keeps the last one.

import Foundation
import NeoProto

/// /api/v1/info as libneo reported it.
public struct ServerInfoSummary: Equatable, Sendable {
    public var name: String
    public var version: String
    /// The info layer's protocol and the session protocol (from ServerHello; 0 before it).
    public var infoProtocol: UInt32
    public var sessionProtocol: UInt32
    public var passwordRequired: Bool
    public var maxUsers: UInt32
    public var webtransportURL: String
    public var hasRelay: Bool
    /// The QUIC certificate's hashes, base64 as /api/v1/info lists them (empty: CA-signed).
    public var certHashes: [String]
    /// When the current QUIC certificate expires, ms since the epoch.
    public var certNotAfter: Double?

    public init(
        name: String, version: String, infoProtocol: UInt32 = 1, sessionProtocol: UInt32 = 0, passwordRequired: Bool = false,
        maxUsers: UInt32 = 0, webtransportURL: String = "", hasRelay: Bool = false, certHashes: [String] = [],
        certNotAfter: Double? = nil
    ) {
        self.name = name
        self.version = version
        self.infoProtocol = infoProtocol
        self.sessionProtocol = sessionProtocol
        self.passwordRequired = passwordRequired
        self.maxUsers = maxUsers
        self.webtransportURL = webtransportURL
        self.hasRelay = hasRelay
        self.certHashes = certHashes
        self.certNotAfter = certNotAfter
    }

    public init(_ p: Libneo_V1_ServerInfo) {
        self.init(
            name: p.name, version: p.version, infoProtocol: p.infoProtocol, sessionProtocol: p.sessionProtocol,
            passwordRequired: p.passwordRequired, maxUsers: p.maxUsers, webtransportURL: p.webtransportURL,
            hasRelay: p.hasRelay_p, certHashes: p.certHashes.map { $0.base64EncodedString() },
            certNotAfter: p.certNotAfterUnix > 0 ? Double(p.certNotAfterUnix) * 1000 : nil)
    }
}

/// An engine that knows the server's /api/v1/info.
@MainActor
public protocol ServerInfoProviding: AnyObject {
    var serverInfo: ServerInfoSummary? { get }
}

extension LiveEngine: ServerInfoProviding {}

extension FakeEngine: ServerInfoProviding {
    /// The scripted server's info, while a session is up.
    public var serverInfo: ServerInfoSummary? {
        guard case .connected = status else { return nil }
        return ServerInfoSummary(
            name: "Fake Server", version: "0.0.0-fake", sessionProtocol: 2, maxUsers: FakeEngine.config.maxUsers,
            webtransportURL: "https://voice.example:8443/neo/v1", hasRelay: true,
            certHashes: ["q83vASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4k=", "ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA="],
            certNotAfter: Date().addingTimeInterval(9 * 24 * 3600).timeIntervalSince1970 * 1000)
    }
}

extension AppModel {
    /// The server's /api/v1/info, when the engine knows it.
    public var serverInfo: ServerInfoSummary? { (engine as? ServerInfoProviding)?.serverInfo }
}

/// One label and value of an info dialog.
public struct InfoRow: Equatable, Sendable, Identifiable {
    public var label: String
    public var value: String
    /// Monospaced and copyable (hashes, addresses, fingerprints).
    public var copyable: Bool
    public var id: String { label }
    public init(_ label: String, _ value: String, copyable: Bool = false) {
        self.label = label
        self.value = value
        self.copyable = copyable
    }
}

public enum ServerInfoRows {
    /// The dialog's title: the configured name, else the info's, else "Server".
    public static func title(config: ServerConfig?, info: ServerInfoSummary?) -> String {
        if let n = config?.serverName, !n.isEmpty { return n }
        if let n = info?.name, !n.isEmpty { return n }
        return "Server"
    }

    /// "mumble-neo 1.2.3 · protocol 1".
    public static func subtitle(_ info: ServerInfoSummary?) -> String? {
        info.map { "mumble-neo \($0.version) · protocol \($0.infoProtocol)" }
    }

    /// The Server section (web: Name … Next hash).
    public static func server(_ i: ServerInfoSummary, online: Int, config: ServerConfig?, now: Double) -> [InfoRow] {
        let max = i.maxUsers > 0 ? "\(i.maxUsers)" : (config?.maxUsers ?? 0) > 0 ? "\(config!.maxUsers)" : "∞"
        var cert: String
        if i.certHashes.isEmpty {
            cert = "CA-signed"
        } else {
            cert = "self-signed, pinned by hash"
            if let end = i.certNotAfter {
                let when = Date(timeIntervalSince1970: end / 1000).formatted(date: .abbreviated, time: .shortened)
                cert += " · expires \(end > now ? "in \(InfoFormat.span(ms: end - now))" : "now") (\(when))"
            }
        }
        var rows = [
            InfoRow("Name", i.name),
            InfoRow("Version", i.version),
            InfoRow("Online", "\(online) / \(max)"),
            InfoRow("Password", i.passwordRequired ? "required" : "none"),
            InfoRow("Address", i.webtransportURL, copyable: true),
            InfoRow("Relay", i.hasRelay ? "available (WebSocket over HTTPS)" : "none"),
            InfoRow("Certificate", cert),
        ]
        for (n, h) in i.certHashes.enumerated() {
            rows.append(InfoRow(n == 0 ? "Current hash" : n == 1 ? "Next hash" : "Hash \(n + 1)", h, copyable: true))
        }
        return rows
    }

    /// The Limits section (web: Bandwidth … Suggests).
    public static func limits(_ c: ServerConfig) -> [InfoRow] {
        var rows = [
            InfoRow("Bandwidth", "\(Int((Double(c.maxBandwidth) / 1000).rounded())) kbit/s per speaker"),
            InfoRow("Text message", "\(InfoFormat.count(c.textMessageLength)) characters"),
            InfoRow("Comment", "\(InfoFormat.count(c.maxCommentLength)) bytes"),
            InfoRow("Avatar", InfoFormat.kib(c.maxAvatarBytes)),
            InfoRow("Attachment", InfoFormat.kib(c.maxAttachmentBytes)),
            InfoRow("Messages", "\(c.messageLimit)/s, bursts of \(c.messageBurst)"),
            InfoRow("Channel depth", c.channelNestingLimit > 0 ? "\(c.channelNestingLimit)" : "∞"),
            InfoRow("Listeners", c.maxListenersPerUser > 0 ? "\(c.maxListenersPerUser) per user" : "unlimited"),
            InfoRow("Registration", c.registeredOnly ? "registered users only" : "anyone may join"),
            InfoRow("Recording", c.allowRecording ? "allowed" : "not allowed"),
        ]
        let suggests = [c.suggestPushToTalk ? "push to talk" : nil, c.suggestPositional ? "positional audio" : nil].compactMap { $0 }
        if !suggests.isEmpty { rows.append(InfoRow("Suggests", suggests.joined(separator: ", "))) }
        return rows
    }
}
