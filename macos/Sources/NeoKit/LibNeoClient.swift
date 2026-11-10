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

    init(continuation: AsyncStream<LibNeoEvent>.Continuation, signer: (@Sendable (Data) -> Data?)?) {
        self.continuation = continuation
        self.signer = signer
    }
}

/// A thin, safe wrapper over one libneo client handle: it owns the handle
/// and the callback context, and turns `on_event` into an `AsyncStream`.
/// The engine (LiveEngine) builds on it; it holds no UI state.
public final class LibNeoClient: Sendable {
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
        cb.on_voice = { _, _ in
            // Voice reaches the audio engine in phase 2 (a lock-protected inbox).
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
}
