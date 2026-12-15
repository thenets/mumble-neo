import Foundation
import Testing

@testable import NeoKit

private func decide(flag: String? = nil, test: Bool = false, fake: Bool = false, debug: Bool = false, bundled: Bool = true) -> UpdaterSwitch {
    UpdaterSwitch.decide(.init(flag: flag, testMode: test, fake: fake, debugBuild: debug, bundled: bundled))
}

@Suite("Updates: feed per channel")
struct UpdateFeedTests {
    @Test func eachChannelHasItsOwnAppcast() {
        #expect(UpdateFeed.url(for: .stable) == "https://dist.thenets.org/mumble-neo/stable/appcast.xml")
        #expect(UpdateFeed.url(for: .beta) == "https://dist.thenets.org/mumble-neo/beta/appcast.xml")
    }

    @Test func storedChannelFallsBackToStable() {
        #expect(UpdateChannel(stored: "beta") == .beta)
        #expect(UpdateChannel(stored: "stable") == .stable)
        #expect(UpdateChannel(stored: nil) == .stable)
        #expect(UpdateChannel(stored: "nightly") == .stable)
        #expect(UpdateChannel(stored: "") == .stable)
    }

    @Test func overrideReplacesTheChannelFeed() {
        let local = "http://127.0.0.1:8765/appcast.xml"
        #expect(UpdateFeed.resolve(channel: .stable, override: local) == local)
        #expect(UpdateFeed.resolve(channel: .beta, override: " \(local) ") == local)
        #expect(UpdateFeed.resolve(channel: .beta, override: "https://example.org/a.xml") == "https://example.org/a.xml")
    }

    @Test func unusableOverrideIsIgnored() {
        for bad in [nil, "", "   ", "not a url", "ftp://host/a.xml", "file:///tmp/appcast.xml", "http://"] {
            #expect(UpdateFeed.resolve(channel: .beta, override: bad) == UpdateFeed.url(for: .beta), "\(bad ?? "nil")")
        }
    }

    @Test func onlyAMissingFeedIsAnUnpublishedChannel() {
        #expect(UpdateFeed.isUnpublished(httpStatus: 404))
        #expect(UpdateFeed.isUnpublished(httpStatus: 410))
        for other in [nil, 200, 304, 403, 500, 503] as [Int?] {
            #expect(!UpdateFeed.isUnpublished(httpStatus: other), "\(other ?? 0)")
        }
    }

    @Test func infoPlistFeedIsTheStableOne() throws {
        // The built-in SUFeedURL must stay the default channel's feed.
        let plist = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/Info.plist")
        let dict = try #require(NSDictionary(contentsOf: plist))
        #expect(dict["SUFeedURL"] as? String == UpdateFeed.url(for: UpdateChannel.default))
        #expect(dict["SUPublicEDKey"] as? String == "FG5kMIDC+tiXCxkFTXstDAQJ3dPLgtPej5C5drvM7z8=")
        #expect(dict["SUEnableAutomaticChecks"] as? Bool == true)
        #expect(dict["SUAutomaticallyUpdate"] == nil)
        #expect(dict["SUVerifyUpdateBeforeExtraction"] as? Bool == true)
        #expect(dict["SURequireSignedFeed"] as? Bool == true)
        #expect(dict["SUSignedFeedFailureExpirationInterval"] as? Int == 0)
    }

    @Test func signedAppcastBuildCannotGoBackwards() {
        #expect(UpdateFeed.acceptedBuild("900", latest: 900) == 900)
        #expect(UpdateFeed.acceptedBuild("901", latest: 900) == 901)
        #expect(UpdateFeed.acceptedBuild("899", latest: 900) == nil)
        for invalid in ["0", "", "-1", "1.2", "+900", "900x", " 901", "999999999999999999999999"] {
            #expect(UpdateFeed.acceptedBuild(invalid, latest: 0) == nil)
        }
    }
}

@Suite("Updates: off switches")
struct UpdaterSwitchTests {
    @Test func onInAReleaseBuildOfTheApp() {
        #expect(decide() == .on)
    }

    @Test func offInTestModeFakeRunsAndDebugBuilds() {
        #expect(decide(test: true) == .off(.testMode))
        #expect(decide(fake: true) == .off(.fake))
        #expect(decide(debug: true) == .off(.debugBuild))
        #expect(decide(test: true, debug: true) == .off(.testMode))
        #expect(decide(bundled: false) == .off(.notBundled))
    }

    @Test func explicitFlagWins() {
        for on in ["1", "true", "YES", " on "] {
            #expect(decide(flag: on, test: true, fake: true, debug: true) == .on)
        }
        for off in ["0", "false", "no", "OFF"] {
            #expect(decide(flag: off) == .off(.disabled))
        }
        // Anything else is as if unset.
        #expect(decide(flag: "maybe", debug: true) == .off(.debugBuild))
        #expect(decide(flag: "", debug: false) == .on)
    }

    @Test func cannotRunOutsideTheBundleEvenWhenAsked() {
        #expect(decide(flag: "1", bundled: false) == .off(.notBundled))
    }

    @Test func everyOffStateExplainsItself() {
        #expect(UpdaterSwitch.on.explanation == nil)
        for r in [UpdaterSwitch.Reason.disabled, .testMode, .fake, .debugBuild, .notBundled] {
            #expect(UpdaterSwitch.off(r).explanation?.isEmpty == false)
            #expect(!UpdaterSwitch.off(r).isOn)
        }
    }
}

@Suite("Updates: a live session is not cut")
struct UpdatePolicyTests {
    static let err = ClientError(code: .unreachable, message: "x", retriable: true)

    @Test func idleShowsAndRelaunchesNow() {
        #expect(UpdatePolicy.showScheduledUpdateNow(.idle))
        #expect(UpdatePolicy.showScheduledUpdateNow(.idle(error: Self.err)))
        #expect(UpdatePolicy.relaunch(.idle) == .now)
    }

    @Test func anySessionHoldsTheUpdateAndAsksBeforeRelaunching() {
        let busy: [ConnectionStatus] = [
            .fetchingInfo(attempt: 1), .connecting(attempt: 1), .authenticating(attempt: 1), .syncing(attempt: 1),
            .connected(session: 3), .reconnecting(attempt: 2, retryAt: 0, lastError: Self.err),
        ]
        for s in busy {
            #expect(UpdatePolicy.busy(s), "\(s)")
            #expect(!UpdatePolicy.showScheduledUpdateNow(s), "\(s)")
            #expect(UpdatePolicy.relaunch(s) == .confirm, "\(s)")
        }
    }
}
