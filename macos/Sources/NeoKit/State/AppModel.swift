// The app's observable state and the actions the UI takes: the binding
// between an Engine and the views (the web's state/app.ts, state/engine.ts,
// state/ui.ts and the parts of App.tsx that wire the engine). Server state
// goes through the pure Reducer; talking, the level, stats and the mic sit in
// their own properties so a talking edge or a level tick does not re-render
// the roster.

import Foundation
import Observation

/// Where the composer sends. `channel` follows the channel you are in.
public enum ChatTarget: Equatable, Hashable, Sendable {
    case channel
    case tree
    case user(SessionID)
}

public struct Toast: Equatable, Sendable, Identifiable {
    public enum Kind: Sendable { case info, error }
    public var id: Int
    public var message: String
    public var kind: Kind
}

@MainActor
@Observable
public final class AppModel {
    public private(set) var state = AppState()
    public private(set) var talking = TalkingState()
    public private(set) var level: LevelEvent?
    public private(set) var stats: EngineStats?
    public private(set) var mic: MicStatus = .off
    public private(set) var toasts: [Toast] = []
    public private(set) var identity: IdentityInfo?
    /// The address of the session (or the attempt in progress).
    public private(set) var address = ""
    /// TOFU: an untrusted certificate the user has to decide on.
    public private(set) var untrusted: UntrustedCert?
    public private(set) var dialogs = DialogState()

    public var chatTarget: ChatTarget = .channel {
        didSet { if chatTarget != oldValue { refreshChat() } }
    }
    /// Unread lines per conversation (NeoKit/Chat/ChatInbox.swift).
    public internal(set) var inbox = ChatInbox()
    /// The main window has focus, so the conversation on screen is being
    /// read (NeoApp keeps it current).
    public var windowFocused = true {
        didSet { if windowFocused != oldValue { refreshChat() } }
    }
    /// Notifications and sounds the chat asks for (NeoApp's ChatDesktop).
    @ObservationIgnored public var onChatEffect: (@MainActor (ChatEffect) -> Void)?
    /// The user picked in the member list or the sidebar.
    public var selectedUser: SessionID?
    /// VoiceTarget id chosen in the Whisper menu (0: your channel).
    public var whisperTarget: UInt32 = 0 {
        didSet {
            transmitArbiter.latched = whisperTarget
            flushTransmit()
        }
    }
    public var showMembers = true

    public let settings: SettingsStore
    public let recents: RecentServers
    @ObservationIgnored public let engine: Engine
    @ObservationIgnored public let passwords: PasswordStoring
    @ObservationIgnored public let trust: TrustStoring
    @ObservationIgnored private var subscription: EngineSubscription?
    @ObservationIgnored private var pendingQueries: [ChannelID: Int] = [:]
    @ObservationIgnored private var lastOptions: ConnectOptions?
    @ObservationIgnored private var toastSeq = 0
    @ObservationIgnored private let localVolumeStorage: BlobStorage
    @ObservationIgnored private let targetSync = VoiceTargetSync()
    /// Local volume and mute by identity fingerprint (web settings/localVolumes.ts).
    public private(set) var localVolumes: [String: LocalUserSettings] = [:]
    // lane 3.3: whisper, shout, local volume
    /// Held voice-target keys, push to talk and the latched target (VoiceTargets.swift).
    @ObservationIgnored var transmitArbiter = TransmitArbiter()
    /// Local volume of the users without an identity, for this session only.
    public private(set) var sessionVolumes: [SessionID: LocalUserSettings] = [:]
    /// The local volume popover: whose, and which list row it hangs from.
    public var localVolumePopover: LocalVolumeAnchor?
    // end lane 3.3

    // Camera video (AppModel+Camera.swift)
    /// Your camera as the engine runs it.
    public internal(set) var localCamera: LocalCameraState = .off
    /// The camera pipeline's stats (nil: none yet, or nothing running).
    public internal(set) var cameraStats: CameraStats?
    /// Each camera tile's last report (in view, size).
    public internal(set) var cameraTiles: [SessionID: CameraTile] = [:]
    /// Cameras you chose to show while they do not show by themselves (cameraAutoShow off).
    public internal(set) var cameraShown: Set<SessionID> = []
    /// The enlarged camera (nil: the plain grid).
    public internal(set) var cameraFocus: SessionID?
    /// The window has been hidden long enough to stop receiving cameras.
    public internal(set) var camerasPaused = false
    /// The main window is hidden (minimised, or another Space): after
    /// CameraSelectors.hiddenStopMs nothing is received until it shows again.
    public var windowHidden = false {
        didSet { if windowHidden != oldValue { windowHiddenChanged() } }
    }
    @ObservationIgnored var hiddenTimer: Task<Void, Never>?
    @ObservationIgnored var watchTimer: Task<Void, Never>?
    @ObservationIgnored var sentWants: [CameraWant]?

    public init(
        engine: Engine, settings: SettingsStore, recents: RecentServers, storage: BlobStorage,
        passwords: PasswordStoring = MemoryPasswords(), trust: TrustStoring = MemoryTrust()
    ) {
        self.engine = engine
        self.settings = settings
        self.recents = recents
        self.passwords = passwords
        self.trust = trust
        self.localVolumeStorage = storage
        localVolumes = Self.decodeVolumes(storage.data(forKey: Self.volumesKey))
        state.status = engine.status
        localCamera = engine.localCamera
        subscription = engine.subscribe { [weak self] e in self?.handle(e) }
        applyAudioSettings()
        watchVoiceTargets()
        watchCameraSettings(settings.settings)
        Task { [weak self] in
            let id = await engine.identity()
            self?.identity = id
        }
    }

    /// Re-resolve the voice targets whenever the stored bindings change.
    private func watchVoiceTargets() {
        withObservationTracking {
            _ = settings.settings.voiceTargets
        } onChange: { [weak self] in
            Task { @MainActor in
                self?.pruneWhisper()
                self?.syncVoiceTargets()
                self?.watchVoiceTargets()
            }
        }
    }

    /// Send the VoiceTargetSets whose resolution changed (after a sync, a
    /// roster change or an edit of the bindings).
    public func syncVoiceTargets() {
        Task { await syncVoiceTargetsNow() }
    }

    /// syncVoiceTargets, returning once the server answered every
    /// VoiceTargetSet sent. libneo refuses voice to a target it has not seen
    /// a definition for (NEO_EWAIT, the frame is dropped), so latching a
    /// newly defined target after this loses nothing.
    public func syncVoiceTargetsNow() async {
        // In order, one at a time: a handful at most, and the order is the server's anyway.
        for cmd in targetSync.changes(settings.settings.voiceTargets, state) {
            guard case .voiceTarget(let id, _) = cmd else { continue }
            let r = await engine.send(cmd)
            if case .failure(let e) = r, e.code != .disconnected {
                targetSync.failed(id)
                let label = settings.settings.voiceTargets.first { UInt32($0.id) == id }?.label ?? "\(id)"
                toast(Self.describe(e, what: "Setting voice target “\(label)”"), .error)
            }
        }
    }

    // MARK: - derived

    public var selfUser: User? { state.selfUser }
    public var tree: Tree { Tree.build(state.channels, state.users) }
    public var dialog: DialogRoute? {
        get { dialogs.current }
        set {
            if let newValue { dialogs.open(newValue) } else { dialogs.close() }
        }
    }

    /// Whether you are heard right now (gate open, not muted).
    public var selfTalking: Bool {
        guard let me = selfUser, !me.selfMute, !me.mute, !me.suppress else { return false }
        return level?.open == true
    }

    public func can(_ channel: ChannelID, _ perm: UInt32) -> Bool { Reducer.can(state, channel, perm) }

    /// The users in a channel, members order (yourself last).
    public func members(of channel: ChannelID) -> [User] {
        state.users.values.filter { $0.channel == channel }.sorted(by: Tree.memberOrder(selfSession: state.session))
    }

    /// The chat lines the transcript shows for the current target.
    public var visibleChat: [ChatLine] {
        switch chatTarget {
        case .channel, .tree:
            return state.chat.filter { $0.scope != .direct }
        case .user(let s):
            guard let u = state.users[s] else { return state.chat.filter { $0.scope == .direct && $0.peer == nil && $0.targetId == s } }
            let conv = Conversation.direct(ChatPeer.key(u))
            return state.chat.filter { ChatPeer.conversation(of: $0) == conv || ($0.scope == .direct && $0.peer == nil && $0.targetId == s) }
        }
    }

    // MARK: - connection

    /// Join a server (the join form's submit).
    public func join(_ options: ConnectOptions) {
        var o = options
        if o.pinnedCert == nil { o.pinnedCert = trust.pinned(o.address) }
        if o.tokens.isEmpty { o.tokens = settings.settings.tokens(for: o.address) }
        lastOptions = o
        address = o.address
        untrusted = nil
        dispatch(.connecting)
        if settings.settings.rememberPassword { passwords.setPassword(o.password, for: o.address) }
        settings.update { s in
            s.displayName = o.name
            s.defaultAddress = o.address
        }
        engine.connect(o)
    }

    /// Disconnect (or cancel a join in progress) and stay on the join window.
    public func disconnect() {
        lastOptions = nil
        engine.disconnect()
    }

    public func retryNow() { engine.retryNow() }

    /// TOFU: trust the certificate the attempt stopped on, and join again.
    public func trustCertificate() {
        guard let u = untrusted, u.changedFrom == nil, var o = lastOptions else { return }
        trust.pin(u.fingerprint, for: u.address)
        untrusted = nil
        o.pinnedCert = u.fingerprint
        join(o)
    }

    public func declineCertificate() { untrusted = nil }

    /// A pinned certificate changed: there is no one-click trust (trust.rs).
    /// Forgetting the pin is the deliberate step; the next join asks again.
    public func forgetCertificate() {
        guard let u = untrusted else { return }
        trust.forget(u.address)
        untrusted = nil
        toast("Forgot the trusted certificate for \(u.address). Join again to check the new one.")
    }

    // MARK: - events

    private func dispatch(_ a: AppAction) {
        let wasSynced = state.synced
        let before = state
        Reducer.apply(&state, a)
        if !state.synced && wasSynced {
            talking.clear()
            chatTarget = .channel
            selectedUser = nil
        }
        dialogs.prune(state)
        chatDidChange(a, before: before)
    }

    func handle(_ e: EngineEvent) {
        switch e {
        case .status(let s):
            if case .reconnecting = s { talking.clear() }
            if case .idle = s {
                level = nil
                stats = nil
            }
            if case .connected = s {} else {
                targetSync.reset()
                resetWhisper()
            }
            dispatch(.status(s))
            if case .connected = s { syncVoiceTargets() }
        case .server(let ev):
            let firstSync: Bool
            if case .sync = ev { firstSync = !state.synced } else { firstSync = false }
            dispatch(.event(ev))
            switch ev {
            case .sync:
                pendingQueries = [:]
                sessionVolumes = [:]
                if firstSync, let me = selfUser { recents.note(address: address, name: me.name, at: Reducer.now()) }
                applyLocalVolumes()
            case .permission(_, _, let flush) where flush:
                refreshPermissions()
            case .userState(let d, _, _) where d.fingerprint != nil || d.name != nil:
                applyLocalVolumes()
            case .userRemoved(let s, _, _, _, _):
                talking.set(s, talking: false)
                if case .user(s) = chatTarget { chatTarget = .channel }
                if selectedUser == s { selectedUser = nil }
            default: break
            }
            switch ev {
            case .sync: targetSync.reset(); syncVoiceTargets()
            case .userState, .userRemoved, .channelState, .channelRemoved: syncVoiceTargets()
            default: break
            }
        case let .talking(session, on, ctx):
            talking.set(session, talking: on, context: ctx)
        case .level(let l):
            level = l
        case .stats(let s):
            stats = s
        case let .restoreFailed(what, error):
            toast("\(what) failed: \(error.message)", .error)
        case .mic(let m):
            mic = m
        case .untrustedCert(let u):
            untrusted = u
        case .localCamera, .cameraStats, .cameraWatchRefused:
            break
        }
        handleCameraEvent(e)
    }

    // MARK: - requests

    /// engine.send, with a failure shown as an error toast.
    @discardableResult
    public func run(_ cmd: ClientCommand, what: String? = nil) async -> CommandResult {
        let r = await engine.send(cmd)
        if case .failure(let e) = r { toast(Self.describe(e, what: what), .error) }
        return r
    }

    /// The toast text for a failed request.
    nonisolated public static func describe(_ e: CommandError, what: String?) -> String {
        let prefix = what.map { "\($0): " } ?? ""
        switch e.code {
        case .permissionDenied: return prefix + "You don't have permission to do that."
        case .disconnected: return prefix + "Not connected."
        default: return prefix + (e.message.isEmpty ? e.code.rawValue : e.message)
        }
    }

    public func toast(_ message: String, _ kind: Toast.Kind = .info) {
        toastSeq += 1
        let t = Toast(id: toastSeq, message: message, kind: kind)
        toasts.append(t)
        if toasts.count > 4 { toasts.removeFirst(toasts.count - 4) }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(kind == .error ? 6 : 4))
            self?.dismissToast(t.id)
        }
    }

    public func dismissToast(_ id: Int) { toasts.removeAll { $0.id == id } }

    public func openDialog(_ d: DialogRoute) { dialogs.open(d) }
    public func closeDialog() { dialogs.close() }

    /// Ask for a channel's permissions once (web menus.ts ensurePermissions).
    /// A reply that crosses a flush was evaluated under the old ACL: it is
    /// dropped and the channel asked again.
    public func ensurePermissions(_ channel: ChannelID) {
        guard case .connected = state.status, !Reducer.permissionKnown(state, channel) else { return }
        if pendingQueries[channel] == state.permEpoch { return }
        let epoch = state.permEpoch
        pendingQueries[channel] = epoch
        Task { [weak self] in
            guard let self else { return }
            let r = await self.engine.send(.permissionQuery(channel: channel))
            if self.pendingQueries[channel] == epoch { self.pendingQueries[channel] = nil }
            if self.state.permEpoch != epoch {
                self.ensurePermissions(channel)
                return
            }
            if case .success(.permission(let ch, let p)) = r { self.dispatch(.permission(channel: ch, permissions: p)) }
        }
    }

    /// After a flush: re-ask what the UI always needs (root and your channel).
    public func refreshPermissions() {
        ensurePermissions(rootChannel)
        if let me = selfUser { ensurePermissions(me.channel) }
    }

    // MARK: - actions

    public func joinChannel(_ channel: ChannelID) {
        guard let me = selfUser, me.channel != channel else { return }
        Task { await run(.userState(UserStateChange(channel: channel)), what: "Joining the channel") }
    }

    public func toggleListening(_ channel: ChannelID) {
        guard let me = selfUser else { return }
        let listening = me.listening.contains(channel)
        Task {
            await run(.userState(listening ? UserStateChange(listeningRemove: [channel]) : UserStateChange(listeningAdd: [channel])))
        }
    }

    public func setSelfMute(_ on: Bool) {
        // Unmuting while deafened undeafens too (Mumble's rule).
        let deaf = selfUser?.selfDeaf == true
        engine.setTransmit(on ? TransmitState(selfMute: true) : TransmitState(selfMute: false, selfDeaf: deaf ? false : nil))
    }

    public func setSelfDeaf(_ on: Bool) {
        engine.setTransmit(on ? TransmitState(selfMute: true, selfDeaf: true) : TransmitState(selfMute: false, selfDeaf: false))
    }

    public func toggleSelfMute() { setSelfMute(!(selfUser?.selfMute ?? false)) }
    public func toggleSelfDeaf() { setSelfDeaf(!(selfUser?.selfDeaf ?? false)) }

    /// Send a chat line to the current target (or `to`) and show it (the
    /// server does not echo it). The task's value: whether the server took it.
    @discardableResult
    public func sendChat(_ raw: String, to: ChatTarget? = nil) -> Task<Bool, Never> {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let me = selfUser else { return Task { false } }
        let target = to ?? chatTarget
        return Task {
            let cmd: ClientCommand
            let scope: ChatLine.Scope
            let targetId: UInt32?
            switch target {
            case .channel:
                cmd = .text(channels: [me.channel], message: text)
                scope = .channel
                targetId = me.channel
            case .tree:
                cmd = .text(trees: [me.channel], message: text)
                scope = .tree
                targetId = me.channel
            case .user(let s):
                cmd = .text(sessions: [s], message: text)
                scope = .direct
                targetId = s
            }
            let peer: String? = if case .user(let s) = target { state.users[s].map(ChatPeer.key) } else { nil }
            guard case .success = await run(cmd, what: "Sending") else { return false }
            dispatch(.chat(ChatLine(from: me.name, fromSession: me.session, text: text, scope: scope, targetId: targetId, at: Reducer.now(), peer: peer, outgoing: true)))
            return true
        }
    }

    // MARK: - local volume

    nonisolated static let volumesKey = "mumble-neo:local-volumes"

    /// One entry per person ever adjusted, at most (web MAX_ENTRIES).
    nonisolated static let maxVolumeEntries = 500

    /// The stored map, coerced as the web's coerceLocalVolumes does: only
    /// fingerprint keys, volume clamped to 0...2, defaults left out.
    nonisolated static func decodeVolumes(_ data: Data?) -> [String: LocalUserSettings] {
        guard let data, case .object(let o)? = JSONValue.parse(data) else { return [:] }
        var out: [String: LocalUserSettings] = [:]
        for fp in o.keys.sorted() where out.count < maxVolumeEntries && isFingerprint(fp) {
            guard let v = o[fp], case .object = v else { continue }
            let raw = v["volume"]?.number ?? 1
            let volume = raw.isFinite ? min(2, max(0, raw)) : 1
            let muted = v["muted"]?.bool ?? false
            if volume != 1 || muted { out[fp] = LocalUserSettings(volume: volume, muted: muted) }
        }
        return out
    }

    nonisolated static func isFingerprint(_ s: String) -> Bool {
        (16...128).contains(s.count) && s.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    public func localSettings(for session: SessionID) -> LocalUserSettings {
        let unchanged = LocalUserSettings(volume: 1, muted: false)
        guard let fp = state.users[session]?.fingerprint else { return sessionVolumes[session] ?? unchanged }
        return localVolumes[fp] ?? unchanged
    }

    /// Change what you hear of someone, here only: remembered by their
    /// fingerprint (a user without one keeps it for this session).
    public func setLocal(_ session: SessionID, volume: Double? = nil, muted: Bool? = nil) {
        var cur = localSettings(for: session)
        if let volume { cur.volume = volume.isFinite ? min(2, max(0, volume)) : 1 }
        if let muted { cur.muted = muted }
        engine.setLocal(session, cur)
        let isDefault = (cur.volume ?? 1) == 1 && cur.muted != true
        guard let fp = state.users[session]?.fingerprint else {
            sessionVolumes[session] = isDefault ? nil : cur
            return
        }
        localVolumes[fp] = isDefault ? nil : cur
        let json = JSONValue.object(localVolumes.mapValues { .object(["volume": .number($0.volume ?? 1), "muted": .bool($0.muted ?? false)]) })
        localVolumeStorage.set(json.serialized(), forKey: Self.volumesKey)
    }

    private func applyLocalVolumes() {
        for u in state.users.values {
            if let fp = u.fingerprint, let v = localVolumes[fp] { engine.setLocal(u.session, v) }
        }
    }

    // MARK: - settings -> engine

    /// Push the audio settings into the engine (on start and whenever they change).
    public func applyAudioSettings() {
        let s = settings.settings
        let mode: GateMode =
            switch s.micMode {
            case .vad: .vad
            case .ptt: .ptt
            case .pttMute: .pttMute
            }
        engine.setGate(GateConfig(mode: mode, thresholdDb: s.openThresholdDb, releaseMs: s.releaseAfterMs))
        engine.setCapture(CaptureConfig(auto: s.audioAuto, gainDb: s.inputGainDb, device: s.inputDeviceId))
        engine.setDevices(DeviceSettings(
            inputDeviceId: s.inputDeviceId, outputDeviceId: s.outputDeviceId, autoGain: s.autoGain,
            echoCancellation: s.echoCancellation, outputVolume: s.outputVolume / 100,
            noiseSuppression: s.noiseSuppression != .off))
        engine.setPlayout(PlayoutSettings(minMs: s.jitterMinMs, maxMs: s.jitterMaxMs))
    }
}
