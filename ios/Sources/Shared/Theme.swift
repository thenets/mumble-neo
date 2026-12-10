// The few colours the product spends, copied from macos/Sources/NeoUI/Theme.swift
// (design/design-system/DESIGN.md): green means speaking and appears only
// on the ring around an avatar; the accent marks "you" and the primary
// action; red is for your own silenced states and destructive actions;
// amber for connection quality. Everything else is the system's own
// colours, so light and dark mode follow iOS.
//
// SHARED: NeoUI's `Neo` (Theme.swift) replaces this file once NeoUI builds
// for iOS; the names and values here are the same on purpose, so deleting
// it and importing NeoUI is the whole change.

import NeoKit
import SwiftUI

enum Neo {
    static let speaking = Color(red: 0x3b / 255, green: 0xa5 / 255, blue: 0x5d / 255)
    static let accent = Color(red: 0x58 / 255, green: 0x65 / 255, blue: 0xf2 / 255)
    static let danger = Color(red: 0xed / 255, green: 0x42 / 255, blue: 0x45 / 255)
    static let warn = Color(red: 0xfa / 255, green: 0xa6 / 255, blue: 0x1a / 255)

    /// The identicon palette: a user is always the same colour.
    static let palette: [UInt32] = [
        0x5865f2, 0x3ba55d, 0xfaa61a, 0xed4245, 0xeb459e, 0x9b59b6, 0x1abc9c, 0xe67e22, 0x3498db, 0xf1c40f, 0x16a085, 0xc0392b,
    ]

    /// The avatar colour for a user: from the fingerprint when known (stable
    /// across sessions), else the session id.
    static func identicon(_ user: User) -> Color {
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
    static func initials(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "_" || $0 == "-" || $0 == "." }).prefix(2)
        let s = words.compactMap(\.first).map(String.init).joined()
        return s.isEmpty ? "?" : s.uppercased()
    }
}

extension View {
    /// Liquid Glass on iOS 26 (a material before it), as NeoUI's neoGlass on macOS.
    @ViewBuilder
    func neoGlass<S: Shape>(in shape: S) -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular, in: shape)
        } else {
            self.background(.regularMaterial, in: shape)
        }
    }

    /// Tinted Liquid Glass for a latched control (a material tint before iOS 26).
    @ViewBuilder
    func neoGlass<S: Shape>(tint: Color?, in shape: S) -> some View {
        if #available(iOS 26.0, *) {
            self.glassEffect(.regular.tint(tint).interactive(), in: shape)
        } else {
            self.background(tint.map { AnyShapeStyle($0) } ?? AnyShapeStyle(.thinMaterial), in: shape)
        }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
