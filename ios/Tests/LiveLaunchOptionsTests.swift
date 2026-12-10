import NeoKit
import Testing

@testable import MumbleNeo

/// The live engine's and test mode's launch switches.
@Suite struct LiveLaunchOptionsTests {
    func parse(_ values: [String: String]) -> LaunchOptions {
        LaunchOptions.parse { values[$0] }
    }

    @Test func identityFile() {
        #expect(parse([:]).identityFile == nil)
        #expect(parse(["NEO_IDENTITY_FILE": "/tmp/id.key"]).identityFile == "/tmp/id.key")
    }

    @Test func testModeJoinsAndKeepsEverythingInMemory() throws {
        let o = parse(["NEO_TEST_JOIN": "127.0.0.1:8443/Side", "NEO_TEST_TOFU": "accept"])
        let t = try #require(o.test)
        #expect(t.address == "127.0.0.1:8443")
        #expect(t.channel == "Side")
        #expect(t.name.hasPrefix("iphone-"))
        #expect(t.acceptCertificate)
        #expect(o.ephemeral)
        #expect(o.fake == nil)
    }

    @Test func aFakeRunHasNoTestMode() {
        #expect(parse(["NEO_FAKE": "default", "NEO_TEST_JOIN": "h:1"]).test == nil)
        #expect(parse([:]).test == nil)
    }
}
