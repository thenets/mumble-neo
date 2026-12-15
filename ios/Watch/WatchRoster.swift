import Foundation
import NeoProto

struct WatchRoster {
    struct Member: Identifiable {
        let id: UInt32
        var name = ""
        var channel: UInt32 = 0
        var muted = false
        var deaf = false
    }
    typealias Channel = WatchChannel
    var users: [UInt32: Member] = [:]
    var channels: [UInt32: Channel] = [:]

    mutating func apply(_ message: Neo_V1_ServerMessage) {
        switch message.msg {
        case .userState(let change):
            var user = users[change.session] ?? Member(id: change.session)
            if change.hasName { user.name = change.name }
            if change.hasChannelID { user.channel = change.channelID }
            if change.hasSelfMute { user.muted = change.selfMute }
            if change.hasSelfDeaf { user.deaf = change.selfDeaf }
            users[change.session] = user
        case .userRemoved(let removal): users[removal.session] = nil
        case .channelState(let change):
            var channel = channels[change.channelID] ?? Channel(id: change.channelID)
            if change.hasName { channel.name = change.name }
            if change.hasParent { channel.parent = change.parent }
            if change.hasCanEnter { channel.canEnter = change.canEnter }
            if change.hasPosition { channel.position = change.position }
            channels[change.channelID] = channel
        case .channelRemoved(let removal): channels[removal.channelID] = nil
        default: break
        }
    }

    var tree: [Channel] { WatchChannel.ordered(channels) }
}
