// The Mac's cameras through AVFoundation: the video devices (built-in,
// external, Continuity), the permission (NSCameraUsageDescription in
// Info.plist; asked the first time a camera is opened), and a capture
// session per open camera that delivers NV12 (420v) sample buffers on its
// own queue. The session is stopped and torn down on every end path
// (stop(), the device going away, the session failing).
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
        AVCaptureDevice.DiscoverySession(
            deviceTypes: [.builtInWideAngleCamera, .external, .continuityCamera, .deskViewCamera], mediaType: .video, position: .unspecified)
    }

    public func list() -> [CameraDeviceInfo] {
        Self.discovery().devices.map { CameraDeviceInfo(id: $0.uniqueID, name: $0.localizedName) }
    }

    public func open(_ deviceId: String, width: Int, height: Int, fps: Int) async throws -> CameraSource {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: break
        case .notDetermined:
            let ok = await AVCaptureDevice.requestAccess(for: .video)
            if !ok { throw CameraError("Camera access was denied. Allow it in System Settings > Privacy & Security > Camera.") }
        case .denied, .restricted:
            throw CameraError("Camera access is off for Mumble Neo. Allow it in System Settings > Privacy & Security > Camera.")
        @unknown default:
            throw CameraError("Camera access is not allowed.")
        }
        let device: AVCaptureDevice? =
            deviceId.isEmpty ? (AVCaptureDevice.default(for: .video) ?? Self.discovery().devices.first) : AVCaptureDevice(uniqueID: deviceId)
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
        session.commitConfiguration()
    }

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
        queue.async { [session] in session.startRunning() }
    }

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
