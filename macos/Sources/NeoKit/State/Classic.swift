// Classic Mumble clients (User.bridged) connect through a bridge in the
// server, which does end-to-end encryption on their behalf, so the server can
// hear every stream whose audience contains one (docs/e2ee.md section 1). A
// port of web/src/state/classic.ts: the badge text, the channel warning and
// who in your audience uses a classic client.

import Foundation

public enum Classic {
    /// Tooltip on the Classic badge.
    public static let tooltip = "Uses a classic Mumble client. The server can hear what this person says and hears."

    /// The channel warning while a classic user is in your audience.
    public static let warning =
        "Not end-to-end encrypted: someone here uses a classic Mumble client, so the server can hear this channel."

    /// How a classic user reaches your channel's audience.
    public enum Via: String, Equatable, Sendable { case here, linked, listening }

    /// The transitive link closure of a channel, itself included (links are undirected).
    public static func linkClosure(_ channels: [ChannelID: Channel], _ start: ChannelID) -> Set<ChannelID> {
        var out: Set<ChannelID> = [start]
        var queue = [start]
        while !queue.isEmpty {
            let c = queue.removeFirst()
            var next = Set(channels[c]?.links ?? [])
            // A link listed only on the other end counts too.
            for ch in channels.values where ch.links.contains(c) { next.insert(ch.id) }
            for l in next where !out.contains(l) && channels[l] != nil {
                out.insert(l)
                queue.append(l)
            }
        }
        return out
    }

    /// Why u is in the audience of a channel whose link closure is `closure`, or nil.
    public static func via(_ u: User, here: ChannelID, closure: Set<ChannelID>) -> Via? {
        if u.channel == here { return .here }
        if closure.contains(u.channel) { return .linked }
        if u.listening.contains(where: closure.contains) { return .listening }
        return nil
    }

    /// The classic users in your channel's audience, sorted by name; [] before sync.
    public static func audience(_ s: AppState) -> [User] {
        guard let me = s.selfUser else { return [] }
        guard s.users.values.contains(where: { $0.bridged && $0.session != me.session }) else { return [] }
        let closure = linkClosure(s.channels, me.channel)
        return s.users.values
            .filter { $0.session != me.session && $0.bridged && via($0, here: me.channel, closure: closure) != nil }
            .sorted(by: Tree.userOrder)
    }

    /// Every classic user on the server, sorted by name.
    public static func users(_ s: AppState) -> [User] {
        s.users.values.filter(\.bridged).sorted(by: Tree.userOrder)
    }
}
