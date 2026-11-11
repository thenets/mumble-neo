import Foundation
import NeoAudio
import NeoKit
import NeoProto
import Synchronization
import Testing

@testable import NeoLive

/// A core whose sendVoice answers with a scripted code and records frames.
final class VoiceCore: NeoCore, @unchecked Sendable {
    let events = AsyncStream<LibNeoEvent> { _ in }
    let sent = Mutex<[(target: UInt8, seq: UInt16, flags: UInt8, opus: [UInt8])]>([])
    let rc = Atomic<Int32>(0)
    let receiver = Mutex<(any CoreVoiceReceiver)?>(nil)

    func connect(_ options: Libneo_V1_ConnectOptions) throws {}
    func disconnect() {}
    func retryNow() throws {}
    func send(_ message: Neo_V1_ClientMessage) throws -> Int64 { 1 }
    func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32 {
        sent.withLock { $0.append((target, seq, flags, Array(opus))) }
        return rc.load(ordering: .relaxed)
    }
    func setVoiceReceiver(_ r: (any CoreVoiceReceiver)?) { receiver.withLock { $0 = r } }
    func blobGet(hash: Data) throws -> Int64 { 1 }
    func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64 { 1 }
    func blobCancel(_ id: Int64) throws {}
    func close() {}
}

final class Collect: VoiceReceiver, @unchecked Sendable {
    let frames = Mutex<[ReceivedVoice]>([])
    func voiceArrived(_ frame: InboundVoiceFrame) { frames.withLock { $0.append(ReceivedVoice(frame)) } }
}

@Suite("LibNeoVoicePort")
struct VoicePortTests {
    @Test func framesGoToTheCoreAndCodesMap() {
        let core = VoiceCore()
        let port = LibNeoVoicePort(core: core)
        let opus: [UInt8] = [0x78, 1, 2, 3]
        let r = opus.withUnsafeBufferPointer { port.sendVoice(OutboundVoiceFrame(target: 2, seq: 40, flags: [], pos: nil, opus: $0)) }
        #expect(r == .sent)
        core.rc.store(NeoResult.wait, ordering: .relaxed)
        let w = opus.withUnsafeBufferPointer { port.sendVoice(OutboundVoiceFrame(target: 0, seq: 42, flags: .terminator, pos: nil, opus: $0)) }
        #expect(w == .wait)
        #expect(LibNeoVoicePort.result(NeoResult.notSynced) == .notSynced)
        let s = core.sent.withLock { $0 }
        #expect(s.count == 2 && s[0].target == 2 && s[0].seq == 40 && s[0].opus == opus && s[1].flags == 1)
        #expect(port.stats.sent == 1 && port.stats.waits == 1)
    }

    @Test func onVoiceReachesTheReceiverOnlyWhileSet() {
        let core = VoiceCore()
        let port = LibNeoVoicePort(core: core)
        let sink = Collect()
        let cr = core.receiver.withLock { $0 }
        #expect(cr === port)
        let opus: [UInt8] = [0x78, 9]
        @Sendable func deliver() {
            opus.withUnsafeBufferPointer {
                port.coreVoice(CoreVoiceFrame(sender: 5, context: 2, flags: 0, seq: 8, pos: SIMD3(1, 2, 3), opus: $0, recvMonoNs: 77, viaStream: true))
            }
        }
        deliver()
        port.setVoiceReceiver(sink)
        // Concurrently, as libneo's readers do.
        DispatchQueue.concurrentPerform(iterations: 8) { _ in deliver() }
        port.setVoiceReceiver(nil)
        deliver()
        let got = sink.frames.withLock { $0 }
        #expect(got.count == 8)
        #expect(got.allSatisfy { $0.sender == 5 && $0.context == .whisper && $0.opus == opus && $0.pos == SIMD3(1, 2, 3) && $0.viaStream })
    }

    @Test func talkingContextsMapAcrossModules() {
        #expect(AudioBridge.context(.whisper) == .whisper)
        #expect(AudioBridge.context(.loopback) == .loopback)
    }
}
