// Voice-target bindings -> VoiceTargetSet, as web/src/state/bind.ts does
// it: the stored bindings name users by fingerprint (sessions change on
// every reconnect) and channels by id or "the one you are in", so they are
// resolved against the roster and re-sent whenever the result changes and
// after every sync (the server forgets targets with the session). This is
// the only code that sends VoiceTargetSet; the editor just writes settings.

import Foundation

public enum VoiceTargets {
    /// The VoiceTarget commands for the stored bindings, now.
    public static func resolve(_ bindings: [VoiceTargetBinding], _ s: AppState) -> [(id: UInt32, targets: [VoiceTargetEntry])] {
        var byFingerprint: [String: SessionID] = [:]
        for u in s.users.values where u.session != s.session {
            if let fp = u.fingerprint { byFingerprint[fp] = u.session }
        }
        let me = s.selfUser
        return bindings.compactMap { b in
            guard b.id >= 1 && b.id <= 30 else { return nil }
            var targets: [VoiceTargetEntry] = []
            for t in b.targets {
                if let fps = t.fingerprints {
                    let sessions = fps.compactMap { byFingerprint[$0] }
                    if !sessions.isEmpty { targets.append(VoiceTargetEntry(sessions: sessions)) }
                }
                let channel = t.currentChannel ? me?.channel : t.channel
                if let channel, s.channels[channel] != nil {
                    targets.append(VoiceTargetEntry(channel: channel, group: t.group ?? "", links: t.links, children: t.children))
                }
            }
            return (UInt32(b.id), targets)
        }
    }
}

/// What has been sent, so only changes go out (bind.ts syncTargets).
@MainActor
public final class VoiceTargetSync {
    private var sent: [UInt32: [VoiceTargetEntry]] = [:]

    public init() {}

    /// The session ended or a new one synced: the server holds nothing.
    public func reset() { sent = [:] }

    /// The commands to send now (clears for bindings that went away, then
    /// every target whose resolution changed).
    public func changes(_ bindings: [VoiceTargetBinding], _ s: AppState) -> [ClientCommand] {
        guard case .connected = s.status, s.session != nil else { return [] }
        let now = VoiceTargets.resolve(bindings, s)
        let ids = Set(now.map(\.id))
        var out: [ClientCommand] = []
        for id in sent.keys.sorted() where !ids.contains(id) {
            sent[id] = nil
            out.append(.voiceTarget(id: id, targets: []))
        }
        for (id, targets) in now where sent[id] != targets {
            sent[id] = targets
            out.append(.voiceTarget(id: id, targets: targets))
        }
        return out
    }

    /// A send was refused: try again on the next change.
    public func failed(_ id: UInt32) { sent[id] = nil }
}
