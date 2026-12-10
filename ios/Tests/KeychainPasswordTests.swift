import Foundation
import NeoKit
import Testing

@testable import MumbleNeo

/// Remembered server passwords in the app's real Keychain (these tests run
/// inside the app on the simulator), under a service of their own.
@MainActor
@Suite struct KeychainPasswordTests {
    let service = "org.thenets.mumbleneo.ios.tests.password"

    @Test func aPasswordSurvivesANewStore() {
        let address = "voice.example.com"
        PasswordStore(secrets: KeychainSecrets(service: service)).setPassword("hunter2", for: address)
        defer { PasswordStore(secrets: KeychainSecrets(service: service)).setPassword(nil, for: address) }
        let again = PasswordStore(secrets: KeychainSecrets(service: service))
        #expect(again.password(for: address) == "hunter2")
        #expect(again.password(for: "https://voice.example.com:443") == "hunter2")
    }
}
