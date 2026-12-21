import CryptoKit
import Foundation
import Security

struct WatchHTTPStatusError: LocalizedError {
    let status: Int

    var errorDescription: String? { "The server answered HTTP \(status)." }
}

struct WatchRelayCertificatePin: Sendable {
    let bytes: Data

    init(bytes: Data) {
        self.bytes = bytes
    }

    init(_ fingerprint: String) throws {
        let hex = fingerprint.utf8.filter { $0 != 0x3A && $0 != 0x20 }
        guard hex.count == 64,
              hex.allSatisfy({ (0x30...0x39).contains($0) || (0x41...0x46).contains($0) || (0x61...0x66).contains($0) })
        else { throw WatchRelayError.invalidFingerprint }
        var bytes = Data(capacity: 32)
        for offset in stride(from: 0, to: hex.count, by: 2) {
            let pair = String(decoding: hex[offset..<(offset + 2)], as: UTF8.self)
            guard let byte = UInt8(pair, radix: 16) else { throw WatchRelayError.invalidFingerprint }
            bytes.append(byte)
        }
        self.bytes = bytes
    }

    static func digest(ofCertificateDER der: Data) -> Data {
        Data(SHA256.hash(data: der))
    }

    static func display(_ digest: Data) -> String {
        digest.map { String(format: "%02X", $0) }.joined(separator: ":")
    }
}

// Each session uses a single delegate and URL. Both discovery and relay
// upgrades use the same trust and redirect policy.
class WatchHTTPSDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let url: URL
    private let pins: [WatchRelayCertificatePin]
    private let fail: @Sendable (any Error) -> Void

    init(url: URL, pins: [WatchRelayCertificatePin], fail: @escaping @Sendable (any Error) -> Void) {
        self.url = url
        self.pins = pins
        self.fail = fail
    }

    static func configuration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.tlsMinimumSupportedProtocolVersion = .TLSv12
        return configuration
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        fail(WatchRelayError.redirected)
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let protectionSpace = challenge.protectionSpace
        guard protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = protectionSpace.serverTrust
        else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if SecTrustEvaluateWithError(trust, nil) {
            completionHandler(.useCredential, URLCredential(trust: trust))
            return
        }
        guard let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        let brackets = CharacterSet(charactersIn: "[]")
        let expectedHost = url.host(percentEncoded: false)?.trimmingCharacters(in: brackets)
        let challengeHost = protectionSpace.host.trimmingCharacters(in: brackets)
        let challengePort = protectionSpace.port > 0 ? protectionSpace.port : 443
        let sameAuthority = expectedHost?.caseInsensitiveCompare(challengeHost) == .orderedSame
            && (url.port ?? 443) == challengePort
        let der = SecCertificateCopyData(leaf) as Data
        let digest = WatchRelayCertificatePin.digest(ofCertificateDER: der)
        if sameAuthority && pins.contains(where: { $0.bytes == digest }) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            fail(WatchRelayError.untrustedCertificate(der: der, digest: digest, pinMismatch: sameAuthority && !pins.isEmpty))
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}
