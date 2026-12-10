// The voice dock: on every screen of a call, at the bottom where the thumb
// is. Mute and deafen, the big push-to-talk button (or the level in voice
// activity), a press-and-hold whisper button when voice targets exist, and
// disconnect behind a confirmation; above them your channel, the whisper
// target picker and the transport (dropped, then the route's name too,
// when the channel's name needs the room). Swiped up (or its grabber
// tapped), it shows the audio details: microphone, output, noise handling
// (Audio/DockDetails.swift); swiped down, it folds them away. While the
// keyboard is up it folds to one row so the composer keeps its room.
// DockPlan says what shows; the actions are the macOS VoiceDock's (see
// DockPlan.swift).

import NeoKit
import NeoUI
import SwiftUI

struct VoiceDock: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav
    @Environment(\.verticalSizeClass) private var verticalSize

    var body: some View {
        let st = model.settings.settings
        let plan = DockPlan.make(
            micMode: st.micMode, me: model.selfUser, targets: st.voiceTargets, whisperChoice: nav.whisperChoice,
            keyboardVisible: nav.keyboardVisible)
        // Landscape: one row (the height is scarce, the width is not), the
        // channel and transport line dropped, every control kept.
        let short = verticalSize == .compact
        let full = !plan.compact && !short
        let expanded = full && nav.dockExpanded
        VStack(spacing: plan.compact || short ? 0 : 12) {
            AudioNotices()  // Audio/PhoneAudio.swift: listen-only, interrupted
            if full {
                VStack(spacing: 4) {
                    grabber(expanded)
                    statusRow(plan)
                }
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 12).onEnded { g in
                    let dy = g.translation.height
                    if dy < -24 { nav.dockExpanded = true } else if dy > 24 { nav.dockExpanded = false }
                })
                if expanded {
                    DockDetails()
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            HStack(spacing: 10) {
                if short && !plan.compact && !plan.targets.isEmpty { WhisperPicker(plan: plan) }
                DockToggle(label: plan.muteLabel, symbol: plan.muteSymbol, latched: plan.muted, compact: plan.compact) {
                    model.toggleSelfMute()
                }
                .accessibilityIdentifier("dock-mute")
                DockToggle(label: plan.deafenLabel, symbol: plan.deafenSymbol, latched: plan.deafened, compact: plan.compact) {
                    model.toggleSelfDeaf()
                }
                .accessibilityIdentifier("dock-deafen")
                center(plan)
                if !plan.compact, let w = plan.whisper {
                    WhisperButton(binding: w)
                }
                if !plan.compact {
                    DockToggle(label: "Disconnect", symbol: "phone.down.fill", latched: false, destructive: true, compact: false) {
                        nav.confirmDisconnect = true
                    }
                    .accessibilityIdentifier("dock-disconnect")
                }
            }
        }
        .padding(.horizontal, plan.compact ? 8 : 12)
        .padding(.top, full ? 4 : 0)
        .padding(.vertical, plan.compact ? 6 : short ? 8 : 12)
        .frame(maxWidth: short ? 720 : .infinity)
        .neoGlass(in: RoundedRectangle(cornerRadius: plan.compact ? 26 : 30, style: .continuous))
        .padding(.horizontal, 10)
        .padding(.bottom, plan.compact ? 6 : 2)
        .animation(.snappy(duration: 0.2), value: plan.compact)
        .animation(.snappy(duration: 0.25), value: expanded)
        // The disconnect confirmation is CallView's: every screen of the
        // stack has its own dock, and one dialog must answer them all.
    }

    @ViewBuilder
    func center(_ plan: DockPlan) -> some View {
        switch plan.center {
        case .pushToTalk:
            TalkButton(plan: plan)
        case .voiceActivity:
            // While reconnecting the last level is stale: show none.
            let live = model.state.status.phase == .connected
            VoiceActivityPanel(plan: plan, level: live ? model.level : nil, talking: live && model.selfTalking, mic: model.mic)
        }
    }

    /// The bar at the top of the dock: swipe up or tap for the details.
    func grabber(_ expanded: Bool) -> some View {
        Button {
            nav.dockExpanded.toggle()
        } label: {
            Capsule()
                .fill(.tertiary)
                .frame(width: 36, height: 5)
                .frame(maxWidth: .infinity, minHeight: 14)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(expanded ? "Hide audio details" : "Show audio details")
        .accessibilityIdentifier("dock-grabber")
    }

    @ViewBuilder
    func statusRow(_ plan: DockPlan) -> some View {
        let s = model.state
        let connected = s.status.phase == .connected
        // The channel's name keeps its room: the widest row that fits it
        // whole, the route's name and then the transport dropped in turn,
        // and last the name itself truncated.
        ViewThatFits(in: .horizontal) {
            statusLine(plan, route: connected, transport: connected, truncate: false)
            statusLine(plan, route: false, transport: connected, truncate: false)
            statusLine(plan, route: false, transport: false, truncate: false)
            statusLine(plan, route: false, transport: false, truncate: true)
        }
        .padding(.horizontal, 6)
    }

    func statusLine(_ plan: DockPlan, route: Bool, transport: Bool, truncate: Bool) -> some View {
        HStack(spacing: 8) {
            channelLabel(truncate: truncate)
            Spacer(minLength: 6)
            if !plan.targets.isEmpty { WhisperPicker(plan: plan).fixedSize() }
            if route { AudioRouteLabel().fixedSize() }
            if transport { TransportBadge(stats: model.stats) }
            SpeakerToggle()  // only on the built-in route
        }
    }

    @ViewBuilder
    func channelLabel(truncate: Bool) -> some View {
        let s = model.state
        let channel = s.selfUser.flatMap { s.channels[$0.channel] }
        if case .reconnecting = s.status {
            Label("Reconnecting…", systemImage: "arrow.triangle.2.circlepath")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Neo.warn)
                .fixedSize(horizontal: !truncate, vertical: false)
        } else if let channel, channel.parent == nil {
            // The root channel: the server's name is already the home
            // screen's title, so the dock shows only the voice icon.
            Image(systemName: "speaker.wave.2.fill").foregroundStyle(Neo.accent)
                .accessibilityLabel("In \(channel.name)")
        } else {
            Label {
                Text(channel?.name ?? "Not in a channel")
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
            } icon: {
                Image(systemName: "speaker.wave.2.fill").foregroundStyle(Neo.accent)
            }
            .fixedSize(horizontal: !truncate, vertical: false)
            .accessibilityLabel("In \(channel?.name ?? "no channel")")
        }
    }
}

extension View {
    /// The voice dock below this screen. Each screen of the call's stack
    /// carries its own (an inset on the NavigationStack does not reach the
    /// pushed screens' own bottom insets, so the composer slid under it).
    /// The reconnecting banner goes on each screen too, under its navigation
    /// bar (on the stack it pushed the bar and its buttons out of sight).
    func voiceDock() -> some View {
        safeAreaInset(edge: .top, spacing: 0) { ConnectionBanner() }
            .safeAreaInset(edge: .bottom, spacing: 0) { VoiceDock() }
    }
}

/// A round dock control: tinted red while latched (your own silenced state)
/// and for disconnect.
struct DockToggle: View {
    let label: String
    let symbol: String
    let latched: Bool
    var destructive = false
    let compact: Bool
    let action: () -> Void

    var body: some View {
        let side: CGFloat = compact ? 44 : 52
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: compact ? 18 : 20, weight: .semibold))
                .foregroundStyle(latched || destructive ? .white : .primary)
                .frame(width: side, height: side)
                .background(Circle().fill(latched || destructive ? Neo.danger : Color.primary.opacity(0.08)))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(latched ? .isSelected : [])
    }
}

/// Press and hold to talk (AppModel.setPushToTalk), the dock's widest control.
struct TalkButton: View {
    let plan: DockPlan
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @GestureState private var pressing = false
    @State private var hold = HoldState()

    var body: some View {
        let down = hold.held != nil
        let height: CGFloat = plan.compact ? 44 : 64
        HStack(spacing: 8) {
            Image(systemName: down ? "waveform" : "mic.fill")
                .font(.system(size: plan.compact ? 16 : 20, weight: .semibold))
                .symbolEffect(.variableColor.iterative, isActive: down && model.selfTalking)
            if plan.compact {
                Text(down ? "Talking" : "Hold").font(.subheadline.weight(.semibold))
            } else {
                VStack(alignment: .leading, spacing: 1) {
                    // Narrow with the whisper button beside it: "Talk" then.
                    ViewThatFits(in: .horizontal) {
                        Text(down ? "Talking" : "Hold to Talk")
                        Text(down ? "Talking" : "Talk")
                    }
                    .font(.headline)
                    .lineLimit(1)
                    if plan.hint != "Hold to talk" || plan.muted {
                        Text(plan.hint).font(.caption).opacity(0.85)
                    }
                }
            }
        }
        .foregroundStyle(down ? .white : .primary)
        .frame(maxWidth: .infinity, minHeight: height)
        .background(
            Capsule().fill(down ? AnyShapeStyle(Neo.accent) : AnyShapeStyle(Neo.accent.opacity(0.16))))
        .overlay(Capsule().strokeBorder(Neo.accent.opacity(down ? 0 : 0.45), lineWidth: 1))
        .scaleEffect(down ? 0.97 : 1)
        .animation(.snappy(duration: 0.12), value: down)
        .contentShape(Capsule())
        .gesture(
            DragGesture(minimumDistance: 0)
                .updating($pressing) { _, state, _ in state = true }
        )
        .onChange(of: pressing) { _, on in apply(on ? hold.press(0) : hold.release()) }
        .onChange(of: scenePhase) { _, p in if p != .active { apply(hold.release()) } }
        .onDisappear { apply(hold.release()) }
        .sensoryFeedback(.impact(weight: .light), trigger: down)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Push to talk")
        .accessibilityValue(down ? "Talking" : plan.hint)
        .accessibilityHint("Double-tap and hold to talk")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("dock-ptt")
    }

    func apply(_ actions: [HoldState.Action]) {
        for a in actions {
            switch a {
            case .start: model.setPushToTalk(true)
            case .stop: model.setPushToTalk(false)
            }
        }
    }
}

/// Press and hold to talk to a voice target (whisper or shout).
struct WhisperButton: View {
    let binding: VoiceTargetBinding
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @GestureState private var pressing = false
    @State private var hold = HoldState()

    var body: some View {
        let down = hold.held != nil
        let shout = VoiceTargetEditing.kind(binding) != "people"
        Image(systemName: shout ? "megaphone.fill" : "person.wave.2.fill")
            .font(.system(size: 19, weight: .semibold))
            .foregroundStyle(down ? .white : Neo.accent)
            .frame(width: 52, height: 52)
            .background(Circle().fill(down ? AnyShapeStyle(Neo.accent) : AnyShapeStyle(Neo.accent.opacity(0.16))))
            .contentShape(Circle())
            .gesture(DragGesture(minimumDistance: 0).updating($pressing) { _, state, _ in state = true })
            .onChange(of: pressing) { _, on in apply(on ? hold.press(UInt32(binding.id)) : hold.release()) }
            .onChange(of: binding.id) { _, _ in apply(hold.release()) }
            .onChange(of: scenePhase) { _, p in if p != .active { apply(hold.release()) } }
            .onDisappear { apply(hold.release()) }
            .sensoryFeedback(.impact(weight: .light), trigger: down)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(shout ? "Shout" : "Whisper"): \(binding.label)")
            .accessibilityHint("Double-tap and hold to talk to \(binding.label) only")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("dock-whisper")
    }

    func apply(_ actions: [HoldState.Action]) {
        for a in actions {
            switch a {
            case .start(let t): model.startWhisper(target: t)
            case .stop(let t): model.stopWhisper(target: t)
            }
        }
    }
}

/// Which voice target the whisper button talks to.
struct WhisperPicker: View {
    let plan: DockPlan
    @Environment(PhoneNavigation.self) private var nav
    @Environment(AppModel.self) private var model

    var body: some View {
        Menu {
            Picker("Whisper to", selection: Binding(get: { UInt32(plan.whisper?.id ?? 0) }, set: { nav.whisperChoice = $0 })) {
                ForEach(plan.targets) { t in
                    Label(t.label, systemImage: VoiceTargetEditing.kind(t) == "people" ? "person.wave.2" : "megaphone")
                        .tag(UInt32(t.id))
                }
            }
            Divider()
            Button("Edit Voice Targets…", systemImage: "slider.horizontal.3") { model.openDialog(.voiceTargets) }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "person.wave.2").imageScale(.small)
                Text(plan.whisper?.label ?? "").lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").imageScale(.small)
            }
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Capsule().fill(Neo.accent.opacity(0.14)))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Whisper target: \(plan.whisper?.label ?? "none")")
    }
}

/// Voice activity: the level (green while the gate is open, as on macOS) and
/// whether you are heard.
struct VoiceActivityPanel: View {
    let plan: DockPlan
    let level: LevelEvent?
    let talking: Bool
    let mic: MicStatus

    var body: some View {
        let silenced = plan.muted || plan.deafened || plan.silencedByServer
        VStack(alignment: .leading, spacing: plan.compact ? 3 : 6) {
            if !plan.compact {
                HStack(spacing: 5) {
                    Image(systemName: silenced ? "mic.slash" : talking ? "waveform" : "mic")
                        .foregroundStyle(silenced ? Neo.danger : .secondary)
                    Text(mic.state == .failed ? "Microphone unavailable" : talking && !silenced ? "Talking" : plan.hint)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(mic.state == .failed ? Neo.danger : .primary)
                        .lineLimit(1)
                }
            }
            LevelMeter(level: level, muted: silenced)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: plan.compact ? 44 : 64, alignment: .leading)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Voice activity")
        .accessibilityValue(silenced ? plan.hint : talking ? "Talking" : level.map { String(format: "Input %.0f decibels", $0.db) } ?? "No input")
    }
}

/// The microphone level: a bar with the gate's threshold, green while it is open.
struct LevelMeter: View {
    let level: LevelEvent?
    let muted: Bool

    var body: some View {
        GeometryReader { geo in
            let frac = level.map { CGFloat(min(1, max(0, ($0.db + 60) / 60))) } ?? 0
            let threshold = level?.thresholdDb.map { CGFloat(min(1, max(0, ($0 + 60) / 60))) }
            ZStack(alignment: .leading) {
                Capsule().fill(.quaternary)
                Capsule()
                    .fill(muted ? AnyShapeStyle(.secondary) : level?.open == true ? AnyShapeStyle(Neo.speaking) : AnyShapeStyle(.tertiary))
                    .frame(width: max(6, geo.size.width * frac))
                    .animation(.linear(duration: 0.05), value: frac)
                if let t = threshold {
                    Rectangle().fill(.primary.opacity(0.5)).frame(width: 1.5).offset(x: geo.size.width * t)
                }
            }
        }
        .frame(height: 6)
    }
}

/// QUIC or relay and the round trip, amber when slow.
struct TransportBadge: View {
    let stats: EngineStats?

    var body: some View {
        if let s = stats {
            let rtt = s.rttMs ?? 0
            HStack(spacing: 4) {
                Circle().fill(rtt > 150 ? Neo.warn : Color.secondary).frame(width: 6, height: 6)
                Text(s.transport == .quic ? "QUIC" : "Relay").font(.caption.weight(.semibold))
                if let r = s.rttMs { Text("\(Int(r.rounded())) ms").font(.caption).monospacedDigit().foregroundStyle(.secondary) }
            }
            .fixedSize()
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(s.transport == .quic ? "QUIC" : "Relay"), round trip \(Int(rtt.rounded())) milliseconds")
        }
    }
}
