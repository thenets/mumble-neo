// Small views the shared NeoUI components replace once NeoUI builds for
// iOS. Each is a trimmed copy of its macOS original (same look, same
// rules), kept here only so the phone shell runs on NeoKit alone.

import NeoKit
import SwiftUI

/// A round avatar: the user's picture (by hash, through the BlobStore),
/// initials on their colour until it arrives, the speaking ring when talking.
// SHARED: NeoUI.Avatar (Theme.swift) replaces PlaceholderAvatar.
struct PlaceholderAvatar: View {
    let user: User
    let talking: VoiceContext?
    var size: CGFloat = 32
    @Environment(BlobStore.self) private var blobs: BlobStore?

    var body: some View {
        let hash = user.avatarHash.flatMap { $0.count == 32 ? $0 : nil }
        let picture = hash.flatMap { blobs?.image($0) }
        ZStack {
            Circle().fill(Neo.identicon(user).gradient)
            if let picture {
                Image(decorative: picture, scale: 1)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else {
                Text(Neo.initials(user.name))
                    .font(.system(size: size * 0.42, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
            }
        }
        .frame(width: size, height: size)
        .task(id: hash) {
            if let hash { blobs?.request(hash) }
        }
        .padding(3)
        .overlay {
            Circle()
                .strokeBorder(ringColor, lineWidth: 2.5)
                .opacity(talking == nil ? 0 : 1)
        }
        .animation(.easeOut(duration: 0.12), value: talking)
        .accessibilityLabel(talking == nil ? user.name : "\(user.name), talking")
    }

    var ringColor: Color {
        switch talking {
        case .whisper: Neo.accent
        case .shout: Neo.warn
        default: Neo.speaking
        }
    }
}

/// The glyphs for a user's state, in a fixed order.
// SHARED: NeoUI.UserGlyphs (Theme.swift) replaces PlaceholderUserGlyphs.
struct PlaceholderUserGlyphs: View {
    let user: User

    var body: some View {
        HStack(spacing: 4) {
            if user.bridged { glyph("lock.open.fill", Neo.warn, Classic.tooltip) }
            if user.prioritySpeaker { glyph("star.fill", .secondary, "Priority speaker") }
            if user.recording { glyph("record.circle", Neo.danger, "Recording") }
            if user.screenShare != nil { glyph("rectangle.on.rectangle", Neo.accent, "Sharing their screen") }
            if user.camera != nil { glyph("video.fill", Neo.accent, "Camera on") }
            if user.mute || user.suppress { glyph("mic.slash.fill", Neo.danger, user.suppress ? "Suppressed" : "Muted by an admin") }
            if user.deaf { glyph("speaker.slash.fill", Neo.danger, "Deafened by an admin") }
            if user.selfDeaf {
                glyph("speaker.slash", .secondary, "Deafened")
            } else if user.selfMute {
                glyph("mic.slash", .secondary, "Muted")
            }
        }
    }

    func glyph(_ symbol: String, _ color: Color, _ label: String) -> some View {
        Image(systemName: symbol)
            .font(.footnote)
            .foregroundStyle(color)
            .accessibilityLabel(label)
    }
}

/// An unread count: a pill, amber when a line mentions you.
// SHARED: NeoUI.UnreadBadge (ChatHeader.swift) replaces PlaceholderUnreadBadge.
struct PlaceholderUnreadBadge: View {
    let count: Int
    var mentioned = false

    var body: some View {
        if let text = BadgeText.of(count) {
            Text(text)
                .font(.caption2.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(.white)
                .padding(.horizontal, 6)
                .frame(minWidth: 20, minHeight: 20)
                .background(mentioned ? Neo.warn : Neo.accent, in: Capsule())
                .accessibilityLabel("\(count) unread")
        }
    }
}

/// The transmit modes' names and hints (NeoUI's MicModes, VoiceSettings.swift),
/// worded for a talk button instead of a key.
// SHARED: NeoUI.MicModes replaces PhoneMicModes for the labels; the phone
// hints stay (there is no key to name).
enum PhoneMicModes {
    static func label(_ m: MicMode) -> String {
        switch m {
        case .vad: "Voice activity"
        case .ptt: "Push to talk"
        case .pttMute: "Push to talk and mute"
        }
    }

    static func hint(_ m: MicMode) -> String {
        switch m {
        case .vad: "Sends when your voice crosses the open threshold."
        case .ptt: "Sends only while you hold the talk button."
        case .pttMute: "Like push to talk, and mutes you whenever the talk button is up."
        }
    }
}
