// Camera video as the app sees it (docs/protocol.md section 12), a port of
// web/src/state/camera.ts and the camera parts of web/src/contracts/engine.ts
// (the .NET clients' Neo.Core/Camera/Camera.cs is the same shape):
//
//   - CameraQuality: the presets, as the sender's cap ("Camera quality") and
//     the viewer's ("Incoming video quality");
//   - LocalCameraState: your own camera, as the engine runs it;
//   - CameraWant: one camera the UI wants received, with its viewer preset
//     and the size of the tile it is drawn in (libneo works out the Auto cap
//     from the tile and the camera's shape, docs/libneo.md "Watching");
//   - CameraSelectors: the pure selectors (who has a camera in your channel,
//     what the grid shows, the wanted set, why you cannot turn yours on).
//
// Who has a camera on is roster state (User.camera). Your own camera is live
// in the UI only when the engine and the server agree (LocalCameraState.live
// and your User.camera), as on the web.

import Foundation

/// A camera quality preset (libneo.v1.CameraQuality; the index is the wire number).
public enum CameraQuality: String, Equatable, Hashable, Sendable, CaseIterable, Codable {
    case auto, high, mid, low
    case veryLow = "verylow"

    /// libneo.v1.CameraQuality's number.
    public var wire: Int { Self.allCases.firstIndex(of: self)! }

    /// The menu label (web cameraLabels.ts).
    public var label: String {
        switch self {
        case .auto: "Auto"
        case .high: "High"
        case .mid: "Mid"
        case .low: "Low"
        case .veryLow: "Very low"
        }
    }

    /// What the preset sends, for the camera menu and Settings.
    public var sendDescription: String {
        switch self {
        case .auto: "Up to 720p at 30 fps, adapting to your connection"
        case .high: "Up to 720p at 30 fps"
        case .mid: "Up to 540p at 30 fps, 1 Mbit/s"
        case .low: "Up to 360p at 30 fps, 500 kbit/s"
        case .veryLow: "180p at 15 fps, 150 kbit/s"
        }
    }

    /// What the preset receives of each camera.
    public var viewDescription: String {
        switch self {
        case .auto: "Sized to each tile, adapting to your connection"
        case .high: "The best each camera sends"
        case .mid: "Up to 540p at 30 fps"
        case .low: "Up to 360p at 15 fps"
        case .veryLow: "Up to 180p at 8 fps"
        }
    }

    /// The capture to ask the device for (docs/protocol.md section 12, Send
    /// quality presets): 1280x720 at 30 fps for Auto and High down to 640x360
    /// at 15 fps for Very low (libneo scales down from there).
    public var capture: (width: Int, height: Int, fps: Int) {
        switch self {
        case .mid: (960, 540, 30)
        case .low: (640, 360, 30)
        case .veryLow: (640, 360, 15)
        default: (1280, 720, 30)
        }
    }
}

/// What this client can do with cameras.
public struct CameraSupport: Equatable, Sendable {
    /// Has a camera device and a VP9 encoder: may turn the camera on.
    public var encode: Bool
    /// Has a VP9 decoder: sees other people's cameras.
    public var decode: Bool
    /// Why encode or decode is false, for a tooltip.
    public var reason: String?
    public init(encode: Bool, decode: Bool, reason: String? = nil) {
        self.encode = encode
        self.decode = decode
        self.reason = reason
    }
    public static let none = CameraSupport(encode: false, decode: false, reason: "Camera video is not available in this build")
}

/// Your own camera as the engine runs it (web LocalCameraState).
public enum LocalCameraState: Equatable, Sendable {
    /// Off; the error says why it ended or could not start (nil: by choice).
    case idle(error: String?)
    /// Opening the device, or waiting for CameraStarted (also while restarting after a reconnect).
    case starting
    /// Sending: the declared size and frame rate of the step being sent.
    case live(shareId: UInt32, width: UInt32, height: UInt32, framerate: UInt32, quality: CameraQuality, device: String)

    public static let off = LocalCameraState.idle(error: nil)

    public enum Phase: String, Sendable { case idle, starting, live }

    public var phase: Phase {
        switch self {
        case .idle: .idle
        case .starting: .starting
        case .live: .live
        }
    }

    public var isIdle: Bool { phase == .idle }
}

/// Turning your camera on: the device ("" = the default) and the send preset.
public struct CameraStartRequest: Equatable, Sendable {
    public var device: String
    public var quality: CameraQuality
    public init(device: String = "", quality: CameraQuality = .auto) {
        self.device = device
        self.quality = quality
    }
}

/// One camera the UI wants received (libneo.v1.CameraWant): the viewer preset
/// and the tile it is drawn in, in device pixels (0 x 0: not measured yet).
public struct CameraWant: Equatable, Hashable, Sendable {
    public var session: SessionID
    public var quality: CameraQuality
    public var tileWidth: UInt32
    public var tileHeight: UInt32
    public init(session: SessionID, quality: CameraQuality, tileWidth: UInt32 = 0, tileHeight: UInt32 = 0) {
        self.session = session
        self.quality = quality
        self.tileWidth = tileWidth
        self.tileHeight = tileHeight
    }
}

/// A camera tile's report: in view or not, and its size in points at a scale.
public struct CameraTile: Equatable, Sendable {
    public var visible: Bool
    public var width: Double
    public var height: Double
    public var scale: Double
    public init(visible: Bool, width: Double, height: Double, scale: Double = 1) {
        self.visible = visible
        self.width = width
        self.height = height
        self.scale = scale
    }

    /// The tile in device pixels.
    public var devicePixels: (width: UInt32, height: UInt32) {
        guard width > 0, height > 0, width.isFinite, height.isFinite else { return (0, 0) }
        let s = max(scale, 0.1)
        return (UInt32(min(65535, (width * s).rounded())), UInt32(min(65535, (height * s).rounded())))
    }
}

/// Your camera as the voice dock shows it (web OwnCamera).
public enum OwnCamera: Equatable, Sendable {
    case idle
    case starting
    case live(width: UInt32, height: UInt32, framerate: UInt32)
}

/// Our camera's send side, from libneo's stats (camera_send).
public struct CameraSendStats: Equatable, Sendable {
    public var shareId: UInt32
    public var step: UInt32
    public var steps: UInt32
    public var fps: Double
    public var targetFps: UInt32
    public var bitrate: UInt32
    public var layers: [CameraLayerStats]
    public init(shareId: UInt32, step: UInt32, steps: UInt32, fps: Double, targetFps: UInt32, bitrate: UInt32, layers: [CameraLayerStats]) {
        self.shareId = shareId
        self.step = step
        self.steps = steps
        self.fps = fps
        self.targetFps = targetFps
        self.bitrate = bitrate
        self.layers = layers
    }
}

/// One layer we send.
public struct CameraLayerStats: Equatable, Sendable {
    public var width: UInt32
    public var height: UInt32
    public var fps: Double
    public var bitrate: UInt32
    public var paused: Bool
    public var keyframes: UInt32
    public var framesEncoded: UInt32
    public var encodeMs: Double
    public init(width: UInt32, height: UInt32, fps: Double, bitrate: UInt32, paused: Bool, keyframes: UInt32, framesEncoded: UInt32, encodeMs: Double) {
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrate = bitrate
        self.paused = paused
        self.keyframes = keyframes
        self.framesEncoded = framesEncoded
        self.encodeMs = encodeMs
    }
}

/// One camera we watch, from libneo's stats (camera_view).
public struct CameraViewStats: Equatable, Sendable {
    public var session: SessionID
    public var shareId: UInt32
    public var layer: Int32
    public var width: UInt32
    public var height: UInt32
    public var fps: Double
    public var bitrate: UInt32
    public var frames: UInt32
    public var dropped: UInt32
    public var resets: UInt32
    public init(session: SessionID, shareId: UInt32, layer: Int32, width: UInt32, height: UInt32, fps: Double, bitrate: UInt32, frames: UInt32, dropped: UInt32, resets: UInt32) {
        self.session = session
        self.shareId = shareId
        self.layer = layer
        self.width = width
        self.height = height
        self.fps = fps
        self.bitrate = bitrate
        self.frames = frames
        self.dropped = dropped
        self.resets = resets
    }
}

/// The camera pipeline's stats, about once a second while connected.
public struct CameraStats: Equatable, Sendable {
    public var outgoing: CameraSendStats?
    public var incoming: [SessionID: CameraViewStats]
    public init(outgoing: CameraSendStats? = nil, incoming: [SessionID: CameraViewStats] = [:]) {
        self.outgoing = outgoing
        self.incoming = incoming
    }
}

/// What the wanted set depends on besides the roster.
public struct CameraWantedInputs: Sendable {
    public var autoShow: Bool
    public var shown: Set<SessionID>
    public var tiles: [SessionID: CameraTile]
    public var viewQuality: CameraQuality
    public var hidden: Bool
    public var decode: Bool
    public init(autoShow: Bool, shown: Set<SessionID>, tiles: [SessionID: CameraTile], viewQuality: CameraQuality, hidden: Bool, decode: Bool) {
        self.autoShow = autoShow
        self.shown = shown
        self.tiles = tiles
        self.viewQuality = viewQuality
        self.hidden = hidden
        self.decode = decode
    }
}

/// The selectors of web state/camera.ts.
public enum CameraSelectors {
    /// Changes to the wanted set reach the engine after this long without another.
    public static let watchDebounceMs: Double = 250
    /// The window hidden this long stops receiving cameras (they come back when it shows again).
    public static let hiddenStopMs: Double = 10_000
    /// libneo's NEO_CAMERA_MAX_WATCHED.
    public static let maxWatched = 25

    /// Live only when the engine and the server agree.
    public static func own(_ local: LocalCameraState, _ me: User?) -> OwnCamera {
        switch local {
        case .idle: return .idle
        case let .live(_, w, h, fps, _, _) where me?.camera != nil: return .live(width: w, height: h, framerate: fps)
        default: return .starting
        }
    }

    /// Why you cannot turn your camera on right now, or nil when you can.
    public static func blocker(_ s: AppState, _ support: CameraSupport?) -> String? {
        guard let me = s.selfUser, case .connected = s.status else { return "Not connected" }
        if s.config?.camera.enabled != true { return "Cameras are turned off on this server" }
        guard let support else { return "Checking whether this \(ClientIdentity.device()) can send video…" }
        if !support.encode { return support.reason ?? "This \(ClientIdentity.device()) cannot send camera video" }
        if !Reducer.can(s, me.channel, Perm.camera) { return "You do not have permission to share your camera in this channel" }
        return nil
    }

    /// The other users of your channel with their camera on, by name.
    public static func channelCameras(_ s: AppState) -> [User] {
        guard let me = s.selfUser else { return [] }
        return s.users.values
            .filter { $0.session != me.session && $0.channel == me.channel && $0.camera != nil }
            .sorted { a, b in
                let c = a.name.localizedStandardCompare(b.name)
                return c == .orderedSame ? a.session < b.session : c == .orderedAscending
            }
    }

    /// The cameras the grid shows: all of your channel's, or only the ones you chose when they do not show by themselves.
    public static func gridCameras(_ s: AppState, autoShow: Bool, shown: Set<SessionID>) -> [User] {
        let all = channelCameras(s)
        return autoShow ? all : all.filter { shown.contains($0.session) }
    }

    /// The cameras to receive and their wants: the grid's cameras whose tile
    /// is in view (an unreported tile counts as in view, unmeasured), none
    /// while the window has been hidden for a while or this client cannot
    /// decode, at most maxWatched.
    public static func wanted(_ s: AppState, _ o: CameraWantedInputs) -> [CameraWant] {
        guard !o.hidden, o.decode, case .connected = s.status else { return [] }
        var out: [CameraWant] = []
        for u in gridCameras(s, autoShow: o.autoShow, shown: o.shown) {
            let tile = o.tiles[u.session]
            if let tile, !tile.visible { continue }
            let px: (width: UInt32, height: UInt32) = tile?.devicePixels ?? (0, 0)
            out.append(CameraWant(session: u.session, quality: o.viewQuality, tileWidth: px.width, tileHeight: px.height))
            if out.count == maxWatched { break }
        }
        return out
    }

    /// Why the camera of a user can't be shown, as the camera badge's tooltip.
    public static func describe(_ cam: CameraInfo) -> String {
        "Camera on (\(min(cam.width, cam.height))p, \(cam.framerate) fps)"
    }
}
