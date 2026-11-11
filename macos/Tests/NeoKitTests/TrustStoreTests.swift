import Foundation
import Testing

@testable import NeoKit

@Suite("TrustStore")
@MainActor
struct TrustStoreTests {
    static let a = String(repeating: "ab", count: 32)
    static let b = String(repeating: "cd", count: 32)

    @Test func policyAsksThenAcceptsThePinAndRefusesAnother() {
        #expect(TrustPolicy.decide(pinned: nil, presented: Self.a) == .ask)
        #expect(TrustPolicy.decide(pinned: Self.a, presented: Self.a) == .accept)
        // Case and separators do not matter.
        #expect(TrustPolicy.decide(pinned: TrustPolicy.display(Self.a), presented: Self.a.uppercased()) == .accept)
        #expect(TrustPolicy.decide(pinned: Self.a, presented: Self.b) == .refuse(pinned: Self.a))
    }

    @Test func fingerprintsNormaliseAndConvert() {
        #expect(TrustPolicy.normalize("AB:" + String(repeating: "CD:", count: 30) + "EF") == "ab" + String(repeating: "cd", count: 30) + "ef")
        #expect(TrustPolicy.normalize("abc") == nil)
        #expect(TrustPolicy.normalize(String(repeating: "zz", count: 32)) == nil)
        #expect(TrustPolicy.bytes(Self.a) == Data(repeating: 0xab, count: 32))
        #expect(TrustPolicy.display(Data([0x0a, 0xff])) == "0A:FF")
    }

    @Test func addressesKeyByHostAndPort() {
        #expect(TrustPolicy.addressKey("Voice.Example") == "voice.example:8443")
        #expect(TrustPolicy.addressKey(" voice.example:9000 ") == "voice.example:9000")
        #expect(TrustPolicy.addressKey("https://voice.example/") == "voice.example:443")
        #expect(TrustPolicy.addressKey("https://voice.example:8443") == "voice.example:8443")
        #expect(TrustPolicy.addressKey("[::1]") == "[::1]:8443")
        #expect(TrustPolicy.addressKey("[::1]:9000") == "[::1]:9000")
        #expect(TrustPolicy.addressKey("::1") == "[::1]:8443")
    }

    @Test func pinsPersistPerAddressAndCanBeForgotten() {
        let storage = MemoryStorage()
        let t = TrustStore(storage: storage)
        t.pin(TrustPolicy.display(Self.a), for: "voice.example")
        #expect(t.pinned("voice.example:8443") == Self.a)
        #expect(t.pinned("other.example") == nil)
        // Another instance over the same storage sees it.
        #expect(TrustStore(storage: storage).pinned("VOICE.example:8443") == Self.a)
        t.pin("not a fingerprint", for: "voice.example")
        #expect(t.pinned("voice.example") == Self.a)
        t.forget("voice.example:8443")
        #expect(TrustStore(storage: storage).pinned("voice.example") == nil)
    }

    @Test func passwordsGoToTheSecretStoreByAddress() {
        let secrets = MemorySecrets()
        let p = PasswordStore(secrets: secrets)
        p.setPassword("hunter2", for: "voice.example")
        #expect(p.password(for: "voice.example:8443") == "hunter2")
        #expect(secrets.secret("voice.example:8443") == "hunter2")
        p.setPassword(nil, for: "voice.example")
        #expect(p.password(for: "voice.example") == nil)
    }

    @Test func aChangedCertificateIsNotTrustedInOneClick() {
        let engine = FakeEngine()
        let storage = MemoryStorage()
        let trust = TrustStore(storage: storage)
        trust.pin(Self.a, for: "voice.example")
        let model = AppModel(
            engine: engine, settings: SettingsStore(storage: storage), recents: RecentServers(storage: storage), storage: storage,
            trust: trust)
        model.join(ConnectOptions(address: "voice.example", name: "Zed"))
        model.handle(.untrustedCert(UntrustedCert(address: "voice.example", fingerprint: Self.b, changedFrom: Self.a)))
        model.trustCertificate()
        #expect(trust.pinned("voice.example") == Self.a)
        #expect(model.untrusted != nil)
        model.forgetCertificate()
        #expect(trust.pinned("voice.example") == nil)
        #expect(model.untrusted == nil)
        engine.dispose()
    }
}
