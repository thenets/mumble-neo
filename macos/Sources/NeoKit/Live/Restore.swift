// Re-applying your own state after a sync, as the web client's engine does
// (web/src/engine/core.ts reapply and restoreListens). Session ids change on
// a reconnect and the server forgets self mute and deafen, listening
// channels, voice targets and (for unregistered users) the comment, so after
// every sync the engine compares what you want with what the snapshot says
// and sends what differs. Each part is its own request: the server refuses
// a UserStateChange as a whole, so one denied listen must not also drop the
// self-mute.
//
// Voice targets are not here: AppModel's VoiceTargetSync resolves the
// stored bindings against the new roster and re-sends them after every sync
// (web/src/state/bind.ts syncTargets).

import Foundation

/// What you asked for, kept across reconnects by LiveEngine.
public struct RestoreWants: Equatable, Sendable {
    public var selfMute = false
    public var selfDeaf = false
    /// Listening channels, each with the name and parent it had, so a
    /// channel id that now names another channel is not re-joined.
    public var listening: [ChannelID: ChannelKey] = [:]
    /// The channel you were last in (or the join's lastChannel).
    public var lastChannel: ChannelID?
    /// A comment you set this session (nil: never set here).
    public var comment: String?

    public init() {}
}

/// A channel's identity across a reconnect: ids are stable on one server,
/// but a restarted server may reuse an id for another channel.
public struct ChannelKey: Equatable, Hashable, Sendable {
    public var name: String
    public var parent: ChannelID?
    public init(name: String, parent: ChannelID?) {
        self.name = name
        self.parent = parent
    }
    public init(_ c: Channel) { self.init(name: c.name, parent: c.parent) }
}

public struct RestoreStep: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case selfState, listening, channel, comment }
    public var kind: Kind
    /// For the "<what> failed" toast.
    public var what: String
    public var command: ClientCommand
}

public enum Restore {
    /// The listening channels still worth asking for: the same id with the
    /// same name and parent in the new snapshot.
    public static func surviving(_ listening: [ChannelID: ChannelKey], in snap: SyncSnapshot) -> [ChannelID: ChannelKey] {
        var byId: [ChannelID: Channel] = [:]
        for c in snap.channels { byId[c.id] = c }
        return listening.filter { id, key in byId[id].map(ChannelKey.init) == key }
    }

    /// The requests that bring the server in line with `wants`.
    public static func plan(_ wants: RestoreWants, snapshot snap: SyncSnapshot) -> [RestoreStep] {
        guard let me = snap.users.first(where: { $0.session == snap.session }) else { return [] }
        var steps: [RestoreStep] = []
        if me.selfMute != wants.selfMute || me.selfDeaf != wants.selfDeaf {
            steps.append(RestoreStep(
                kind: .selfState, what: "Restoring your mute/deafen state",
                command: .userState(UserStateChange(selfMute: wants.selfMute, selfDeaf: wants.selfDeaf))))
        }
        let add = surviving(wants.listening, in: snap).keys.filter { !me.listening.contains($0) }.sorted()
        if !add.isEmpty {
            steps.append(RestoreStep(kind: .listening, what: "Listening to channels again", command: .userState(UserStateChange(listeningAdd: add))))
        }
        if let comment = wants.comment, (me.comment ?? "") != comment, me.commentHash == nil || comment.isEmpty {
            steps.append(RestoreStep(kind: .comment, what: "Restoring your comment", command: .userState(UserStateChange(comment: comment))))
        }
        if let last = wants.lastChannel, last != me.channel, snap.channels.contains(where: { $0.id == last }) {
            steps.append(RestoreStep(kind: .channel, what: "Rejoining your last channel", command: .userState(UserStateChange(channel: last))))
        }
        return steps
    }
}
