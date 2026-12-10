// The few colours the product spends (design/design-system/DESIGN.md): green
// means speaking and appears only on the ring around an avatar; the accent
// marks "you" and the primary action; red is for your own silenced states
// and destructive actions; amber for connection quality. Everything else is
// the system's own colours, so light and dark mode follow macOS.

import NeoKit
import SwiftUI

public enum Neo {
    public static let speaking = Color(red: 0x3b / 255, green: 0xa5 / 255, blue: 0x5d / 255)
    public static let accent = Color(red: 0x58 / 255, green: 0x65 / 255, blue: 0xf2 / 255)
    public static let danger = Color(red: 0xed / 255, green: 0x42 / 255, blue: 0x45 / 255)
    public static let warn = Color(red: 0xfa / 255, green: 0xa6 / 255, blue: 0x1a / 255)

    /// The identicon palette: a user is always the same colour.
    static let palette: [UInt32] = [
        0x5865f2, 0x3ba55d, 0xfaa61a, 0xed4245, 0xeb459e, 0x9b59b6, 0x1abc9c, 0xe67e22, 0x3498db, 0xf1c40f, 0x16a085, 0xc0392b,
    ]

    /// The avatar colour for a user: from the fingerprint when known (stable
    /// across sessions), else the session id.
    public static func identicon(_ user: User) -> Color {
        var h: UInt32 = 0
        if let fp = user.fingerprint {
            for b in fp.utf8 { h = h &* 31 &+ UInt32(b) }
        } else {
            h = user.session
        }
        let v = palette[Int(h % UInt32(palette.count))]
        return Color(red: Double(v >> 16 & 0xff) / 255, green: Double(v >> 8 & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }

    /// One or two initials for an avatar.
    public static func initials(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "_" || $0 == "-" || $0 == "." }).prefix(2)
        let s = words.compactMap(\.first).map(String.init).joined()
        return s.isEmpty ? "?" : s.uppercased()
    }
}

/// A round avatar: the user's picture (fetched by hash through the
/// BlobStore), initials on their colour until it arrives or when there is
/// none, and the speaking ring when talking.
public struct Avatar: View {
    let user: User
    let talking: VoiceContext?
    var size: CGFloat = 22
    @Environment(BlobStore.self) private var blobs: BlobStore?

    public init(user: User, talking: VoiceContext?, size: CGFloat = 22) {
        self.user = user
        self.talking = talking
        self.size = size
    }

    public var body: some View {
        let hash = user.avatarHash.flatMap { $0.count == 32 ? $0 : nil }
        let picture = hash.flatMap { blobs?.image($0) }
        let loading = hash.map { blobs?.phase($0) == .loading } ?? false
        ZStack {
            Circle().fill(Neo.identicon(user).gradient)
            if let picture {
                Image(decorative: picture, scale: 1)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(Circle())
                    .transition(.opacity)
            } else {
                Text(Neo.initials(user.name))
                    .font(.system(size: size * 0.42, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .opacity(loading ? 0.55 : 1)
                if loading && size >= 32 {
                    ProgressView().controlSize(.small).tint(.white)
                }
            }
        }
        .frame(width: size, height: size)
        .animation(.easeOut(duration: 0.15), value: picture != nil)
        .task(id: hash) {
            if let hash { blobs?.request(hash) }
        }
        .padding(2.5)
        .overlay {
            Circle()
                .strokeBorder(ringColor, lineWidth: 2)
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

extension View {
    /// Liquid Glass on macOS 26 and iOS 26 (a material before it).
    @ViewBuilder
    public func neoGlass<S: Shape>(in shape: S) -> some View {
        if #available(macOS 26.0, iOS 26.0, *) {
            self.glassEffect(.regular, in: shape)
        } else {
            self.background(.regularMaterial, in: shape)
        }
    }

    /// The glass button style on macOS 26 and iOS 26, bordered before it.
    @ViewBuilder
    public func neoGlassButton() -> some View {
        if #available(macOS 26.0, iOS 26.0, *) {
            self.buttonStyle(.glass)
        } else {
            self.buttonStyle(.bordered)
        }
    }
}

/// A small status glyph after a name (muted, deafened, classic client, …).
public struct StateGlyph: View {
    let symbol: String
    let color: Color
    let help: String
    public init(symbol: String, color: Color, help: String) {
        self.symbol = symbol
        self.color = color
        self.help = help
    }

    public var body: some View {
        Image(systemName: symbol)
            #if os(iOS)
            // Beside a phone's body-size names, caption2 is too small to read.
            .font(.footnote)
            #else
            .font(.caption2)
            #endif
            .foregroundStyle(color)
            .help(help)
            .accessibilityLabel(help)
    }
}

/// The glyphs for a user's state, in a fixed order.
public struct UserGlyphs: View {
    let user: User
    public init(user: User) { self.user = user }

    public var body: some View {
        HStack(spacing: 3) {
            if user.bridged { StateGlyph(symbol: "lock.open.fill", color: Neo.warn, help: Classic.tooltip) }
            if user.prioritySpeaker { StateGlyph(symbol: "star.fill", color: .secondary, help: "Priority speaker") }
            if user.recording { StateGlyph(symbol: "record.circle", color: Neo.danger, help: "Recording") }
            if user.screenShare != nil { StateGlyph(symbol: "rectangle.on.rectangle", color: Neo.accent, help: "Sharing their screen") }
            if user.camera != nil { CameraBadgeView(user: user) }
            if user.mute || user.suppress { StateGlyph(symbol: "mic.slash.fill", color: Neo.danger, help: user.suppress ? "Suppressed" : "Muted by an admin") }
            if user.deaf { StateGlyph(symbol: "speaker.slash.fill", color: Neo.danger, help: "Deafened by an admin") }
            if user.selfDeaf {
                StateGlyph(symbol: "speaker.slash", color: .secondary, help: "Deafened")
            } else if user.selfMute {
                StateGlyph(symbol: "mic.slash", color: .secondary, help: "Muted")
            }
        }
    }
}
