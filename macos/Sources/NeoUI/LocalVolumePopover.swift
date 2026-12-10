// Local volume and local mute for one user, as a popover on their row
// (web LocalVolumePopover.tsx). Local means local: it changes only what you
// hear, and is remembered by the user's identity fingerprint. The user
// context menu's "Local volume…" opens it on the row the menu came from;
// the rows say which list they are in through the localVolumeAnchor
// environment value. Without one (a menu elsewhere) it is the sheet.

import NeoKit
import SwiftUI

extension EnvironmentValues {
    /// The list a user row sits in: where "Local volume…" anchors its popover.
    @Entry public var localVolumeAnchor: LocalVolumeAnchor.Place?
}

extension View {
    /// The local volume popover for `session`, hanging from this row.
    func localVolumePopover(session: SessionID, place: LocalVolumeAnchor.Place, model: AppModel) -> some View {
        popover(
            isPresented: Binding(
                get: { model.localVolumePopover == LocalVolumeAnchor(session: session, place: place) },
                set: { if !$0, model.localVolumePopover?.session == session { model.localVolumePopover = nil } }),
            arrowEdge: .trailing
        ) {
            LocalVolumeControls(session: session, compact: true)
                .environment(model)
                #if os(iOS)
                // A small popover on the iPhone too, not a full-screen sheet.
                .presentationCompactAdaptation(.popover)
                #endif
        }
    }
}

/// The slider, mute and reset: in the popover and in the sheet.
public struct LocalVolumeControls: View {
    let session: SessionID
    var compact = false
    @Environment(AppModel.self) private var model

    public init(session: SessionID, compact: Bool = false) {
        self.session = session
        self.compact = compact
    }

    public var body: some View {
        let u = model.state.users[session]
        let local = model.localSettings(for: session)
        let pct = Int(((local.volume ?? 1) * 100).rounded())
        VStack(alignment: .leading, spacing: 10) {
            if compact {
                HStack(spacing: 4) {
                    Text(u?.name ?? "Local volume").font(.headline)
                    Text("· only for you").font(.caption).foregroundStyle(.secondary)
                }
            }
            HStack {
                Image(systemName: local.muted == true ? "speaker.slash.fill" : "speaker.fill").foregroundStyle(.secondary)
                Slider(
                    value: Binding(get: { local.volume ?? 1 }, set: { model.setLocal(session, volume: ($0 * 20).rounded() / 20) }),
                    in: 0...2
                ) { Text("Local volume") }
                .labelsHidden()
                .accessibilityLabel("Local volume for \(u?.name ?? "this user")")
                .accessibilityValue("\(pct)%")
                Image(systemName: "speaker.wave.3.fill").foregroundStyle(.secondary)
                Text("\(pct)%").monospacedDigit()
                    #if os(iOS)
                    // The phone's body text is larger: room for "200%" on one line.
                    .frame(minWidth: 52, alignment: .trailing)
                    .fixedSize()
                    #else
                    .frame(width: 44, alignment: .trailing)
                    #endif
            }
            HStack {
                Toggle("Mute for me", isOn: Binding(get: { local.muted == true }, set: { model.setLocal(session, muted: $0) }))
                Spacer()
                Button("Reset") { model.setLocal(session, volume: 1, muted: false) }
                    .disabled((local.volume ?? 1) == 1 && local.muted != true)
                    #if os(iOS)
                    // In a list row: only the button reacts, not the whole row.
                    .buttonStyle(.borderless)
                    #endif
            }
        }
        .padding(compact ? 14 : 0)
        .frame(width: compact ? 280 : nil)
    }
}

/// After a name: you muted them, or turned them up or down, here.
public struct LocalVolumeGlyph: View {
    let session: SessionID
    @Environment(AppModel.self) private var model

    public init(session: SessionID) { self.session = session }

    public var body: some View {
        if session != model.state.session, let a = model.localAdjusted(session) {
            if a.muted {
                StateGlyph(symbol: "speaker.slash.circle", color: .secondary, help: "Muted for you")
            } else {
                StateGlyph(
                    symbol: a.volume < 1 ? "speaker.wave.1" : "speaker.wave.3", color: .secondary,
                    help: "Local volume \(Int((a.volume * 100).rounded()))%")
            }
        }
    }
}
