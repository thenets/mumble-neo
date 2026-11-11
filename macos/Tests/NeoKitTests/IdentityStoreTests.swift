import CryptoKit
import Foundation
import Testing

@testable import NeoKit

/// internal/identity/testdata/webcrypto_vectors.json: keys, transcripts and
/// signatures WebCrypto produced, which the server's identity package checks
/// against too.
struct WebCryptoVector: Decodable {
    let transcript: String
    let spki: String
    let fingerprint: String
    let signature: String
}

enum Vectors {
    static var all: [WebCryptoVector] {
        get throws {
            // Tests/NeoKitTests/<this file> -> the repo root.
            let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
            let url = root.appendingPathComponent("server/internal/identity/testdata/webcrypto_vectors.json")
            struct File: Decodable { let vectors: [WebCryptoVector] }
            return try JSONDecoder().decode(File.self, from: Data(contentsOf: url)).vectors
        }
    }
}

extension Data {
    init(hex: String) {
        var d = Data()
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            d.append(UInt8(hex[i..<j], radix: 16)!)
            i = j
        }
        self = d
    }
}

@Suite("IdentityStore")
struct IdentityStoreTests {
    @Test func spkiAndFingerprintMatchWebCrypto() throws {
        let vectors = try Vectors.all
        #expect(!vectors.isEmpty)
        for v in vectors {
            let spki = Data(hex: v.spki)
            #expect(spki.count == 91)
            #expect(IdentityStore.fingerprint(spki: spki) == v.fingerprint)
            // CryptoKit reads WebCrypto's SPKI and writes the same bytes back.
            let pub = try P256.Signing.PublicKey(derRepresentation: spki)
            #expect(pub.derRepresentation == spki)
        }
    }

    @Test func webCryptoSignaturesVerifyAsP1363() throws {
        for v in try Vectors.all {
            let pub = try P256.Signing.PublicKey(derRepresentation: Data(hex: v.spki))
            let sig = try P256.Signing.ECDSASignature(rawRepresentation: Data(hex: v.signature))
            #expect(pub.isValidSignature(sig, for: Data(hex: v.transcript)))
            // A different transcript does not verify.
            #expect(!pub.isValidSignature(sig, for: Data(hex: v.transcript) + Data([0])))
        }
    }

    @Test func fileStoreCreatesOnceThenLoadsTheSameKey() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("neo-identity-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let storage = FileKeyStorage(url: dir.appendingPathComponent("identity.key"))
        let a = try IdentityStore.loadOrCreate(storage)
        let b = try IdentityStore.loadOrCreate(storage)
        #expect(a.fingerprint == b.fingerprint)
        #expect(a.spki.count == 91)
        #expect(a.fingerprint.count == 64 && a.fingerprint == a.fingerprint.lowercased())
        let attrs = try FileManager.default.attributesOfItem(atPath: storage.url.path)
        #expect((attrs[.posixPermissions] as? Int) == 0o600)
        try storage.delete()
        #expect(try IdentityStore.loadOrCreate(storage).fingerprint != a.fingerprint)
    }

    @Test func theSignCallbackProducesVerifiableRawSignatures() throws {
        let key = try IdentityStore.loadOrCreate(MemoryKeyStorage())
        let transcript = Data(hex: try Vectors.all[0].transcript)
        let sig = try #require(key.sign(transcript))
        #expect(sig.count == 64)
        let pub = try P256.Signing.PublicKey(derRepresentation: key.spki)
        #expect(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: sig), for: transcript))
        // From another thread, as libneo calls it (the key is Sendable).
        let fromThread = try #require(DispatchQueue.global().sync { key.sign(Data("e2ee".utf8)) })
        #expect(pub.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: fromThread), for: Data("e2ee".utf8)))
    }

    @Test func garbageInStorageIsReplacedByANewKey() throws {
        let storage = MemoryKeyStorage()
        try storage.save(Data([1, 2, 3]))
        let key = try IdentityStore.loadOrCreate(storage)
        #expect(try storage.load()?.raw == key.privateKey.rawRepresentation)
    }
}
