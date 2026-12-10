import NeoKit
import Testing

@testable import MumbleNeo

@Suite struct LaunchOptionsTests {
    func parse(_ values: [String: String]) -> LaunchOptions {
        LaunchOptions.parse { values[$0] }
    }

    @Test func nothingSetIsALiveRunThatPersists() {
        let o = parse([:])
        #expect(o.fake == nil)
        #expect(!o.ephemeral)
        #expect(o.screen == nil)
        #expect(o.warnings.isEmpty)
    }

    @Test func everyScenarioByItsMacOSName() {
        for s in FakeScenario.allCases {
            #expect(parse(["NEO_FAKE": s.rawValue]).fake == s)
        }
        #expect(parse(["NEO_FAKE": "name-taken"]).fake == .nameTaken)
        #expect(parse(["NEO_FAKE": "1"]).fake == .default)
    }

    @Test func anUnknownScenarioFallsBackToJoinWithAWarning() {
        let o = parse(["NEO_FAKE": "nope"])
        #expect(o.fake == .join)
        #expect(o.warnings.count == 1)
    }

    @Test func fakeImpliesEphemeral() {
        #expect(parse(["NEO_FAKE": "quiet"]).ephemeral)
        #expect(parse(["NEO_EPHEMERAL": "1"]).ephemeral)
        #expect(!parse(["NEO_EPHEMERAL": "0"]).ephemeral)
    }

    @Test func screens() {
        #expect(parse(["NEO_SCREEN": "chat"]).screen == .chat)
        #expect(parse(["NEO_SCREEN": "Settings"]).screen == .settings)
        #expect(parse(["NEO_SCREEN": "dm"]).screen == .directMessage)
        #expect(parse(["NEO_SCREEN": "member"]).screen == .member(2))
        #expect(parse(["NEO_SCREEN": "member:4"]).screen == .member(4))
        #expect(parse(["NEO_SCREEN": "member:x"]).screen == nil)
        #expect(parse(["NEO_SCREEN": "member:x"]).warnings.count == 1)
        // macOS's switch name opens Settings too; NEO_SCREEN wins.
        #expect(parse(["NEO_SETTINGS": "1"]).screen == .settings)
        #expect(parse(["NEO_SETTINGS": "1", "NEO_SCREEN": "chat"]).screen == .chat)
    }

    @Test func appearanceMicModeAndDemo() {
        #expect(parse(["NEO_APPEARANCE": "dark"]).appearance == .dark)
        #expect(parse(["NEO_APPEARANCE": "light"]).appearance == .light)
        #expect(parse(["NEO_APPEARANCE": "sepia"]).appearance == nil)
        #expect(parse(["NEO_MIC_MODE": "ptt"]).micMode == .ptt)
        #expect(parse(["NEO_MIC_MODE": "ptt-mute"]).micMode == .pttMute)
        #expect(parse(["NEO_MIC_MODE": "loud"]).micMode == nil)
        #expect(parse(["NEO_DEMO_VOICE": "1"]).demoVoice)
        #expect(parse(["NEO_AUTOJOIN": "1"]).autoJoin)
        #expect(!parse([:]).autoJoin)
        #expect(parse(["NEO_ORIENTATION": "landscape"]).landscape)
        #expect(!parse([:]).landscape)
    }

    @Test func dialogsUseTheMacOSNames() {
        #expect(parse(["NEO_DIALOG": "serverInfo"]).dialogRoute == .serverInfo)
        #expect(parse(["NEO_DIALOG": "userInfo"]).dialogRoute == .userInfo(session: 2))
        #expect(parse(["NEO_DIALOG": "nothing"]).dialogRoute == nil)
    }
}

@Suite struct JoinCodeTests {
    @Test func linkCodesAndTokens() {
        #expect(PhoneJoinCode.classify("") == nil)
        #expect(PhoneJoinCode.classify("  ") == nil)
        #expect(PhoneJoinCode.classify("abcde-fghjk") == .linkCode("abcde-fghjk"))
        #expect(PhoneJoinCode.classify("ABCDE FGHJK") == .linkCode("ABCDE FGHJK"))
        // I and O are not in the alphabet: a token.
        #expect(PhoneJoinCode.classify("ABCDE-FGHIO") == .adminToken("ABCDE-FGHIO"))
        #expect(PhoneJoinCode.classify(" s3cret-token ") == .adminToken("s3cret-token"))
    }
}
