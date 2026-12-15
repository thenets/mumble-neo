import CryptoKit
import NeoProto
import Testing
@testable import MumbleNeoWatch

@Suite struct WatchRosterTests {
    @Test func treeOrdersSiblingsAndIgnoresDisconnectedCycles() {
        var roster = WatchRoster()
        for (id, parent) in [(0, 0), (2, 0), (1, 0), (3, 1), (4, 5), (5, 4)] {
            var message = Neo_V1_ServerMessage()
            message.channelState.channelID = UInt32(id)
            message.channelState.parent = UInt32(parent)
            message.channelState.name = "Room \(id)"
            roster.apply(message)
        }
        #expect(roster.tree.map(\.id) == [0, 1, 3, 2])
        #expect(roster.tree.map(\.depth) == [0, 1, 2, 1])
    }

    @Test func userDeltasPreserveUnchangedFields() {
        var roster = WatchRoster()
        var message = Neo_V1_ServerMessage()
        message.userState.session = 8
        message.userState.name = "Robin"
        message.userState.channelID = 4
        roster.apply(message)
        var mute = Neo_V1_ServerMessage()
        mute.userState.session = 8
        mute.userState.selfMute = true
        roster.apply(mute)
        #expect(roster.users[8]?.name == "Robin")
        #expect(roster.users[8]?.channel == 4)
        #expect(roster.users[8]?.muted == true)
        var leave = Neo_V1_ServerMessage()
        leave.userRemoved.session = 8
        roster.apply(leave)
        #expect(roster.users.isEmpty)
    }

    @Test func watchReusesItsKeychainIdentity() throws {
        let first = try WatchIdentity.load()
        let second = try WatchIdentity.load()
        #expect(first.publicKey.derRepresentation == second.publicKey.derRepresentation)
    }
}
