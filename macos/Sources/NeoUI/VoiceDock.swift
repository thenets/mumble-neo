// The voice dock along the bottom of the window: mute and deafen as split
// buttons (the arrow opens the device menu, and the mute one the mic mode),
// the push-to-talk badge, auto-enhance, the level meter, the transport and
// round trip, and disconnect.

import NeoKit
import SwiftUI

/// An audio device as the device menus list it.
public struct AudioDevice: Identifiable, Hashable, Sendable {
    /// The settings' device id ("" = the system default).
    public var id: String
    public var name: String
    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// Where the device menus get their lists. Phase 2 supplies the real one
/// (Core Audio, through NeoAudio); until then a fixed list.
@MainActor
public protocol AudioDeviceProviding: AnyObject {
    var inputs: [AudioDevice] { get }
    var outputs: [AudioDevice] { get }
}

@MainActor
@Observable
public final class StaticAudioDevices: AudioDeviceProviding {
    public var inputs: [AudioDevice]
    public var outputs: [AudioDevice]
    public init(
        inputs: [AudioDevice] = [AudioDevice(id: "builtin-mic", name: "MacBook Pro Microphone"), AudioDevice(id: "usb-mic", name: "USB Microphone")],
        outputs: [AudioDevice] = [AudioDevice(id: "builtin-out", name: "MacBook Pro Speakers"), AudioDevice(id: "headphones", name: "Headphones")]
    ) {
        self.inputs = inputs
        self.outputs = outputs
    }
}

public struct VoiceDock: View {
    @Environment(AppModel.self) private var model
    @Environment(TransmitKeys.self) private var keys: TransmitKeys?
    let devices: AudioDeviceProviding

    public init(devices: AudioDeviceProviding) { self.devices = devices }

    public var body: some View {
        let me = model.selfUser
        let muted = me?.selfMute == true
        let deaf = me?.selfDeaf == true
        HStack(spacing: 10) {
            Menu {
                deviceMenu(title: "Microphone", list: devices.inputs, selected: model.settings.settings.inputDeviceId) { id in
                    model.settings.settings.inputDeviceId = id
                    model.applyAudioSettings()
                }
                micModeMenu
            } label: {
                Label(muted ? "Unmute" : "Mute", systemImage: muted ? "mic.slash.fill" : "mic.fill")
            } primaryAction: {
                model.toggleSelfMute()
            }
            .menuStyle(.button)
            .tint(muted ? Neo.danger : nil)
            .fixedSize()
            .help(muted ? "Unmute (M)" : "Mute (M)")

            Menu {
                deviceMenu(title: "Output", list: devices.outputs, selected: model.settings.settings.outputDeviceId) { id in
                    model.settings.settings.outputDeviceId = id
                    model.applyAudioSettings()
                }
            } label: {
                Label(deaf ? "Undeafen" : "Deafen", systemImage: deaf ? "speaker.slash.fill" : "headphones")
            } primaryAction: {
                model.toggleSelfDeaf()
            }
            .menuStyle(.button)
            .tint(deaf ? Neo.danger : nil)
            .fixedSize()
            .help(deaf ? "Undeafen (D)" : "Deafen (D)")

            CameraButton()

            pttBadge

            Toggle(isOn: Binding(
                get: { model.settings.settings.audioAuto },
                set: {
                    model.settings.settings.audioAuto = $0
                    model.applyAudioSettings()
                })
            ) {
                Label("Auto-enhance", systemImage: "wand.and.stars")
            }
            .toggleStyle(.button)
            .help("Auto-enhance input: gain and noise handled for you")

            // The meter and the transport give way first, so the dock never
            // makes the chat column wider than its slot (the camera button
            // took the room the meter had at the default window size).
            LevelMeter(level: model.level, muted: muted || deaf, mic: model.mic)
                .frame(minWidth: 36, maxWidth: 180)
                .layoutPriority(-1)

            Spacer(minLength: 4)

            ViewThatFits(in: .horizontal) {
                TransportBadge(stats: model.stats, status: model.state.status)
                TransportBadge(stats: model.stats, status: model.state.status, compact: true)
            }

            Button(role: .destructive) {
                model.disconnect()
            } label: {
                Label("Disconnect", systemImage: "phone.down.fill")
            }
            .help("Disconnect from \(model.address)")
        }
        .labelStyle(.iconOnly)
        .controlSize(.large)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .neoGlass(in: Capsule())
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
    }

    /// The Mute caret's "Voice activation" group (web VoiceBar).
    @ViewBuilder
    var micModeMenu: some View {
        let st = model.settings.settings
        Section("Voice activation") {
            ForEach(MicMode.allCases, id: \.self) { m in
                Toggle(isOn: Binding(get: { st.micMode == m }, set: { _ in
                    model.settings.update { $0.micMode = m }
                    model.applyAudioSettings()
                })) {
                    Text(MicModes.label(m))
                    Text(MicModes.shortHint(m, pttKey: st.pttKey, globalKey: st.globalPttKey))
                }
            }
        }
    }

    /// While a push-to-talk mode is on: its name and key, lit while held.
    @ViewBuilder
    var pttBadge: some View {
        let st = model.settings.settings
        if st.micMode != .vad {
            let down = keys?.pttDown == true
            HStack(spacing: 4) {
                Image(systemName: down ? "mic.fill" : "hand.raised.fill").imageScale(.small)
                // Compact (the dock is full): the key's name; the help names the mode.
                Text(KeyCodes.label(st.pttKey))
                    .lineLimit(1)
            }
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(down ? AnyShapeStyle(Neo.speaking.opacity(0.25)) : AnyShapeStyle(.quaternary)))
            .fixedSize()
            .help("\(MicModes.label(st.micMode)): \(MicModes.hint(st.micMode))")
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(MicModes.label(st.micMode)), \(down ? "talking" : MicModes.shortHint(st.micMode, pttKey: st.pttKey, globalKey: st.globalPttKey))")
        }
    }

    @ViewBuilder
    func deviceMenu(title: String, list: [AudioDevice], selected: String, pick: @escaping (String) -> Void) -> some View {
        Section(title) {
            Toggle("System default", isOn: Binding(get: { selected.isEmpty }, set: { _ in pick("") }))
            ForEach(deviceChoices(list, saved: selected)) { d in
                Toggle(d.name, isOn: Binding(get: { selected == d.id }, set: { _ in pick(d.id) }))
            }
        }
    }
}

/// The microphone level: a bar with the gate's threshold, green while it is open.
public struct LevelMeter: View {
    let level: LevelEvent?
    let muted: Bool
    let mic: MicStatus

    public init(level: LevelEvent?, muted: Bool, mic: MicStatus) {
        self.level = level
        self.muted = muted
        self.mic = mic
    }

    public var body: some View {
        GeometryReader { geo in
            let frac = level.map { CGFloat(min(1, max(0, ($0.db + 60) / 60))) } ?? 0
            let threshold = level?.thresholdDb.map { CGFloat(min(1, max(0, ($0 + 60) / 60))) }
            ZStack(alignment: .leading) {
                Capsule().fill(.quaternary)
                Capsule()
                    .fill(muted ? AnyShapeStyle(.secondary) : level?.open == true ? AnyShapeStyle(Neo.speaking) : AnyShapeStyle(.tertiary))
                    .frame(width: max(4, geo.size.width * frac))
                    .animation(.linear(duration: 0.05), value: frac)
                if let t = threshold {
                    Rectangle().fill(.primary.opacity(0.5)).frame(width: 1.5).offset(x: geo.size.width * t)
                }
            }
        }
        .frame(height: 6)
        .overlay(alignment: .top) {
            if mic.state == .failed {
                Text("Microphone unavailable").font(.caption2).foregroundStyle(Neo.danger).offset(y: -14)
            }
        }
        .help(level.map { String(format: "Input %.0f dBFS", $0.db) } ?? "No input")
        .accessibilityElement()
        .accessibilityLabel("Input level")
        .accessibilityValue(level.map { String(format: "%.0f decibels", $0.db) } ?? "none")
    }
}

/// QUIC or relay, and the round trip, coloured by quality.
public struct TransportBadge: View {
    let stats: EngineStats?
    let status: ConnectionStatus
    /// Only the transport's name (a narrow dock).
    var compact = false

    public init(stats: EngineStats?, status: ConnectionStatus, compact: Bool = false) {
        self.stats = stats
        self.status = status
        self.compact = compact
    }

    public var body: some View {
        if let s = stats {
            let rtt = s.rttMs ?? 0
            HStack(spacing: 5) {
                Circle().fill(rtt > 150 ? Neo.warn : Neo.speaking).frame(width: 7, height: 7)
                Text(s.transport == .quic ? "QUIC" : "Relay").font(.caption.weight(.semibold))
                if !compact, let r = s.rttMs { Text("\(Int(r.rounded())) ms").font(.caption).monospacedDigit().foregroundStyle(.secondary) }
            }
            .fixedSize()
            .help(s.transport == .relay ? "On the WebSocket relay" + (s.fallbackReason.map { ": \($0)" } ?? "") : "QUIC (UDP)")
            .accessibilityElement(children: .combine)
        }
    }
}
