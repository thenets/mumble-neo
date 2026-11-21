import Foundation
import NeoProto
import Synchronization
import Testing

@testable import NeoKit
@testable import NeoVideo

// The media side of camera video on the host (no camera, no network):
// libvpx round trips through neo_vpx, the pixel helpers, the send loop and
// the viewers over a scripted core, and the bridge with the synthetic camera.

private func pattern(_ w: Int, _ h: Int, tick: Int64 = 0) -> VideoFrame {
    let f = VideoFrame(width: w, height: h)
    SyntheticCameraSource.draw(f, seed: 3, tick: tick)
    return f
}

@Suite("VP9 codec (libvpx)")
struct CodecTests {
    @Test func encodesL1T3AndDecodesIt() throws {
        let enc = try VpxEncoder(VideoEncoderConfig(width: 320, height: 180, fps: 30, bitrateBps: 400_000, temporalLayers: 3))
        let dec = try VpxDecoder()
        var temporal: [Int] = []
        var pictures = 0
        for i in 0..<9 {
            let r = enc.encode(pattern(320, 180, tick: Int64(i)), ptsUs: Int64(i) * 33_333, keyframe: i == 0)
            guard case let .encoded(data, key, t) = r else { continue }
            #expect(key == (i == 0))
            temporal.append(t)
            let bytes = Array(data.bindMemory(to: UInt8.self))
            if case .picture(let p) = bytes.withUnsafeBufferPointer({ dec.decode($0) }) {
                pictures += 1
                #expect(p.width == 320 && p.height == 180)
                #expect(abs(p.meanLuma - pattern(320, 180, tick: Int64(i)).meanLuma) < 12)
            }
        }
        #expect(Array(temporal.prefix(4)) == [0, 2, 1, 2])
        #expect(pictures >= 8)
    }

    @Test func theBaseLayerDecodesAlone() throws {
        let enc = try VpxEncoder(VideoEncoderConfig(width: 320, height: 180, fps: 30, bitrateBps: 400_000, temporalLayers: 3))
        let dec = try VpxDecoder()
        var decoded = 0
        for i in 0..<16 {
            guard case let .encoded(data, _, t) = enc.encode(pattern(320, 180, tick: Int64(i)), ptsUs: Int64(i) * 33_333, keyframe: i == 0) else { continue }
            if t != 0 { continue }
            let bytes = Array(data.bindMemory(to: UInt8.self))
            if case .picture = bytes.withUnsafeBufferPointer({ dec.decode($0) }) { decoded += 1 }
        }
        #expect(decoded >= 3)
    }

    @Test func aDeltaFrameAfterAResetFailsUntilAKeyframe() throws {
        let enc = try VpxEncoder(VideoEncoderConfig(width: 160, height: 90, fps: 30, bitrateBps: 200_000, temporalLayers: 1))
        let dec = try VpxDecoder()
        var frames: [[UInt8]] = []
        for i in 0..<3 {
            if case let .encoded(data, _, _) = enc.encode(pattern(160, 90, tick: Int64(i)), ptsUs: Int64(i) * 33_333, keyframe: i == 0) {
                frames.append(Array(data.bindMemory(to: UInt8.self)))
            }
        }
        #expect(frames.count == 3)
        if case .picture = frames[0].withUnsafeBufferPointer({ dec.decode($0) }) {} else { Issue.record("keyframe did not decode") }
        dec.reset()
        if case .picture = frames[2].withUnsafeBufferPointer({ dec.decode($0) }) { Issue.record("a delta frame decoded after a reset") }
    }

    @Test func reconfigureAndVersion() throws {
        let enc = try VpxEncoder(VideoEncoderConfig(width: 160, height: 90, fps: 30, bitrateBps: 200_000, temporalLayers: 1))
        enc.reconfigure(bitrateBps: 100_000, fps: 24)
        #expect(enc.config.bitrateBps == 100_000 && enc.config.fps == 24)
        #expect(VpxCodecFactory.version.contains("1.17"))
        #expect(throws: VpxError.self) { try VpxEncoder(VideoEncoderConfig(width: 0, height: 0, fps: 30, bitrateBps: 1, temporalLayers: 1)) }
    }
}

@Suite("Pixels")
struct PixelTests {
    @Test func nv12Deinterleaves() {
        let w = 4, h = 2
        var y = [UInt8](0..<8)
        var uv: [UInt8] = [10, 20, 11, 21]
        let f = VideoFrame(width: w, height: h)
        y.withUnsafeMutableBufferPointer { yp in
            uv.withUnsafeMutableBufferPointer { up in
                Pixels.toI420(RawCameraFrame(format: .nv12, width: w, height: h, y: UnsafePointer(yp.baseAddress!), strideY: 4, u: UnsafePointer(up.baseAddress!), strideU: 4, v: nil, strideV: 0, captureMonoNs: 0), f)
            }
        }
        #expect(Array(UnsafeBufferPointer(start: f.y, count: 8)) == y)
        #expect(f.u[0] == 10 && f.u[1] == 11 && f.v[0] == 20 && f.v[1] == 21)
    }

    @Test func scalesToHalfKeepingTheLevel() {
        let src = VideoFrame(width: 64, height: 36)
        src.y.update(repeating: 100, count: 64 * 36)
        src.u.update(repeating: 50, count: src.strideUV * src.chromaHeight * 2)
        let dst = VideoFrame(width: 32, height: 18)
        Pixels.scale(src, dst)
        #expect(abs(dst.meanLuma - 100) < 1)
        #expect(dst.u[5] == 50)
    }
}

/// A core that plays libneo's send policy (one layer, or the top and half)
/// and records submissions; it can also deliver them to a receiver.
final class SendCore: NeoCore, @unchecked Sendable {
    let events: AsyncStream<LibNeoEvent>
    struct Submit { var token: UInt32; var layer: Int; var flags: UInt8; var temporal: UInt8; var data: [UInt8] }
    let lock = NSLock()
    var submits: [Submit] = []
    var resets: [UInt32] = []
    var layers: [CameraLayerOrder]
    var token: UInt32 = 0
    var off = false
    weak var deliverTo: CameraReceiver?
    init(layers: [CameraLayerOrder]) {
        self.layers = layers
        events = AsyncStream { _ in }
    }
    func connect(_ options: Libneo_V1_ConnectOptions) throws {}
    func disconnect() {}
    func retryNow() throws {}
    func send(_ message: Neo_V1_ClientMessage) throws -> Int64 { 1 }
    func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32 { 0 }
    func setVoiceReceiver(_ receiver: (any CoreVoiceReceiver)?) {}
    func blobGet(hash: Data) throws -> Int64 { 1 }
    func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64 { 2 }
    func blobCancel(_ id: Int64) throws {}
    func close() {}
    var cameraEnabled: Bool { true }
    func cameraDecoderReset(_ session: UInt32) { lock.withLock { resets.append(session) } }
    func cameraFrame(captureMonoNs: UInt64, order: inout CameraOrder) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        if off { return Int64(NeoResult.state) }
        token += 1
        var ls = layers
        for i in ls.indices { ls[i].keyframe = token == 1 }
        order = CameraOrder(token: token, shareId: 1, configGen: 1, fps: 30, temporalLayers: 3, layers: ls)
        return Int64(token)
    }
    func cameraSubmit(token: UInt32, layer: Int, flags: UInt8, temporal: UInt8, data: UnsafeRawBufferPointer) -> Int32 {
        let bytes = Array(data.bindMemory(to: UInt8.self))
        lock.withLock { submits.append(Submit(token: token, layer: layer, flags: flags, temporal: temporal, data: bytes)) }
        if layer == 0, !bytes.isEmpty, let r = deliverTo {
            bytes.withUnsafeBufferPointer { b in
                r.coreCameraFrame(CoreVideoFrame(sender: 9, keyframe: flags & NeoResult.cameraKeyframe != 0, temporal: temporal, data: b))
            }
        }
        return NeoResult.ok
    }
    var all: [Submit] { lock.withLock { submits } }
}

final class FrameSink: CameraFrameSink, @unchecked Sendable {
    let lock = NSLock()
    var frames: [SessionID: [VideoFrame]] = [:]
    var ended: [SessionID] = []
    func cameraFrame(_ session: SessionID, _ frame: VideoFrame) { lock.withLock { frames[session, default: []].append(frame) } }
    func cameraEnded(_ session: SessionID) { lock.withLock { ended.append(session) } }
    func count(_ s: SessionID) -> Int { lock.withLock { frames[s]?.count ?? 0 } }
    func last(_ s: SessionID) -> VideoFrame? { lock.withLock { frames[s]?.last } }
}

func eventually(_ timeout: Double = 5, _ cond: @Sendable () -> Bool) async -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
        if cond() { return true }
        try? await Task.sleep(for: .milliseconds(20))
    }
    return cond()
}

@Suite("Camera pipeline")
struct PipelineTests {
    @Test func senderEncodesBothSimulcastLayersAndTheReceiverDecodes() async {
        let core = SendCore(layers: [
            CameraLayerOrder(width: 640, height: 360, bitrate: 800_000, encode: true), CameraLayerOrder(width: 320, height: 180, bitrate: 200_000, encode: true),
        ])
        let sink = FrameSink()
        let receiver = CameraReceiver(core: core, codecs: VpxCodecFactory(), pace: false)
        receiver.sink = sink
        core.deliverTo = receiver
        let previews = FrameSink()
        let sender = CameraSender(core: core, codecs: VpxCodecFactory()) { previews.cameraFrame(0, $0) }
        let source = SyntheticCameraSource(width: 1280, height: 720, fps: 30)
        source.start(sender)
        #expect(await eventually { sink.count(9) >= 10 })
        source.stop()
        sender.stop()
        let subs = core.all
        #expect(subs.contains { $0.layer == 1 && !$0.data.isEmpty })
        #expect(subs.first { $0.layer == 0 }?.flags == NeoResult.cameraKeyframe)
        #expect(Set(subs.filter { $0.layer == 0 }.map(\.temporal)).isSuperset(of: [0, 1, 2]))
        let p = sink.last(9)
        #expect(p?.width == 640 && p?.height == 360)
        #expect((p?.meanLuma ?? 0) > 60)
        #expect(previews.count(0) > 0 && previews.last(0)?.mirrored == true && previews.last(0)?.width == 1280)
        let st = sender.currentStats
        #expect(st.keyframes >= 2 && st.encoded > 10 && st.failed == 0)
        #expect(receiver.counters(9)?.decodeErrors == 0)
        receiver.viewer(9, ended: true)
        #expect(sink.ended == [9] && receiver.senders.isEmpty)
        receiver.dispose()
    }

    @Test func pausedLayersAndAnOffCameraEncodeNothing() async {
        let core = SendCore(layers: [CameraLayerOrder(width: 320, height: 180, bitrate: 300_000, encode: true, paused: true)])
        let sender = CameraSender(core: core, codecs: VpxCodecFactory())
        let source = SyntheticCameraSource(width: 320, height: 180, fps: 30)
        source.start(sender)
        #expect(await eventually(1) { sender.currentStats.framesTaken >= 5 })
        #expect(core.all.isEmpty)
        core.lock.withLock { core.off = true }
        try? await Task.sleep(for: .milliseconds(100))
        source.stop()
        sender.stop()
        #expect(sender.currentStats.encoded == 0)
    }

    @Test func garbageIsADecodeErrorThatAsksForAKeyframe() async {
        let core = SendCore(layers: [])
        let sink = FrameSink()
        let receiver = CameraReceiver(core: core, codecs: VpxCodecFactory(), pace: false)
        receiver.sink = sink
        // Wait for a keyframe: a delta frame first is skipped, then a "keyframe" of garbage fails.
        let junk: [UInt8] = Array(repeating: 0x55, count: 64)
        junk.withUnsafeBufferPointer { receiver.coreCameraFrame(CoreVideoFrame(sender: 4, keyframe: false, data: $0)) }
        junk.withUnsafeBufferPointer { receiver.coreCameraFrame(CoreVideoFrame(sender: 4, keyframe: true, data: $0)) }
        #expect(await eventually { core.lock.withLock { core.resets } == [4] })
        #expect(receiver.counters(4)?.decodeErrors == 1)
        #expect(sink.count(4) == 0)
        receiver.dispose()
    }

    @Test func aReceiverThatFallsBehindGivesTheGOPUp() {
        let core = SendCore(layers: [])
        let receiver = CameraReceiver(core: core, codecs: SlowCodecs())
        let junk: [UInt8] = [1, 2, 3]
        for i in 0..<(CameraReceiver.queueLimit + 4) {
            junk.withUnsafeBufferPointer { receiver.coreCameraFrame(CoreVideoFrame(sender: 6, keyframe: i == 0, data: $0)) }
        }
        #expect((receiver.counters(6)?.overflows ?? 0) >= 1)
        #expect(core.lock.withLock { core.resets }.contains(6))
        receiver.dispose()
    }
}

/// A decoder that takes its time (the receiver's queue fills up).
struct SlowCodecs: VideoCodecFactory {
    final class Slow: VideoDecoder {
        func decode(_ data: UnsafeBufferPointer<UInt8>) -> DecodeResult {
            usleep(200_000)
            return .noPicture
        }
        func reset() {}
    }
    var available: Bool { true }
    var reason: String? { nil }
    var temporalLayers: Int { 1 }
    func makeEncoder(_ config: VideoEncoderConfig) throws -> VideoEncoder { throw VpxError(code: -3) }
    func makeDecoder() throws -> VideoDecoder { Slow() }
}

@Suite("Camera bridge")
@MainActor
struct BridgeTests {
    @Test func opensTheSyntheticCameraAndPreviewsUntilClosed() async throws {
        let core = SendCore(layers: [CameraLayerOrder(width: 320, height: 180, bitrate: 300_000, encode: true)])
        let bridge = CameraBridge(core: core, devices: SyntheticCameraDevices(), pace: false)
        let sink = FrameSink()
        bridge.setSink(sink)
        #expect(bridge.support == CameraSupport(encode: true, decode: true))
        #expect(bridge.devices() == [CameraDeviceInfo(id: "synthetic", name: "Test pattern")])
        let cap = try await bridge.open(device: "", quality: .veryLow)
        #expect(cap == CameraCapture(width: 640, height: 360, fps: 15, device: "synthetic"))
        #expect(await eventually { sink.count(CameraFrames.selfSession) >= 3 && !core.all.isEmpty })
        bridge.close()
        #expect(sink.ended.contains(CameraFrames.selfSession) && !bridge.isOpen)
        let n = sink.count(CameraFrames.selfSession)
        try? await Task.sleep(for: .milliseconds(200))
        #expect(sink.count(CameraFrames.selfSession) == n)
        await #expect(throws: CameraError.self) { try await bridge.open(device: "nope", quality: .auto) }
        bridge.dispose()
    }

    @Test func receiveOnlyWithoutDevices() async {
        let bridge = CameraBridge(core: SendCore(layers: []), devices: nil)
        #expect(!bridge.support.encode && bridge.support.decode)
        await #expect(throws: CameraError.self) { try await bridge.open(device: "", quality: .auto) }
        bridge.dispose()
    }
}
