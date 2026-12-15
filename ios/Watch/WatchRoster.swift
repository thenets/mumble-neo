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
    struct Channel: Identifiable {
        let id: UInt32
        var name = ""
        var parent: UInt32?
        var position: Int32 = 0
        var depth = 0
    }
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
            if change.hasPosition { channel.position = change.position }
            channels[change.channelID] = channel
        case .channelRemoved(let removal): channels[removal.channelID] = nil
        default: break
        }
    }

    var tree: [Channel] {
        let children = Dictionary(grouping: channels.values, by: { $0.parent ?? 0 })
        var seen: Set<UInt32> = []
        var result: [Channel] = []
        var stack: [(UInt32, Int)] = [(0, 0)]
        while let (id, depth) = stack.popLast() {
            guard seen.insert(id).inserted else { continue }
            if var channel = channels[id] {
                channel.depth = depth
                result.append(channel)
            }
            let next = (children[id] ?? []).sorted { ($0.position, $0.name, $0.id) > ($1.position, $1.name, $1.id) }
            stack.append(contentsOf: next.map { ($0.id, depth + 1) })
        }
        return result
    }
}
