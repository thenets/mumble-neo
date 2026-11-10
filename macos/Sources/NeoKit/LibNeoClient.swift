import Foundation
import LibNeo
import NeoProto
import Synchronization

/// A libneo result code that is an error (`NEO_E*` in libneo.h).
public struct LibNeoError: Error, Equatable, CustomStringConvertible {
    public let code: Int64

    public init(code: Int64) { self.code = code }

    public static let invalid = LibNeoError(code: Int64(NEO_EINVAL))
    public static let badHandle = LibNeoError(code: Int64(NEO_EBADHANDLE))
    public static let notImplemented = LibNeoError(code: Int64(NEO_ENOTIMPL))
    public static let wait = LibNeoError(code: Int64(NEO_EWAIT))
    public static let notSynced = LibNeoError(code: Int64(NEO_ENOTSYNCED))
    public static let state = LibNeoError(code: Int64(NEO_ESTATE))
    public static let panic = LibNeoError(code: Int64(NEO_EPANIC))
    public static let closed = LibNeoError(code: Int64(NEO_ECLOSED))

    public var description: String {
        switch self {
        case .invalid: "invalid argument"
        case .badHandle: "no such client"
        case .notImplemented: "not implemented"
        case .wait: "transport busy"
        case .notSynced: "not synced"
        case .state: "wrong state"
        case .panic: "libneo panicked"
        case .closed: "client closed"
        default: "libneo error \(code)"
        }
    }

    /// Throws when `rc` is negative; returns it otherwise.
    @discardableResult
    static func check<T: BinaryInteger>(_ rc: T) throws -> T {
        if rc < 0 { throw LibNeoError(code: Int64(rc)) }
        return rc
    }
}

/// One `on_event` delivery, decoded.
public enum LibNeoEvent: Sendable {
    case status(Libneo_V1_Status)
    /// A raw `neo.v1.ServerMessage`.
    case serverMessage(Data)
    case stats(Libneo_V1_Stats)
    case blob(Libneo_V1_BlobEvent)
    case log(Libneo_V1_Log)
    /// A kind this build does not know, or a payload that failed to decode.
    case unknown(kind: Int32, payload: Data)

    init(kind: Int32, payload: Data) {
        do {
            switch kind {
            case Int32(NEO_EVENT_STATUS): self = .status(try Libneo_V1_Status(serializedBytes: payload))
            case Int32(NEO_EVENT_SERVER_MESSAGE): self = .serverMessage(payload)
            case Int32(NEO_EVENT_STATS): self = .stats(try Libneo_V1_Stats(serializedBytes: payload))
            case Int32(NEO_EVENT_BLOB): self = .blob(try Libneo_V1_BlobEvent(serializedBytes: payload))
            case Int32(NEO_EVENT_LOG): self = .log(try Libneo_V1_Log(serializedBytes: payload))
            default: self = .unknown(kind: kind, payload: payload)
            }
        } catch {
            self = .unknown(kind: kind, payload: payload)
        }
    }
}

/// What the C callbacks reach through `ctx`. It must stay alive until
/// `neo_client_free` returns, so the client holds a retained reference.
private final class CallbackBox: Sendable {
    let continuation: AsyncStream<LibNeoEvent>.Continuation
    /// Signs with the identity key: 64-byte r||s, or nil to refuse.
    let signer: (@Sendable (Data) -> Data?)?
    /// Where on_voice goes (nil: dropped).
    let voice = Mutex<(any CoreVoiceReceiver)?>(nil)

    init(continuation: AsyncStream<LibNeoEvent>.Continuation, signer: (@Sendable (Data) -> Data?)?) {
        self.continuation = continuation
        self.signer = signer
    }
}

/// A thin, safe wrapper over one libneo client handle: it owns the handle
/// and the callback context, and turns `on_event` into an `AsyncStream`.
/// The engine (LiveEngine) builds on it; it holds no UI state.
public final class LibNeoClient: NeoCore {
    /// `neo_version()`.
    public static var version: String { String(cString: neo_version()) }

    /// Every event, in the order the core sent it. Consume it on the main
    /// actor; it never blocks the dispatcher (unbounded buffer: the core
    /// already bounds its own queue).
    public let events: AsyncStream<LibNeoEvent>

    private let handle: Mutex<neo_handle> // 0 once freed
    private let box: Unmanaged<CallbackBox>

    public init(config: Libneo_V1_ClientConfig, signer: (@Sendable (Data) -> Data?)? = nil) throws {
        let (stream, continuation) = AsyncStream<LibNeoEvent>.makeStream()
        let box = Unmanaged.passRetained(CallbackBox(continuation: continuation, signer: signer))
        var cb = neo_callbacks()
        cb.ctx = box.toOpaque()
        cb.on_event = { ctx, kind, pb, len in
            guard let ctx else { return }
            let box = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
            let payload = pb.map { Data(bytes: $0, count: len) } ?? Data()
            box.continuation.yield(LibNeoEvent(kind: kind, payload: payload))
        }
        cb.on_voice = { ctx, f in
            guard let ctx, let f else { return }
            let box = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
            guard let r = box.voice.withLock({ $0 }) else { return }
            let v = f.pointee
            let pos = v.pos.map { SIMD3<Float>($0[0], $0[1], $0[2]) }
            let opus = UnsafeBufferPointer(start: v.opus, count: v.opus == nil ? 0 : v.opus_len)
            r.coreVoice(CoreVoiceFrame(
                sender: v.sender, context: v.context, flags: v.flags, seq: v.seq, pos: pos, opus: opus,
                recvMonoNs: v.recv_mono_ns, viaStream: v.via_stream != 0))
        }
        cb.sign = { ctx, msg, len, out in
            guard let ctx, let out else { return -1 }
            let box = Unmanaged<CallbackBox>.fromOpaque(ctx).takeUnretainedValue()
            let message = msg.map { Data(bytes: $0, count: len) } ?? Data()
            guard let sig = box.signer?(message), sig.count == 64 else { return -1 }
            sig.copyBytes(to: out, count: 64)
            return 0
        }
        let cfg = try config.serializedBytes() as [UInt8]
        let h = cfg.withUnsafeBufferPointer { buf in
            withUnsafePointer(to: &cb) { neo_client_new(buf.baseAddress, buf.count, $0) }
        }
        guard h > 0 else {
            box.release()
            continuation.finish()
            throw LibNeoError(code: h)
        }
        self.events = stream
        self.handle = Mutex(h)
        self.box = box
    }

    deinit { close() }

    /// Frees the client: waits for callbacks in flight, ends `events`.
    /// Idempotent. Never call it from inside a callback.
    public func close() {
        let h = handle.withLock { h in
            defer { h = 0 }
            return h
        }
        guard h > 0 else { return }
        neo_client_free(h)
        box.takeUnretainedValue().continuation.finish()
        box.release()
    }

    @discardableResult
    private func withHandle<T: BinaryInteger>(_ body: (neo_handle) -> T) throws -> T {
        let h = handle.withLock { $0 }
        guard h > 0 else { throw LibNeoError.closed }
        return try LibNeoError.check(body(h))
    }

    /// The lowest level of `.log` events delivered.
    public func setLogLevel(_ level: Libneo_V1_LogLevel) throws {
        try withHandle { neo_set_log_level($0, Int32(level.rawValue)) }
    }

    /// Test hook: the core answers with a `.log` event "echo: <text>".
    public func debugEcho(_ text: String) throws {
        try withHandle { h in text.withCString { neo_debug_echo(h, $0) } }
    }

    // MARK: - NeoCore

    public func connect(_ options: Libneo_V1_ConnectOptions) throws {
        let pb = try options.serializedBytes() as [UInt8]
        try withHandle { h in pb.withUnsafeBufferPointer { neo_connect(h, $0.baseAddress, $0.count) } }
    }

    public func disconnect() {
        _ = try? withHandle { neo_disconnect($0) }
    }

    public func retryNow() throws {
        try withHandle { neo_retry_now($0) }
    }

    public func send(_ message: Neo_V1_ClientMessage) throws -> Int64 {
        let pb = try message.serializedBytes() as [UInt8]
        return try withHandle { h in pb.withUnsafeBufferPointer { neo_send(h, $0.baseAddress, $0.count) } }
    }

    public func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32 {
        let h = handle.withLock { $0 }
        guard h > 0 else { return Int32(NEO_ECLOSED) }
        if let pos {
            var p = (pos.x, pos.y, pos.z)
            return withUnsafePointer(to: &p) { pp in
                pp.withMemoryRebound(to: Float.self, capacity: 3) { neo_send_voice(h, target, seq, flags, $0, opus.baseAddress, opus.count) }
            }
        }
        return neo_send_voice(h, target, seq, flags, nil, opus.baseAddress, opus.count)
    }

    public func setVoiceReceiver(_ receiver: (any CoreVoiceReceiver)?) {
        // Under the handle lock, so close() cannot release the box meanwhile.
        handle.withLock { h in
            if h > 0 { box.takeUnretainedValue().voice.withLock { $0 = receiver } }
        }
    }

    public func blobGet(hash: Data) throws -> Int64 {
        guard hash.count == 32 else { throw LibNeoError.invalid }
        return try withHandle { h in hash.withUnsafeBytes { neo_blob_get(h, $0.bindMemory(to: UInt8.self).baseAddress) } }
    }

    public func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64 {
        let pb = try put.serializedBytes() as [UInt8]
        return try withHandle { h in
            pb.withUnsafeBufferPointer { p in
                bytes.withUnsafeBytes { b in
                    neo_blob_put(h, p.baseAddress, p.count, b.bindMemory(to: UInt8.self).baseAddress, b.count)
                }
            }
        }
    }

    public func blobCancel(_ id: Int64) throws {
        try withHandle { neo_blob_cancel($0, id) }
    }
}

/// One received, decrypted frame as libneo's neo_voice_frame. The pointers
/// are valid only during the call.
public struct CoreVoiceFrame {
    public var sender: UInt32
    /// NEO_CONTEXT_*.
    public var context: UInt8
    /// NEO_VOICE_TERMINATOR | NEO_VOICE_POSITIONAL.
    public var flags: UInt8
    public var seq: UInt16
    public var pos: SIMD3<Float>?
    public var opus: UnsafeBufferPointer<UInt8>
    /// CLOCK_UPTIME_RAW nanoseconds.
    public var recvMonoNs: UInt64
    public var viaStream: Bool

    public init(sender: UInt32, context: UInt8, flags: UInt8, seq: UInt16, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>, recvMonoNs: UInt64, viaStream: Bool) {
        self.sender = sender
        self.context = context
        self.flags = flags
        self.seq = seq
        self.pos = pos
        self.opus = opus
        self.recvMonoNs = recvMonoNs
        self.viaStream = viaStream
    }
}

/// Where on_voice goes. Called on libneo's threads, possibly concurrently:
/// copy the frame and return at once (NeoAudio's inbox does).
public protocol CoreVoiceReceiver: AnyObject, Sendable {
    func coreVoice(_ frame: CoreVoiceFrame)
}

/// What LiveEngine needs from the protocol core: LibNeoClient over the C
/// ABI, or a scripted fake in tests. Every call returns at once (the core
/// works asynchronously and reports through `events`).
public protocol NeoCore: AnyObject, Sendable {
    /// Every event, in order. Consumed once, on the main actor.
    var events: AsyncStream<LibNeoEvent> { get }
    func connect(_ options: Libneo_V1_ConnectOptions) throws
    func disconnect()
    func retryNow() throws
    /// The req id the reply will carry (> 0).
    func send(_ message: Neo_V1_ClientMessage) throws -> Int64
    /// neo_send_voice: 0, NEO_EWAIT, NEO_ENOTSYNCED or another error. From one TX thread.
    func sendVoice(target: UInt8, seq: UInt16, flags: UInt8, pos: SIMD3<Float>?, opus: UnsafeBufferPointer<UInt8>) -> Int32
    func setVoiceReceiver(_ receiver: (any CoreVoiceReceiver)?)
    func blobGet(hash: Data) throws -> Int64
    func blobPut(_ put: Libneo_V1_BlobPut, bytes: Data) throws -> Int64
    func blobCancel(_ id: Int64) throws
    /// Free the client (after this, no event or callback arrives).
    func close()
}

/// The libneo result codes Swift compares against, without importing LibNeo.
public enum NeoResult {
    public static let ok: Int32 = 0
    public static let wait = Int32(NEO_EWAIT)
    public static let notSynced = Int32(NEO_ENOTSYNCED)
}
