// The Engine is everything below the UI: the session (in Go, libneo), the
// identity, audio, talking detection and stats. A port of
// web/src/contracts/engine.ts, without the browser-only parts (worklet
// ports, WebCodecs screen sharing, canvases). FakeEngine is the scripted
// stand-in; Phase 2's LiveEngine is the real one. UI code depends on this
// protocol only.

import Foundation

public enum TransportPath: String, Equatable, Sendable, Codable {
    case quic, relay
}

public enum ConnectionStatus: Equatable, Sendable {
    case idle(error: ClientError?)
    case fetchingInfo(attempt: Int)
    case connecting(attempt: Int)
    case authenticating(attempt: Int)
    case syncing(attempt: Int)
    case connected(session: SessionID)
    /// Only after a first successful sync; retryAt is ms since the epoch.
    case reconnecting(attempt: Int, retryAt: Double, lastError: ClientError)

    public static let idle = ConnectionStatus.idle(error: nil)

    public enum Phase: String, Sendable {
        case idle
        case fetchingInfo = "fetching-info"
        case connecting, authenticating, syncing, connected, reconnecting
    }

    public var phase: Phase {
        switch self {
        case .idle: .idle
        case .fetchingInfo: .fetchingInfo
        case .connecting: .connecting
        case .authenticating: .authenticating
        case .syncing: .syncing
        case .connected: .connected
        case .reconnecting: .reconnecting
        }
    }

    /// Between connect() and the first sync (the join form shows a spinner).
    public var isJoining: Bool {
        switch self {
        case .fetchingInfo, .connecting, .authenticating, .syncing: true
        default: false
        }
    }

    /// The join form's line for a phase in progress (JoinScreen.tsx PHASE_LABEL).
    public var joiningLabel: String? {
        switch self {
        case .fetchingInfo: "Looking up the server…"
        case .connecting: "Connecting…"
        case .authenticating: "Signing in…"
        case .syncing: "Loading channels…"
        default: nil
        }
    }
}

public struct ConnectOptions: Equatable, Sendable {
    /// host:port of the server.
    public var address: String
    public var name: String
    public var password: String?
    /// Channel to rejoin after sync.
    public var lastChannel: ChannelID?
    /// One-time admin bootstrap token.
    public var adminToken: String?
    /// Account link code from another client.
    public var linkCode: String?
    /// Access tokens (#token groups).
    public var tokens: [String]
    /// Debug: dial only this path. Default: QUIC first, the relay as the fallback.
    public var transport: TransportPath?
    /// A TOFU pin (SHA-256 of the HTTPS certificate, hex) for this address.
    public var pinnedCert: String?

    public init(
        address: String, name: String, password: String? = nil, lastChannel: ChannelID? = nil,
        adminToken: String? = nil, linkCode: String? = nil, tokens: [String] = [], transport: TransportPath? = nil,
        pinnedCert: String? = nil
    ) {
        self.address = address
        self.name = name
        self.password = password
        self.lastChannel = lastChannel
        self.adminToken = adminToken
        self.linkCode = linkCode
        self.tokens = tokens
        self.transport = transport
        self.pinnedCert = pinnedCert
    }
}

public enum GateMode: String, Equatable, Sendable, Codable, CaseIterable {
    case vad, ptt
    case pttMute = "ptt-mute"
}

public struct GateConfig: Equatable, Sendable {
    public var mode: GateMode
    /// VAD open threshold, dBFS.
    public var thresholdDb: Double
    /// VAD hangover after the level drops, ms.
    public var releaseMs: Double
    /// 20 ms frames sent from before the gate opened.
    public var preRollFrames: Int
    public init(mode: GateMode = .vad, thresholdDb: Double = -45, releaseMs: Double = 500, preRollFrames: Int = 2) {
        self.mode = mode
        self.thresholdDb = thresholdDb
        self.releaseMs = releaseMs
        self.preRollFrames = preRollFrames
    }
}

/// How captured audio is processed before the gate.
public struct CaptureConfig: Equatable, Sendable {
    /// Automatic level and threshold from the engine's own analysis.
    public var auto: Bool
    /// Input gain, dB.
    public var gainDb: Double
    /// The input device ("" = default).
    public var device: String
    public init(auto: Bool = true, gainDb: Double = 0, device: String = "") {
        self.auto = auto
        self.gainDb = gainDb
        self.device = device
    }
}

public struct TransmitState: Equatable, Sendable {
    /// Push-to-talk key held.
    public var pttDown: Bool?
    /// Voice target: 0 normal, 1..30 VoiceTarget, 31 loopback.
    public var target: UInt32?
    public var selfMute: Bool?
    /// Implies selfMute.
    public var selfDeaf: Bool?
    public init(pttDown: Bool? = nil, target: UInt32? = nil, selfMute: Bool? = nil, selfDeaf: Bool? = nil) {
        self.pttDown = pttDown
        self.target = target
        self.selfMute = selfMute
        self.selfDeaf = selfDeaf
    }
}

public struct LocalUserSettings: Equatable, Sendable {
    /// Linear gain, 1 = unchanged.
    public var volume: Double?
    /// Locally muted (not sent to the server).
    public var muted: Bool?
    public init(volume: Double? = nil, muted: Bool? = nil) {
        self.volume = volume
        self.muted = muted
    }
}

public struct DeviceSettings: Equatable, Sendable {
    public var inputDeviceId: String
    public var outputDeviceId: String
    public var autoGain: Bool
    public var echoCancellation: Bool
    /// Everything you hear, scaled (1 = as is).
    public var outputVolume: Double
    /// The system's noise suppression (voice processing; settings noiseSuppression != off).
    public var noiseSuppression: Bool
    public init(inputDeviceId: String = "", outputDeviceId: String = "", autoGain: Bool = true, echoCancellation: Bool = true, outputVolume: Double = 1,
                noiseSuppression: Bool = true) {
        self.inputDeviceId = inputDeviceId
        self.outputDeviceId = outputDeviceId
        self.autoGain = autoGain
        self.echoCancellation = echoCancellation
        self.outputVolume = outputVolume
        self.noiseSuppression = noiseSuppression
    }
}

public struct PlayoutSettings: Equatable, Sendable {
    public var minMs: Double
    public var maxMs: Double
    public init(minMs: Double = 40, maxMs: Double = 300) {
        self.minMs = minMs
        self.maxMs = maxMs
    }
}

/// Why the microphone could not be opened.
public enum MicProblem: String, Equatable, Sendable {
    case denied
    case noDevice = "no-device"
    case inUse = "in-use"
    case other
}

public struct MicStatus: Equatable, Sendable {
    public enum State: String, Equatable, Sendable { case off, opening, open, failed }
    public var state: State
    public var problem: MicProblem?
    public var message: String?
    public init(state: State, problem: MicProblem? = nil, message: String? = nil) {
        self.state = state
        self.problem = problem
        self.message = message
    }
    public static let off = MicStatus(state: .off)
}

public struct IdentityInfo: Equatable, Sendable {
    /// Lowercase hex SHA-256 of the SPKI.
    public var fingerprint: String
    /// When the key pair was created (ms since epoch).
    public var created: Double
    public init(fingerprint: String, created: Double) {
        self.fingerprint = fingerprint
        self.created = created
    }
}

public struct SpeakerStats: Equatable, Sendable {
    public var framesDecoded: Int
    public var lost: Int
    public var late: Int
    public var concealedMs: Double
    public var bufferedMs: Double
    public var targetMs: Double
    public var underruns: Int
    public init(framesDecoded: Int = 0, lost: Int = 0, late: Int = 0, concealedMs: Double = 0, bufferedMs: Double = 0, targetMs: Double = 0, underruns: Int = 0) {
        self.framesDecoded = framesDecoded
        self.lost = lost
        self.late = late
        self.concealedMs = concealedMs
        self.bufferedMs = bufferedMs
        self.targetMs = targetMs
        self.underruns = underruns
    }
}

public struct EngineStats: Equatable, Sendable {
    public var transport: TransportPath
    /// On the relay: why not QUIC.
    public var fallbackReason: String?
    public var connected: Bool
    /// Control stream round trip, ms.
    public var rttMs: Double?
    /// Datagram round trip, ms.
    public var voiceRttMs: Double?
    public var datagramsSent: Int
    public var datagramsRecv: Int
    public var framesEncoded: Int
    public var gateOpen: Bool
    public var inputDb: Double
    /// Voice is using the fallback stream instead of datagrams.
    public var fallbackStream: Bool
    public var speakers: [SessionID: SpeakerStats]
    /// E2EE: peers whose keys were verified and failed.
    public var e2eePeersVerified: Int
    public var e2eePeersFailed: Int

    public init(
        transport: TransportPath = .quic, fallbackReason: String? = nil, connected: Bool = false, rttMs: Double? = nil,
        voiceRttMs: Double? = nil, datagramsSent: Int = 0, datagramsRecv: Int = 0, framesEncoded: Int = 0,
        gateOpen: Bool = false, inputDb: Double = -100, fallbackStream: Bool = false,
        speakers: [SessionID: SpeakerStats] = [:], e2eePeersVerified: Int = 0, e2eePeersFailed: Int = 0
    ) {
        self.transport = transport
        self.fallbackReason = fallbackReason
        self.connected = connected
        self.rttMs = rttMs
        self.voiceRttMs = voiceRttMs
        self.datagramsSent = datagramsSent
        self.datagramsRecv = datagramsRecv
        self.framesEncoded = framesEncoded
        self.gateOpen = gateOpen
        self.inputDb = inputDb
        self.fallbackStream = fallbackStream
        self.speakers = speakers
        self.e2eePeersVerified = e2eePeersVerified
        self.e2eePeersFailed = e2eePeersFailed
    }
}

/// The microphone level, about 20 times a second while capturing.
public struct LevelEvent: Equatable, Sendable {
    public var db: Double
    public var clip: Bool
    public var open: Bool
    public var thresholdDb: Double?
    public var gainDb: Double?
    public init(db: Double, clip: Bool = false, open: Bool, thresholdDb: Double? = nil, gainDb: Double? = nil) {
        self.db = db
        self.clip = clip
        self.open = open
        self.thresholdDb = thresholdDb
        self.gainDb = gainDb
    }
}

/// The server's certificate is not trusted and not pinned: the UI asks
/// (TOFU) and reconnects with ConnectOptions.pinnedCert on a yes.
public struct UntrustedCert: Equatable, Sendable, Identifiable {
    public var address: String
    /// SHA-256 of the DER certificate, hex.
    public var fingerprint: String
    /// A pin existed and the certificate changed.
    public var changedFrom: String?
    public var id: String { address + fingerprint }
    public init(address: String, fingerprint: String, changedFrom: String? = nil) {
        self.address = address
        self.fingerprint = fingerprint
        self.changedFrom = changedFrom
    }
}

public enum EngineEvent: Equatable, Sendable {
    case status(ConnectionStatus)
    case server(ServerEvent)
    /// Edge-triggered: a session started or stopped being heard.
    case talking(session: SessionID, on: Bool, context: VoiceContext)
    case level(LevelEvent)
    /// About once a second.
    case stats(EngineStats)
    /// Re-applying your state after a reconnect failed for one part.
    case restoreFailed(what: String, error: CommandError)
    case mic(MicStatus)
    /// TOFU: the attempt stopped on an untrusted certificate.
    case untrustedCert(UntrustedCert)
    /// Your own camera's state changed.
    case localCamera(LocalCameraState)
    /// The camera pipeline's stats, about once a second while connected.
    case cameraStats(CameraStats)
    /// The server refused to send us a camera we want (it is set aside until it changes).
    case cameraWatchRefused(session: SessionID, message: String)
}

/// A camera device as Settings lists it.
public struct CameraDeviceInfo: Equatable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// A subscription; cancel() (or dropping every reference) unsubscribes.
@MainActor
public final class EngineSubscription {
    private var cancelAction: (() -> Void)?
    public init(_ cancel: @escaping () -> Void) { cancelAction = cancel }
    public func cancel() {
        cancelAction?()
        cancelAction = nil
    }
    isolated deinit { cancelAction?() }
}

@MainActor
public protocol Engine: AnyObject {
    /// Start connecting (no-op if already connecting/connected). Progress arrives as .status.
    func connect(_ options: ConnectOptions)
    /// Close the session and stop reconnecting.
    func disconnect()
    /// Skip the backoff wait while reconnecting.
    func retryNow()
    /// Send a request; never throws.
    func send(_ command: ClientCommand) async -> CommandResult

    func setGate(_ config: GateConfig)
    func setCapture(_ config: CaptureConfig)
    func setTransmit(_ state: TransmitState)
    func setLocal(_ session: SessionID, _ settings: LocalUserSettings)
    func setDevices(_ devices: DeviceSettings)
    func setPlayout(_ settings: PlayoutSettings)

    /// The microphone's state (the last .mic event).
    var micStatus: MicStatus { get }
    func retryMic()

    /// This client's identity (Phase 2: the Keychain key).
    func identity() async -> IdentityInfo?

    /// Current status (the last .status event).
    var status: ConnectionStatus { get }
    /// Subscribe to every event, in order, on the main actor.
    func subscribe(_ handler: @escaping @MainActor (EngineEvent) -> Void) -> EngineSubscription
    /// Tear everything down; the engine is unusable afterwards.
    func dispose()

    // Camera video (docs/protocol.md section 12; NeoKit/Camera)

    /// What this client can do with cameras.
    var cameraSupport: CameraSupport { get }
    /// Your camera (the last .localCamera event).
    var localCamera: LocalCameraState { get }
    /// The cameras present now, for Settings.
    func cameraDevices() -> [CameraDeviceInfo]
    /// Turn your camera on: open the device, then CameraStart. Resolves when
    /// the server took it (localCamera live) or with why not (localCamera idle
    /// with the error).
    func startCamera(_ request: CameraStartRequest) async -> CommandResult
    /// Turn your camera off (also cancelling a start); releases the device.
    func stopCamera()
    /// Change the send preset of a live camera (it restarts at the top of the new ladder).
    func setCameraQuality(_ quality: CameraQuality) async -> CommandResult
    /// Switch a live camera to another device ("" = the default).
    func setCameraDevice(_ device: String) async -> CommandResult
    /// The whole wanted set (replaces the last one); the engine re-sends it after each reconnect.
    func setCameraWatch(_ wants: [CameraWant])
    /// Where camera pictures go (nil: nowhere).
    func setCameraSink(_ sink: (any CameraFrameSink)?)
}

/// Fan-out of events to subscribers, for engine implementations.
@MainActor
public final class EngineEventHub {
    private var handlers: [Int: @MainActor (EngineEvent) -> Void] = [:]
    private var next = 0

    public init() {}

    public func subscribe(_ handler: @escaping @MainActor (EngineEvent) -> Void) -> EngineSubscription {
        let id = next
        next += 1
        handlers[id] = handler
        return EngineSubscription { [weak self] in self?.handlers[id] = nil }
    }

    public func emit(_ event: EngineEvent) {
        for key in handlers.keys.sorted() { handlers[key]?(event) }
    }

    public func removeAll() { handlers.removeAll() }
}
