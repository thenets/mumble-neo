import AVFAudio
import CallKit
import NeoProto
import SwiftUI
import WatchConnectivity

@MainActor
final class WatchCall: NSObject, ObservableObject, @preconcurrency CXProviderDelegate {
    @Published private(set) var running = false
    @Published private(set) var status = ""
    @Published private(set) var session: UInt32?
    // Initial sync sends one delta per channel and user. Build in place
    // and invalidate the view once when the complete roster is usable.
    private(set) var roster = WatchRoster()
    @Published var choosingChannel = false
    @Published private(set) var speaking: Set<UInt32> = []
    @Published private(set) var transmitting = false
    @Published private(set) var audioActive = false
    private var lastSpoke: [UInt32: ContinuousClock.Instant] = [:]
    private let provider: CXProvider = {
        let configuration = CXProviderConfiguration()
        configuration.supportedHandleTypes = [.generic]
        configuration.includesCallsInRecents = false
        return CXProvider(configuration: configuration)
    }()
    private let controller = CXCallController()
    private var audio: WatchAudio?
    private var playback: AsyncStream<WatchAudio.Packet>.Continuation?
    private let widget = WatchWidgetPublisher()
    private var id: UUID?
    private var server: WatchServerConfiguration?
    private var code: String?
    private var password = ""
    private var client: WatchClient?
    private var reader: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var audioStart: Task<Void, Never>?
    private var savedChannel: UInt32?
    private var muted = false
    private var deaf = false
    private var callConnected = false
    var me: WatchRoster.Member? { session.flatMap { roster.users[$0] } }

    override init() {
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    private var testingUI: Bool {
        #if targetEnvironment(simulator)
        ProcessInfo.processInfo.environment["NEO_WATCH_UI_TEST"] == "1"
            && server?.address.hasPrefix("127.0.0.1:") == true
        #else
        false
        #endif
    }

    func start(_ server: WatchServerConfiguration, channel: UInt32?, linking: Bool, password: String) {
        guard !running else { return }
        let id = UUID()
        CallDiagnostics.record(.start)
        self.id = id
        self.server = server
        savedChannel = channel
        choosingChannel = false
        self.password = password
        running = true
        status = linking ? "Approve on iPhone" : "Starting call…"
        Task {
            do {
                CallDiagnostics.record(.microphone)
                if !testingUI, !(await AVAudioApplication.requestRecordPermission()) {
                    finish(id, "Allow microphone access in Settings to talk.")
                    return
                }
                guard self.id == id else { return }
                if linking {
                    CallDiagnostics.record(.link)
                    let code = try await Self.requestLink(server)
                    guard self.id == id else { return }
                    self.code = code
                }
                guard self.id == id else { return }
                CallDiagnostics.record(.callKit)
                let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: server.address))
                try await controller.request(CXTransaction(action: action))
            } catch {
                let detail = error as NSError
                CallDiagnostics.record(.failed, code: detail.code)
                if detail.domain.hasPrefix("com.apple.CallKit") {
                    finish(id, "CallKit error \(detail.code) · \(detail.domain.components(separatedBy: ".").last ?? "call")")
                } else {
                    finish(id, error.localizedDescription)
                }
            }
        }
    }

    private static func requestLink(_ server: WatchServerConfiguration) async throws -> String {
        let wc = WCSession.default
        guard wc.isReachable else { throw WatchLoginError.link }
        return try await withCheckedThrowingContinuation { reply in
            wc.sendMessage(["linkServer": server.id, "pin": server.pinnedCertificate ?? ""], replyHandler: { result in
                if let code = result["code"] as? String, !code.isEmpty { reply.resume(returning: code) }
                else { reply.resume(throwing: WatchLoginError.link) }
            }, errorHandler: { reply.resume(throwing: $0) })
        }
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard let id, id == action.callUUID, server != nil else { action.fail(); return }
        do {
            CallDiagnostics.record(.category)
            try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat)
            provider.reportOutgoingCall(with: id, startedConnectingAt: Date())
            action.fulfill()
            CallDiagnostics.record(.configured)
            status = "Connecting…"
            // The simulator accepts CallKit transactions but may never deliver
            // hardware activation. UI tests run the same connection with offline audio.
            if testingUI { activate() }
            timer = Task {
                try? await Task.sleep(for: .seconds(35))
                if !Task.isCancelled {
                    CallDiagnostics.record(.timeout)
                    finish(id, client == nil ? "Call audio did not activate." : "Server connection timed out.")
                }
            }
        } catch {
            action.fail()
            CallDiagnostics.record(.category, code: (error as NSError).code)
            finish(id, "Call audio setup failed (\((error as NSError).code)).")
        }
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        if !testingUI { activate() }
    }

    private func activate() {
        guard let id, let server else { return }
        CallDiagnostics.record(.activated)
        stopAudio()
        let audio = WatchAudio()
        self.audio = audio
        audioStart = Task { [code, password] in
            if client == nil {
                CallDiagnostics.record(.identity)
                do {
                    let connection = try await Task.detached(priority: .userInitiated) {
                        try WatchClient(server: server, linkCode: code, password: password)
                    }.value
                    guard !Task.isCancelled, self.id == id else { return }
                    client = connection
                    self.code = nil
                    self.password = ""
                    reader = Task { [weak self = self, events = connection.events] in
                        for await event in events {
                            guard let self, self.id == id, !Task.isCancelled else { return }
                            self.consume(event, id: id)
                        }
                    }
                } catch {
                    guard !Task.isCancelled else { return }
                    CallDiagnostics.record(.identity, code: (error as NSError).code)
                    finish(id, error.localizedDescription)
                    return
                }
            }
            // CallKit may activate while the route still has zero channels.
            for attempt in 0..<6 {
                guard !Task.isCancelled, self.id == id else { return }
                do {
                    CallDiagnostics.record(.audio)
                    let send: @Sendable (Data, UInt16) -> Void = { [weak client = self.client] data, seq in
                        _ = client?.send(data, sequence: seq)
                    }
                    #if targetEnvironment(simulator)
                    if testingUI { try await audio.startSimulatedCall(send: send) }
                    else { try await audio.start(send: send) }
                    #else
                    try await audio.start(send: send)
                    #endif
                    guard !Task.isCancelled, self.id == id else { await audio.stop(); return }
                    let (packets, output) = AsyncStream<WatchAudio.Packet>.makeStream(bufferingPolicy: .bufferingNewest(32))
                    playback = output
                    audioActive = true
                    CallDiagnostics.record(.audioReady)
                    publishWidget()
                    await audio.drain(packets)
                    return
                } catch {
                    guard !Task.isCancelled else { return }
                    let code = (error as NSError).code
                    CallDiagnostics.record(.audioRetry, code: code)
                    guard attempt < 5 else {
                        finish(id, "Audio route failed (\(code)). Try reconnecting headphones.")
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(300))
                }
            }
        }
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        CallDiagnostics.record(.deactivated)
        stopAudio()
        publishWidget()
    }

    private func stopAudio() {
        talk(false)
        playback?.finish()
        playback = nil
        audioStart?.cancel()
        audioStart = nil
        audioActive = false
        audio = nil
    }

    private func consume(_ event: WatchEvent, id: UUID) {
        switch event {
        case .status(let value):
            switch value.phase {
            case .connecting: CallDiagnostics.record(.connecting)
            case .handshaking: CallDiagnostics.record(.handshake)
            case .syncing: CallDiagnostics.record(.syncing)
            case .connected:
                CallDiagnostics.record(.connected)
                session = value.session
                status = ""
                if !callConnected {
                    callConnected = true
                    provider.reportOutgoingCall(with: id, connectedAt: Date())
                    timer?.cancel()
                    timer = Task { [weak self] in
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .milliseconds(250))
                            self?.expireSpeakers()
                        }
                    }
                }
                if let savedChannel, let room = roster.channels[savedChannel], room.canEnter {
                    send(channel: savedChannel, muted: muted, deaf: deaf)
                } else {
                    choosingChannel = true
                    if muted || deaf { send(muted: muted, deaf: deaf) }
                }
                publishWidget()
            case .reconnecting:
                CallDiagnostics.record(.reconnecting)
                talk(false)
                session = nil
                roster = WatchRoster()
                lastSpoke.removeAll()
                speaking.removeAll()
                status = "Reconnecting…"
                widget.clear()
            case .failed:
                CallDiagnostics.record(.failed, code: Int(value.closeCode))
                let detail = value.error.isEmpty ? "Connection failed." : value.error
                switch value.errorCode {
                case "wrong-password":
                    finish(id, "Missing or incorrect server password. Enter it before tapping Join.")
                case "name-taken":
                    finish(id, "Name in use. Change the guest name or link your account via iPhone.")
                case "registered-only":
                    finish(id, "Account required. Use Link via iPhone.")
                default:
                    finish(id, value.errorCode.isEmpty ? detail : "\(value.errorCode) · \(detail)")
                }
            default: break
            }
        case .message(let message):
            switch message.msg {
            case .userState, .userRemoved, .channelState, .channelRemoved:
                if session != nil { objectWillChange.send() }
                roster.apply(message)
            case .reject(let error):
                status = error.message
                return
            default: return
            }
            guard session != nil else { return }
            if let me {
                savedChannel = me.channel
                muted = me.muted
                deaf = me.deaf
                if muted || deaf { talk(false) }
            }
            publishWidget()
        case let .voice(sender, seq, opus):
            guard !deaf, session != nil, audioActive else { return }
            playback?.yield(.init(sender: sender, seq: seq, opus: opus))
            if opus.isEmpty {
                lastSpoke[sender] = nil
                speaking.remove(sender)
                return
            }
            lastSpoke[sender] = .now
            if !speaking.contains(sender) { speaking.insert(sender) }
        }
    }

    private func expireSpeakers() {
        lastSpoke = lastSpoke.filter { $0.value.duration(to: .now) < .milliseconds(450) }
        if speaking.count != lastSpoke.count { speaking = Set(lastSpoke.keys) }
        publishWidget()
    }

    private func publishWidget() {
        guard id != nil else { return }
        guard let me else {
            widget.update(channel: nil, isSpeaking: false)
            return
        }
        let channel = roster.channels[me.channel]?.name
        let otherSpeaking = audioActive && !deaf && lastSpoke.keys.contains {
            roster.users[$0]?.channel == me.channel
        }
        widget.update(channel: channel, isSpeaking: transmitting || otherSpeaking)
    }

    func talk(_ down: Bool) {
        let active = down && session != nil && audioActive && !muted && !deaf
        guard active != transmitting else { return }
        transmitting = active
        audio?.setTransmitting(active)
        publishWidget()
    }

    func join(_ channel: UInt32) {
        guard roster.channels[channel]?.canEnter == true else { return }
        talk(false)
        status = ""
        choosingChannel = false
        if me?.channel != channel { send(channel: channel) }
        else { savedChannel = channel }
    }
    func toggleMute() { talk(false); send(muted: !muted, deaf: false) }
    func toggleDeaf() { talk(false); send(muted: !deaf, deaf: !deaf) }

    private func send(channel: UInt32? = nil, muted: Bool? = nil, deaf: Bool? = nil) {
        guard let session else { return }
        do { try client?.update(session: session, channel: channel, muted: muted, deaf: deaf) }
        catch { status = error.localizedDescription }
    }

    func leave() {
        guard let id else { return }
        finish(id, "", reason: .remoteEnded)
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        finish(action.callUUID, "", reason: nil)
        action.fulfill()
    }

    func providerDidReset(_ provider: CXProvider) {
        CallDiagnostics.record(.reset)
        if let id { finish(id, "Call ended.", reason: nil) }
    }

    private func finish(_ id: UUID, _ message: String, reason: CXCallEndedReason? = .failed) {
        guard self.id == id else { return }
        CallDiagnostics.record(.ended)
        self.id = nil
        stopAudio()
        timer?.cancel()
        reader?.cancel()
        client = nil
        code = nil
        password = ""
        server = nil
        session = nil
        savedChannel = nil
        callConnected = false
        muted = false
        deaf = false
        audioActive = false
        roster = WatchRoster()
        lastSpoke.removeAll()
        speaking.removeAll()
        choosingChannel = false
        running = false
        status = message
        widget.clear()
        if let reason { provider.reportCall(with: id, endedAt: Date(), reason: reason) }
    }
}
