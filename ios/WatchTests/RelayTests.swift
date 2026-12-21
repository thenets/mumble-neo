import Foundation
import Testing

@testable import MumbleNeoWatch

@Suite struct RelayTests {
    private let infoURL = URL(string: "https://voice.example:8443/api/v1/info")!

    @Test func resolvesRelayAgainstTheInfoURL() throws {
        let rootRelative = try WatchRelayEndpoint(advertisedURL: "/neo/v1/ws", infoURL: infoURL)
        #expect(rootRelative.url.absoluteString == "wss://voice.example:8443/neo/v1/ws")
        #expect(rootRelative.authority == "voice.example:8443")
        #expect(rootRelative.usesInfoAuthority)

        let relative = try WatchRelayEndpoint(advertisedURL: "../relay?key=1#ignore", infoURL: infoURL)
        #expect(relative.url.absoluteString == "wss://voice.example:8443/api/relay?key=1")
    }

    @Test func resolvesAbsoluteAddressesAndScopesTheSavedPin() throws {
        let separate = try WatchRelayEndpoint(
            advertisedURL: "https://RELAY.example:443/proxy/relay",
            infoURL: infoURL
        )
        #expect(separate.url.absoluteString == "wss://relay.example/proxy/relay")
        #expect(separate.authority == "relay.example")
        #expect(!separate.usesInfoAuthority)

        let otherPort = try WatchRelayEndpoint(advertisedURL: "//voice.example:8444/relay", infoURL: infoURL)
        #expect(!otherPort.usesInfoAuthority)

        let ipv6Info = try #require(URL(string: "https://[::1]:8443/api/v1/info"))
        let ipv6 = try WatchRelayEndpoint(advertisedURL: "wss://[::1]:8443/relay", infoURL: ipv6Info)
        #expect(ipv6.authority == "[::1]:8443")
        #expect(ipv6.usesInfoAuthority)
    }

    @Test(arguments: [
        "",
        "  ",
        "ws://voice.example/neo/v1/ws",
        "http://voice.example/neo/v1/ws",
        "wss:///neo/v1/ws",
        "wss://user:password@voice.example/neo/v1/ws",
        "wss://voice.example:0/neo/v1/ws",
        "wss://voice.example:65536/neo/v1/ws",
    ]) func rejectsInvalidEndpoints(advertisedURL: String) {
        #expect(throws: WatchRelayError.invalidEndpoint) {
            try WatchRelayEndpoint(advertisedURL: advertisedURL, infoURL: infoURL)
        }
    }

    @Test func validatesBinaryMessageBoundaries() throws {
        let data = Data(repeating: 0xff, count: WatchRelaySocket.maximumMessageSize)
        #expect(try WatchRelaySocket.binaryData(from: .data(data)) == data)
        #expect(throws: WatchRelayError.textMessage) {
            try WatchRelaySocket.binaryData(from: .string("neo.v1"))
        }
        #expect(throws: WatchRelayError.messageTooLarge) {
            try WatchRelaySocket.validateSize(data + Data([0xff]))
        }
    }

    @Test func matchesAHexPinToTheSHA256OfCertificateBytes() throws {
        let fingerprint = "BA:78:16:BF:8F:01:CF:EA:41:41:40:DE:5D:AE:22:23:"
            + "B0:03:61:A3:96:17:7A:9C:B4:10:FF:61:F2:00:15:AD"
        let digest = WatchRelayCertificatePin.digest(ofCertificateDER: Data("abc".utf8))
        #expect(try WatchRelayCertificatePin(fingerprint).bytes == digest)
        #expect(try WatchRelayCertificatePin(fingerprint.lowercased().replacingOccurrences(of: ":", with: " ")).bytes == digest)
        #expect(WatchRelayCertificatePin.display(digest) == fingerprint)
    }

    @Test(arguments: [
        "",
        String(repeating: "A", count: 63),
        String(repeating: "+A", count: 32),
        String(repeating: "Ａ", count: 64),
    ]) func rejectsMalformedCertificatePins(fingerprint: String) {
        #expect(throws: WatchRelayError.invalidFingerprint) {
            try WatchRelayCertificatePin(fingerprint)
        }
    }
}
