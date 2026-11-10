// Who is talking right now, kept apart from the app state (a port of
// web/src/state/talking.ts). Talking flips many times a second across a busy
// channel; AppModel keeps it in its own observable property so an edge
// re-renders the rows that read it, not the whole roster.

import Foundation

public struct TalkingState: Equatable, Sendable {
    public private(set) var on: [SessionID: VoiceContext] = [:]

    public init() {}

    /// Returns whether anything changed (a repeated edge is not a change).
    @discardableResult
    public mutating func set(_ session: SessionID, talking: Bool, context: VoiceContext = .normal) -> Bool {
        let prev = on[session]
        if talking ? prev == context : prev == nil { return false }
        on[session] = talking ? context : nil
        return true
    }

    public mutating func clear() { on.removeAll() }

    /// The voice context a session is heard in, or nil when silent.
    public func context(_ session: SessionID) -> VoiceContext? { on[session] }
}
