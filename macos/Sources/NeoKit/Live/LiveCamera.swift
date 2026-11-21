// The camera side of the live engine, as LiveAudio is its audio side: the
// device, the VP9 encoders and decoders, and the frames between them and
// libneo. LiveEngine drives the protocol half (CameraStart / CameraStop /
// the wanted set / CAMERA events); a LiveCamera does the media half.
// NeoVideo's CameraBridge is the real one (AVFoundation or the synthetic
// source, libvpx, the send loop on neo_camera_frame / neo_camera_submit,
// one decoder per watched sender); NoLiveCamera is a build without one.
// The .NET clients' Neo.Core/Live/LiveCamera.cs is the same seam.

import Foundation

/// The capture a camera device opened: its size (in its orientation) and frame rate.
public struct CameraCapture: Equatable, Sendable {
    public var width: Int
    public var height: Int
    public var fps: Int
    public var device: String
    public init(width: Int, height: Int, fps: Int, device: String = "") {
        self.width = width
        self.height = height
        self.fps = fps
        self.device = device
    }
}

/// A camera could not be opened or run; the message is for the user.
public struct CameraError: Error, Equatable, Sendable, CustomStringConvertible {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
}

@MainActor
public protocol LiveCamera: AnyObject {
    /// What the device and codec side can do (without camera-v1 from the core, the engine says none).
    var support: CameraSupport { get }
    /// The encoder's temporal layers (3: VP9 L1T3, 1: one layer), for CameraStartOptions.
    var temporalLayers: Int { get }
    /// The cameras present now.
    func devices() -> [CameraDeviceInfo]
    /// Open a device ("" = the default; while one is open, switch to it) at
    /// the preset's capture, and start feeding the core's send loop. Throws
    /// CameraError with a message for the user.
    func open(device: String, quality: CameraQuality) async throws -> CameraCapture
    /// Release the device and the encoders (every CAMERA stopped, and on a stop). Idempotent.
    func close()
    /// A watched camera's viewer started or changed (ended false), or ended: set up or free its decoder.
    func viewer(_ session: SessionID, ended: Bool)
    /// Every viewer ends (the connection is gone without viewer events).
    func resetViewers()
    /// Where the pictures go: decoded cameras and the local preview.
    func setSink(_ sink: (any CameraFrameSink)?)
    /// The device stopped by itself (unplugged, taken by another app); called on the main actor.
    var onLost: (@MainActor (String) -> Void)? { get set }
}

/// A build without camera video.
@MainActor
public final class NoLiveCamera: LiveCamera {
    public init() {}
    public var support: CameraSupport { .none }
    public var temporalLayers: Int { 1 }
    public func devices() -> [CameraDeviceInfo] { [] }
    public func open(device: String, quality: CameraQuality) async throws -> CameraCapture {
        throw CameraError("Camera video is not available in this build.")
    }
    public func close() {}
    public func viewer(_ session: SessionID, ended: Bool) {}
    public func resetViewers() {}
    public func setSink(_ sink: (any CameraFrameSink)?) {}
    public var onLost: (@MainActor (String) -> Void)?
}
