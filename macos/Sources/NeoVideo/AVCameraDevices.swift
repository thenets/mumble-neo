// The cameras through AVFoundation. On the Mac: the video devices (built-in,
// external, Continuity, Desk View). On the iPhone: the front and back
// cameras (the front one by default), turned upright (see "Rotation"
// below). Both: the permission (NSCameraUsageDescription in Info.plist;
// asked the first time a camera is opened), and a capture session per open
// camera that delivers NV12 (420v) sample buffers on its own queue. The
// session is stopped and torn down on every end path (stop(), the device
// going away, the session failing, and on the iPhone the session being
// interrupted).
//
// Rotation (iOS only; a Mac's camera is always upright): the capture is
// turned upright with AVCaptureDevice.RotationCoordinator's horizon-level
// angle. The size handed to the core is fixed for the life of an open
// camera (the core plans its layers from it and the encoders are made for
// it), so the orientation is chosen when the camera opens: held upright,
// the phone sends portrait (720x1280); held sideways, landscape. Later
// turns that keep that shape (upside down, the other landscape side) are
// followed; a turn to the other shape is not, and the picture stays as it
// was until the camera is turned off and on again.
//
// Never run on a developer's Mac for testing (docs/macos.md): the VM suite
// uses SyntheticCameraDevices, and the VM has no camera.

@preconcurrency import AVFoundation
import CoreMedia
import Foundation
import NeoKit

public struct AVCameraDevices: CameraDevices {
    public init() {}

    static func discovery() -> AVCaptureDevice.DiscoverySession {
        #if os(iOS)
        // The two built-in cameras ("Front Camera", "Back Camera"), plus a
        // USB camera where the device takes one.
        let types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera, .external]
        #else
        let types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera, .external, .continuityCamera, .deskViewCamera]
        #endif
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified)
    }

    public func list() -> [CameraDeviceInfo] {
        let devices = Self.discovery().devices
        #if os(iOS)
        // The front camera first: the one a call uses.
        let ordered = devices.filter { $0.position == .front } + devices.filter { $0.position != .front }
        return ordered.map { CameraDeviceInfo(id: $0.uniqueID, name: $0.localizedName) }
        #else
        return devices.map { CameraDeviceInfo(id: $0.uniqueID, name: $0.localizedName) }
        #endif
    }

    /// The camera "" opens: the front camera on the iPhone, the system default on the Mac.
    static func defaultDevice() -> AVCaptureDevice? {
        #if os(iOS)
        AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
            ?? AVCaptureDevice.default(for: .video) ?? discovery().devices.first
        #else
        AVCaptureDevice.default(for: .video) ?? discovery().devices.first
        #endif
    }

    /// Where the user turns camera access back on.
    static var settingsPath: String {
        #if os(iOS)
        "Settings > Privacy & Security > Camera"
        #else
        "System Settings > Privacy & Security > Camera"
        #endif
    }

    public func open(_ deviceId: String, width: Int, height: Int, fps: Int) async throws -> CameraSource {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: break
        case .notDetermined:
            let ok = await AVCaptureDevice.requestAccess(for: .video)
            if !ok { throw CameraError("Camera access was denied. Allow it in \(Self.settingsPath).") }
        case .denied, .restricted:
            throw CameraError("Camera access is off for Mumble Neo. Allow it in \(Self.settingsPath).")
        @unknown default:
            throw CameraError("Camera access is not allowed.")
        }
        let device: AVCaptureDevice? =
            deviceId.isEmpty ? Self.defaultDevice() : AVCaptureDevice(uniqueID: deviceId)
        guard let device else { throw CameraError(deviceId.isEmpty ? "No camera is connected." : "That camera is not connected.") }
        return try AVCameraSource(device: device, width: width, height: height, fps: fps)
    }
}

/// One open camera: a capture session with a video data output.
public final class AVCameraSource: NSObject, CameraSource, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    public let deviceId: String
    public private(set) var width: Int
    public private(set) var height: Int
    public private(set) var fps: Int
    private let device: AVCaptureDevice
    private let session = AVCaptureSession()
    private let output = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "neo-camera-capture", qos: .userInteractive)
    private let lock = NSLock()
    private var handler: CameraFrameHandler?
    private var observers: [NSObjectProtocol] = []
    private var stopped = false
    #if os(iOS)
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var rotationObservation: NSKeyValueObservation?
    /// The angle chosen at open (0, 90, 180 or 270): fixes portrait or landscape.
    private var openAngle: CGFloat = 0
    #endif

    init(device: AVCaptureDevice, width: Int, height: Int, fps: Int) throws {
        self.device = device
        deviceId = device.uniqueID
        self.width = width
        self.height = height
        self.fps = fps
        super.init()
        let format = Self.bestFormat(device, width: width, height: height, fps: fps)
        let input: AVCaptureDeviceInput
        do {
            input = try AVCaptureDeviceInput(device: device)
        } catch {
            throw CameraError("The camera could not be opened (\(error.localizedDescription)). Another app may be using it.")
        }
        session.beginConfiguration()
        guard session.canAddInput(input) else {
            session.commitConfiguration()
            throw CameraError("The camera is in use by another app.")
        }
        session.addInput(input)
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        guard session.canAddOutput(output) else {
            session.commitConfiguration()
            throw CameraError("The camera cannot deliver video.")
        }
        session.addOutput(output)
        if let format, (try? device.lockForConfiguration()) != nil {
            device.activeFormat = format.format
            let rate = Double(min(fps, Int(format.maxFps.rounded(.down))))
            if rate > 0 {
                let d = CMTime(value: 1, timescale: CMTimeScale(rate))
                device.activeVideoMinFrameDuration = d
                device.activeVideoMaxFrameDuration = d
                self.fps = Int(rate)
            }
            device.unlockForConfiguration()
            let dims = CMVideoFormatDescriptionGetDimensions(format.format.formatDescription)
            self.width = Int(dims.width)
            self.height = Int(dims.height)
        }
        #if os(iOS)
        setUpRotation()
        #endif
        session.commitConfiguration()
    }

    #if os(iOS)
    /// Turn the capture upright for how the phone is held now, and follow
    /// later turns that keep the shape (the header's "Rotation").
    private func setUpRotation() {
        let coordinator = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil)
        rotation = coordinator
        let angle = CameraRotation.rightAngle(coordinator.videoRotationAngleForHorizonLevelCapture)
        guard let connection = output.connection(with: .video), connection.isVideoRotationAngleSupported(angle) else { return }
        connection.videoRotationAngle = angle
        openAngle = angle
        if CameraRotation.swapsSides(angle) { swap(&width, &height) }
        rotationObservation = coordinator.observe(\.videoRotationAngleForHorizonLevelCapture, options: [.new]) { [weak self] c, _ in
            self?.rotated(CameraRotation.rightAngle(c.videoRotationAngleForHorizonLevelCapture))
        }
    }

    private func rotated(_ angle: CGFloat) {
        lock.lock()
        let ok = !stopped && CameraRotation.sameShape(angle, openAngle)
        lock.unlock()
        guard ok else { return }
        queue.async { [output] in
            if let c = output.connection(with: .video), c.isVideoRotationAngleSupported(angle), c.videoRotationAngle != angle {
                c.videoRotationAngle = angle
            }
        }
    }
    #endif

    /// The format closest to the asked size (not smaller when one is big enough) that reaches fps.
    static func bestFormat(_ device: AVCaptureDevice, width: Int, height: Int, fps: Int) -> (format: AVCaptureDevice.Format, maxFps: Double)? {
        var best: (format: AVCaptureDevice.Format, maxFps: Double, score: Double)?
        for f in device.formats {
            let d = CMVideoFormatDescriptionGetDimensions(f.formatDescription)
            let maxFps = f.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 0
            let area = Double(d.width) * Double(d.height)
            let want = Double(width * height)
            var score = abs(area - want) / want
            if area < want { score += 1 }
            if maxFps + 0.5 < Double(fps) { score += 2 }
            if best == nil || score < best!.score { best = (f, maxFps, score) }
        }
        return best.map { ($0.format, $0.maxFps) }
    }

    public func start(_ handler: CameraFrameHandler) {
        lock.lock()
        self.handler = handler
        lock.unlock()
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: device, queue: nil) { [weak self] _ in
            self?.lost("The camera was disconnected.")
        })
        observers.append(nc.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { [weak self] n in
            let e = n.userInfo?[AVCaptureSessionErrorKey] as? Error
            self?.lost("The camera stopped (\(e?.localizedDescription ?? "unknown error")).")
        })
        #if os(iOS)
        // The system took the camera away (the app went to the background,
        // a call, another app, the device too hot): the camera turns off
        // with the reason, as when it is unplugged. If the owner keeps it
        // open anyway, it runs again when the interruption ends.
        observers.append(nc.addObserver(forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: nil) { [weak self] n in
            let raw = (n.userInfo?[AVCaptureSessionInterruptionReasonKey] as? NSNumber)?.intValue
            self?.lost(CameraRotation.interruptionMessage(raw.flatMap(AVCaptureSession.InterruptionReason.init(rawValue:))))
        })
        observers.append(nc.addObserver(forName: AVCaptureSession.interruptionEndedNotification, object: session, queue: nil) { [weak self] _ in
            self?.resumeAfterInterruption()
        })
        #endif
        queue.async { [session] in session.startRunning() }
    }

    #if os(iOS)
    private func resumeAfterInterruption() {
        lock.lock()
        let open = !stopped
        lock.unlock()
        guard open else { return }
        queue.async { [session] in if !session.isRunning { session.startRunning() } }
    }
    #endif

    private func lost(_ message: String) {
        lock.lock()
        let h = stopped ? nil : handler
        lock.unlock()
        h?.onCameraLost(message)
    }

    public func stop() {
        lock.lock()
        if stopped {
            lock.unlock()
            return
        }
        stopped = true
        handler = nil
        lock.unlock()
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        #if os(iOS)
        rotationObservation?.invalidate()
        rotationObservation = nil
        rotation = nil
        #endif
        output.setSampleBufferDelegate(nil, queue: nil)
        // Wait for a frame in flight, then release the device.
        queue.sync {}
        session.stopRunning()
        for i in session.inputs { session.removeInput(i) }
        for o in session.outputs { session.removeOutput(o) }
    }

    deinit { stop() }

    public func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        lock.lock()
        let h = handler
        lock.unlock()
        guard let h, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        guard CVPixelBufferGetPlaneCount(pb) == 2, let y = CVPixelBufferGetBaseAddressOfPlane(pb, 0),
            let uv = CVPixelBufferGetBaseAddressOfPlane(pb, 1)
        else { return }
        let w = CVPixelBufferGetWidth(pb), hgt = CVPixelBufferGetHeight(pb)
        h.onCameraFrame(RawCameraFrame(
            format: .nv12, width: w, height: hgt, y: y.assumingMemoryBound(to: UInt8.self), strideY: CVPixelBufferGetBytesPerRowOfPlane(pb, 0),
            u: uv.assumingMemoryBound(to: UInt8.self), strideU: CVPixelBufferGetBytesPerRowOfPlane(pb, 1), v: nil, strideV: 0,
            captureMonoNs: MonoClock.nowNs))
    }
}

/// The arithmetic of the iPhone's rotation policy (the header's
/// "Rotation"), platform-neutral so it is tested on both.
enum CameraRotation {
    /// The nearest of 0, 90, 180, 270.
    static func rightAngle(_ a: CGFloat) -> CGFloat {
        guard a.isFinite else { return 0 }
        let m = ((a / 90).rounded() * 90).truncatingRemainder(dividingBy: 360)
        return m < 0 ? m + 360 : m
    }

    /// A quarter turn: the picture's width and height trade places.
    static func swapsSides(_ angle: CGFloat) -> Bool { Int(rightAngle(angle)) % 180 == 90 }

    /// Both portrait or both landscape: the size handed to the encoder stays.
    static func sameShape(_ a: CGFloat, _ b: CGFloat) -> Bool { swapsSides(a) == swapsSides(b) }

    #if os(iOS)
    static func interruptionMessage(_ reason: AVCaptureSession.InterruptionReason?) -> String {
        switch reason {
        case .videoDeviceNotAvailableInBackground: "The camera turned off because Mumble Neo went to the background."
        case .audioDeviceInUseByAnotherClient, .videoDeviceInUseByAnotherClient: "The camera turned off because another app is using it."
        case .videoDeviceNotAvailableWithMultipleForegroundApps: "The camera turned off because another app is on screen."
        case .videoDeviceNotAvailableDueToSystemPressure: "The camera turned off because the iPhone is too hot."
        default: "The camera was interrupted."
        }
    }
    #endif
}
