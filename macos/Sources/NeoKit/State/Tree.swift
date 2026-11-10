// The channel tree index. A port of web/src/state/tree.ts. Every walk is
// guarded against cycles and dangling parents: the server never sends a cycle
// on purpose, but a reordered delta or a bug must degrade the sidebar, not
// hang the app.

import Foundation

public struct TreeNode: Equatable, Sendable, Identifiable {
    public var channel: Channel
    public var children: [TreeNode]
    /// Users in this channel, sorted by name.
    public var users: [User]
    /// Users listening to this channel (not in it).
    public var listeners: [User]
    public var depth: Int
    public var id: ChannelID { channel.id }
}

public struct Tree: Equatable, Sendable {
    /// The root channel, or nil before sync.
    public var root: TreeNode?
    /// Channels whose parent is missing or that sit in a cycle, each with its subtree.
    public var orphans: [TreeNode]

    public static let empty = Tree(root: nil, orphans: [])

    /// Every node, depth first (root, then orphans): what the sidebar lists.
    public var flattened: [TreeNode] {
        var out: [TreeNode] = []
        func walk(_ n: TreeNode) {
            out.append(n)
            n.children.forEach(walk)
        }
        if let root { walk(root) }
        orphans.forEach(walk)
        return out
    }

    // MARK: - ordering

    /// Locale-aware, case-insensitive name order (JS localeCompare with sensitivity 'base').
    static func compareNames(_ a: String, _ b: String) -> ComparisonResult {
        a.compare(b, options: [.caseInsensitive, .diacriticInsensitive], range: nil, locale: Locale(identifier: "en"))
    }

    public static func channelOrder(_ a: Channel, _ b: Channel) -> Bool {
        if a.position != b.position { return a.position < b.position }
        let n = a.name.compare(b.name, locale: Locale(identifier: "en"))
        if n != .orderedSame { return n == .orderedAscending }
        return a.id < b.id
    }

    public static func userOrder(_ a: User, _ b: User) -> Bool {
        let n = compareNames(a.name, b.name)
        if n != .orderedSame { return n == .orderedAscending }
        return a.session < b.session
    }

    /// The member list's order: everyone by name, then yourself last.
    public static func memberOrder(selfSession: SessionID?) -> (User, User) -> Bool {
        { a, b in
            let sa = a.session == selfSession
            let sb = b.session == selfSession
            if sa != sb { return !sa }
            return userOrder(a, b)
        }
    }

    // MARK: - indexes

    /// Children of every channel, sorted for display.
    public static func childIndex(_ channels: [ChannelID: Channel]) -> [ChannelID: [Channel]] {
        var byParent: [ChannelID: [Channel]] = [:]
        for ch in channels.values {
            guard let p = ch.parent, p != ch.id else { continue }
            byParent[p, default: []].append(ch)
        }
        for k in byParent.keys { byParent[k]!.sort(by: channelOrder) }
        return byParent
    }

    /// Users grouped by channel, each list sorted by name. Users in unknown channels go to the root.
    public static func usersByChannel(_ users: [SessionID: User], _ channels: [ChannelID: Channel]) -> [ChannelID: [User]] {
        var out: [ChannelID: [User]] = [:]
        for u in users.values {
            out[channels[u.channel] != nil ? u.channel : rootChannel, default: []].append(u)
        }
        for k in out.keys { out[k]!.sort(by: userOrder) }
        return out
    }

    static func listenersByChannel(_ users: [SessionID: User]) -> [ChannelID: [User]] {
        var out: [ChannelID: [User]] = [:]
        for u in users.values {
            for ch in u.listening where ch != u.channel { out[ch, default: []].append(u) }
        }
        for k in out.keys { out[k]!.sort(by: userOrder) }
        return out
    }

    public static func build(_ channels: [ChannelID: Channel], _ users: [SessionID: User]) -> Tree {
        let kids = childIndex(channels)
        let members = usersByChannel(users, channels)
        let listening = listenersByChannel(users)
        var seen = Set<ChannelID>()

        func node(_ ch: Channel, _ depth: Int) -> TreeNode {
            seen.insert(ch.id)
            var children: [TreeNode] = []
            for child in kids[ch.id] ?? [] where !seen.contains(child.id) {
                children.append(node(child, depth + 1))
            }
            return TreeNode(channel: ch, children: children, users: members[ch.id] ?? [], listeners: listening[ch.id] ?? [], depth: depth)
        }

        let rootCh = channels[rootChannel] ?? channels.values.sorted(by: channelOrder).first { $0.parent == nil }
        let root = rootCh.map { node($0, 0) }

        // Anything not reached from the root: a missing parent, or a cycle.
        // Start each orphan subtree at a channel whose parent is absent when
        // there is one, otherwise anywhere in the cycle.
        var orphans: [TreeNode] = []
        let rest = channels.values.filter { !seen.contains($0.id) }.sorted(by: channelOrder)
        for ch in rest where !seen.contains(ch.id) && (ch.parent == nil || channels[ch.parent!] == nil) {
            orphans.append(node(ch, 0))
        }
        for ch in rest where !seen.contains(ch.id) { orphans.append(node(ch, 0)) }
        return Tree(root: root, orphans: orphans)
    }

    // MARK: - walks

    /// Ancestors of a channel, nearest first (the channel itself excluded).
    public static func ancestors(_ channels: [ChannelID: Channel], _ id: ChannelID) -> [ChannelID] {
        var out: [ChannelID] = []
        var seen: Set<ChannelID> = [id]
        var c = channels[id]
        while let ch = c, let p = ch.parent {
            if seen.contains(p) { break }
            seen.insert(p)
            out.append(p)
            c = channels[p]
        }
        return out
    }

    /// Whether `id` is `ancestor` or below it.
    public static func isWithin(_ channels: [ChannelID: Channel], _ id: ChannelID, _ ancestor: ChannelID) -> Bool {
        id == ancestor || ancestors(channels, id).contains(ancestor)
    }

    /// The channel and everything below it.
    public static func subtree(_ channels: [ChannelID: Channel], _ id: ChannelID) -> [ChannelID] {
        let kids = childIndex(channels)
        var out: [ChannelID] = []
        var seen = Set<ChannelID>()
        var stack = [id]
        while let c = stack.popLast() {
            if seen.contains(c) || channels[c] == nil { continue }
            seen.insert(c)
            out.append(c)
            for k in kids[c] ?? [] { stack.append(k.id) }
        }
        return out
    }

    /// "Root / Gaming / AFK".
    public static func channelPath(_ channels: [ChannelID: Channel], _ id: ChannelID) -> String {
        ([id] + ancestors(channels, id)).reversed().map { channels[$0]?.name ?? "#\($0)" }.joined(separator: " / ")
    }

    /// Whether moving `channel` under `parent` is structurally possible.
    public static func canReparent(_ channels: [ChannelID: Channel], _ channel: ChannelID, _ parent: ChannelID) -> Bool {
        guard let ch = channels[channel], ch.parent != nil, channels[parent] != nil else { return false }
        if ch.parent == parent { return false }
        return !isWithin(channels, parent, channel)
    }
}
