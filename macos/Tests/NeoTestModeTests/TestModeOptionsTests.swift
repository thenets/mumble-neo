import NeoKit
import NeoTestMode
import Testing

@Suite("Test mode options")
struct TestModeOptionsTests {
    func parse(_ env: [String: String], prefix: String = "mac") -> TestModeOptions? {
        TestModeOptions.parse({ env[$0] }, namePrefix: prefix, pid: 42)
    }

    @Test func offWithoutAJoin() {
        #expect(parse([:]) == nil)
    }

    @Test func joinWithTheDefaults() throws {
        let o = try #require(parse(["NEO_TEST_JOIN": "127.0.0.1:8443"]))
        #expect(o.address == "127.0.0.1:8443")
        #expect(o.channel == nil)
        #expect(o.name == "mac-42")
        #expect(o.transport == nil)
        #expect(!o.acceptCertificate)
        #expect(parse(["NEO_TEST_JOIN": "h:1"], prefix: "iphone")?.name == "iphone-42")
    }

    @Test func channelNameTransportAndTofu() throws {
        let o = try #require(parse([
            "NEO_TEST_JOIN": "voice.example.com:443/Side%20Room", "NEO_TEST_NAME": "bot",
            "NEO_TEST_TRANSPORT": "relay", "NEO_TEST_TOFU": "accept",
        ]))
        #expect(o.address == "voice.example.com:443")
        #expect(o.channel == "Side Room")
        #expect(o.name == "bot")
        #expect(o.transport == .relay)
        #expect(o.acceptCertificate)
        #expect(parse(["NEO_TEST_JOIN": "h:1/"])?.channel == nil)
        #expect(parse(["NEO_TEST_JOIN": "h:1", "NEO_TEST_TRANSPORT": "quic"])?.transport == .quic)
    }

    @Test func aUrlKeepsItsSlashes() {
        #expect(parse(["NEO_TEST_JOIN": "https://voice.example.com/x"])?.address == "https://voice.example.com/x")
    }
}
