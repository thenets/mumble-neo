import Foundation

struct WatchRelayEndpoint: Sendable {
    let url: URL
    let authority: String
    let usesInfoAuthority: Bool

    /// Resolve the advertised relay against the HTTPS URL that served the info document.
    init(advertisedURL: String, infoURL: URL) throws {
        guard let info = URLComponents(url: infoURL, resolvingAgainstBaseURL: true),
              info.scheme?.lowercased() == "https",
              let infoHost = info.encodedHost, !infoHost.isEmpty,
              info.user == nil, info.password == nil,
              !advertisedURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let resolved = URL(string: advertisedURL, relativeTo: infoURL),
              var relay = URLComponents(url: resolved, resolvingAgainstBaseURL: true),
              let relayHost = relay.encodedHost, !relayHost.isEmpty,
              relay.user == nil, relay.password == nil
        else { throw WatchRelayError.invalidEndpoint }

        switch relay.scheme?.lowercased() {
        case "https", "wss": relay.scheme = "wss"
        default: throw WatchRelayError.invalidEndpoint
        }
        let port = relay.port ?? 443
        guard (1...65535).contains(port) else { throw WatchRelayError.invalidEndpoint }

        // Keep the signing authority consistent with the HTTP Host header.
        relay.host = relay.host?.lowercased()
        relay.port = port == 443 ? nil : port
        relay.fragment = nil
        guard let url = relay.url, let host = relay.encodedHost else {
            throw WatchRelayError.invalidEndpoint
        }

        self.url = url
        authority = port == 443 ? host : "\(host):\(port)"
        usesInfoAuthority = relayHost.caseInsensitiveCompare(infoHost) == .orderedSame
            && port == (info.port ?? 443)
    }
}

enum WatchRelayError: LocalizedError, Equatable {
    case invalidEndpoint
    case invalidFingerprint
    case unexpectedSubprotocol(String?)
    case untrustedCertificate(der: Data, digest: Data, pinMismatch: Bool)
    case redirected
    case closed
    case textMessage
    case messageTooLarge

    var errorDescription: String? {
        switch self {
        case .invalidEndpoint: return "The server advertised an invalid secure relay URL."
        case .invalidFingerprint: return "The saved certificate fingerprint is invalid."
        case .unexpectedSubprotocol: return "The server did not negotiate the Neo relay protocol."
        case let .untrustedCertificate(_, digest, pinMismatch):
            let fingerprint = WatchRelayCertificatePin.display(digest)
            return pinMismatch
                ? "The server certificate changed (SHA-256 \(fingerprint))."
                : "The server certificate is untrusted (SHA-256 \(fingerprint))."
        case .redirected: return "The server redirected the transport request."
        case .closed: return "The relay connection closed."
        case .textMessage: return "The relay sent a text message."
        case .messageTooLarge: return "The relay message exceeds 70,000 bytes."
        }
    }
}
