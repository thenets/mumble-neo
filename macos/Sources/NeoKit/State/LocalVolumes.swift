// Where the local volume popover hangs from (web LocalVolumePopover.tsx is a
// flyout at the pointer; here it is a popover on the list row the context
// menu was opened on). The volumes themselves live in AppModel
// (localVolumes, by fingerprint, persisted; sessionVolumes for users
// without an identity).

import Foundation

public struct LocalVolumeAnchor: Equatable, Hashable, Sendable {
    /// The lists a user row can sit in.
    public enum Place: String, Equatable, Hashable, Sendable {
        case sidebar, inspector
    }
    public var session: SessionID
    public var place: Place
    public init(session: SessionID, place: Place) {
        self.session = session
        self.place = place
    }
}

extension AppModel {
    /// Whether this user is muted for you or turned down/up (a glyph in the lists).
    public func localAdjusted(_ session: SessionID) -> (muted: Bool, volume: Double)? {
        let l = localSettings(for: session)
        let v = l.volume ?? 1
        let muted = l.muted == true
        return muted || v != 1 ? (muted, v) : nil
    }
}
