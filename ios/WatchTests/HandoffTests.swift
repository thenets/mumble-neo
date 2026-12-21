import Foundation
import Testing

@testable import MumbleNeoWatch

@MainActor
@Suite struct HandoffTests {
    @Test func watchDeclaresCallKitAndAudioBackgroundModes() throws {
        let modes = try #require(Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])
        #expect(modes.contains("voip"))
        #expect(modes.contains("audio"))
    }

    private let sample = WatchConfigurationSnapshot(
        servers: [
            WatchServerConfiguration(
                address: "voice.example.com:8443",
                displayName: "Avery",
                pinnedCertificate: String(repeating: "ab", count: 32),
                avatarHash: Data(repeating: 42, count: 32)
            ),
            WatchServerConfiguration(
                address: "other.example.com",
                displayName: "Avery 2",
                pinnedCertificate: nil,
                avatarHash: nil
            ),
        ],
        displayName: "Avery",
        defaultAddress: "voice.example.com:8443"
    )

    @Test func guestNameAvoidsTheConnectedPhone() {
        var server = sample.servers[0]
        #expect(server.suggestedGuestName == "Avery")
        server.channels = [WatchChannel(id: 0)]
        #expect(server.suggestedGuestName == "Avery-watch")
        server.displayName = String(repeating: "x", count: 64)
        #expect(server.suggestedGuestName.count == 64)
        #expect(server.suggestedGuestName.hasSuffix("-watch"))
    }

    @Test func phoneSharesTheOrderedRoomsForOneServer() throws {
        var snapshot = sample
        snapshot.servers[0].channels = WatchChannel.ordered([
            0: WatchChannel(id: 0, name: "Root"),
            1: WatchChannel(id: 1, name: "Studio", parent: 0),
            2: WatchChannel(id: 2, name: "Locked", parent: 1, canEnter: false),
        ])
        let bytes = try WatchConfigurationPayload.encode(snapshot)
        let received = try #require(WatchConfigurationPayload.decode(bytes))
        let rooms = try #require(received.servers[0].channels)
        #expect(rooms.map(\.name) == ["Root", "Studio", "Locked"])
        #expect(rooms.map(\.depth) == [0, 1, 2])
        #expect(rooms.last?.canEnter == false)
        #expect(received.servers[1].channels == nil)
    }

    @Test func sendsOnlyTheServerAuthority() {
        #expect(WatchServerConfiguration.endpoint("https://person:secret@example.org:8443/path?token=abc#fragment") == "https://example.org:8443")
        #expect(WatchServerConfiguration.endpoint("voice.example.org/") == "voice.example.org")
        #expect(WatchServerConfiguration.endpoint("voice.example.org/private") == nil)
        #expect(WatchServerConfiguration.endpoint("person:secret@example.org") == nil)
        #expect(WatchServerConfiguration.endpoint("2001:db8::1") == "[2001:db8::1]")
    }

    @Test func applicationContextCarriesTheServerConfiguration() throws {
        let payload = try WatchConfigurationPayload.encode(sample)
        let context = [WatchConfigurationPayload.contextKey: payload]
        let wire = try PropertyListSerialization.data(fromPropertyList: context, format: .binary, options: 0)
        let decodedContext = try #require(PropertyListSerialization.propertyList(from: wire, format: nil) as? [String: Data])
        #expect(WatchConfigurationPayload.decode(decodedContext[WatchConfigurationPayload.contextKey]) == sample)
    }

    @Test func aNewStoreStartsWithTheLastReceivedSnapshot() throws {
        let suite = "HandoffTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = WatchConfigurationStore(defaults: defaults)
        #expect(store.snapshot == nil)
        store.receive(try WatchConfigurationPayload.encode(sample))
        #expect(store.snapshot == sample)
        #expect(WatchConfigurationStore(defaults: defaults).snapshot == sample)
    }

    @Test func invalidPayloadsKeepTheCachedConfiguration() throws {
        let suite = "HandoffTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = WatchConfigurationStore(defaults: defaults)
        let payload = try WatchConfigurationPayload.encode(sample)
        store.receive(payload)
        store.receive(nil)
        store.receive(Data("malformed".utf8))
        var newer = try #require(PropertyListSerialization.propertyList(from: payload, format: nil) as? [String: Any])
        newer["version"] = 2
        store.receive(try PropertyListSerialization.data(fromPropertyList: newer, format: .binary, options: 0))
        #expect(store.snapshot == sample)
        #expect(WatchConfigurationStore(defaults: defaults).snapshot == sample)
    }

    @Test func anUpdateReplacesOldServersAndPins() throws {
        let suite = "HandoffTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = WatchConfigurationStore(defaults: defaults)
        store.receive(try WatchConfigurationPayload.encode(sample))
        var updated = sample
        updated.servers[0].pinnedCertificate = nil
        updated.servers.removeLast()
        store.receive(try WatchConfigurationPayload.encode(updated))
        #expect(store.snapshot == updated)
        #expect(WatchConfigurationStore(defaults: defaults).snapshot == updated)
    }
}
