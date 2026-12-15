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
    @Published private(set) var roster = WatchRoster()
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
    private let audio = WatchAudio()
    private let widget = WatchWidgetPublisher()
    private var id: UUID?
    private var server: WatchServerConfiguration?
    private var code: String?
    private var password = ""
    private var client: WatchClient?
    private var reader: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var savedChannel: UInt32?
    private var muted = false
    private var deaf = false
    private var callConnected = false
    var me: WatchRoster.Member? { session.flatMap { roster.users[$0] } }

    override init() {
        super.init()
        provider.setDelegate(self, queue: .main)
    }

    func start(_ server: WatchServerConfiguration, linking: Bool, password: String) {
        guard !running else { return }
        let id = UUID()
        self.id = id
        self.server = server
        self.password = password
        running = true
        status = linking ? "Approve on iPhone" : "Starting call…"
        Task {
            do {
                guard await AVAudioApplication.requestRecordPermission() else {
                    finish(id, "Allow microphone access in Settings to talk.")
                    return
                }
                guard self.id == id else { return }
                if linking {
                    let code = try await Self.requestLink(server)
                    guard self.id == id else { return }
                    self.code = code
                }
                guard self.id == id else { return }
                let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: server.address))
                try await controller.request(CXTransaction(action: action))
            } catch {
                let detail = error as NSError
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
            try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat)
            provider.reportOutgoingCall(with: id, startedConnectingAt: Date())
            action.fulfill()
            status = "Connecting…"
            timer = Task {
                try? await Task.sleep(for: .seconds(35))
                if !Task.isCancelled { finish(id, "Connection timed out.") }
            }
        } catch {
            action.fail()
            finish(id, error.localizedDescription)
        }
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        guard let id, let server else { return }
        do {
            if client == nil {
                let connection = try WatchClient(server: server, linkCode: code, password: password)
                client = connection
                code = nil
                password = ""
                reader = Task { [weak self, events = connection.events] in
                    for await event in events {
                        guard let self, self.id == id, !Task.isCancelled else { return }
                        self.consume(event, id: id)
                    }
                }
            }
            try audio.start { [weak client] data, seq in
                _ = client?.send(data, sequence: seq)
            }
            audioActive = true
            publishWidget()
        } catch { finish(id, error.localizedDescription) }
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        talk(false)
        audioActive = false
        audio.stop()
        publishWidget()
    }

    private func consume(_ event: WatchEvent, id: UUID) {
        switch event {
        case .status(let value):
            switch value.phase {
            case .connected:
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
                if let savedChannel, roster.channels[savedChannel] != nil {
                    send(channel: savedChannel, muted: muted, deaf: deaf)
                } else if muted || deaf {
                    send(muted: muted, deaf: deaf)
                }
                publishWidget()
            case .reconnecting:
                talk(false)
                session = nil
                roster = WatchRoster()
                lastSpoke.removeAll()
                speaking.removeAll()
                status = "Reconnecting…"
                widget.clear()
            case .failed: finish(id, value.error.isEmpty ? "Connection failed." : value.error)
            default: break
            }
        case .message(let message):
            roster.apply(message)
            if let me {
                savedChannel = me.channel
                muted = me.muted
                deaf = me.deaf
                if muted || deaf { talk(false) }
            }
            if case .reject(let error) = message.msg { status = error.message }
            publishWidget()
        case let .voice(sender, seq, opus):
            guard !deaf, session != nil, audioActive else { return }
            audio.play(sender: sender, seq: seq, opus: opus)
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
        audio.setTransmitting(active)
        publishWidget()
    }

    func join(_ channel: UInt32) { talk(false); send(channel: channel) }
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
        if let id { finish(id, "Call ended.", reason: nil) }
    }

    private func finish(_ id: UUID, _ message: String, reason: CXCallEndedReason? = .failed) {
        guard self.id == id else { return }
        self.id = nil
        talk(false)
        timer?.cancel()
        reader?.cancel()
        audio.stop()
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
        running = false
        status = message
        widget.clear()
        if let reason { provider.reportCall(with: id, endedAt: Date(), reason: reason) }
    }
}
