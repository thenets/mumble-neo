// The views' blobs: avatars and long comments by hash, observable, so an
// Avatar redraws when its picture arrives. Order of lookup: the decoded
// pictures in memory, the cache (disk, or memory when ephemeral), then the
// server, with at most 4 fetches in flight (libneo enforces the same) and
// one fetch per hash however many views ask. A failed fetch is tried again
// when asked for after `retryAfter` seconds (a reconnect, a roster change),
// never in a loop.

import CoreGraphics
import Foundation
import NeoProto
import Observation

@MainActor
@Observable
public final class BlobStore {
    public enum Phase: Equatable, Sendable {
        case loading
        case ready
        case failed(String)
    }

    /// What the views read: per hash, its phase (bytes stay out of observation).
    public private(set) var phases: [Data: Phase] = [:]

    @ObservationIgnored public let cache: BlobCaching
    @ObservationIgnored public weak var source: BlobSource?
    @ObservationIgnored public let maxInFlight = 4
    @ObservationIgnored public var retryAfter: TimeInterval = 15
    /// Called once per hash when its bytes arrive (cache or server); test mode reports it.
    @ObservationIgnored public var onLoaded: ((_ hash: Data, _ bytes: Data, _ fromCache: Bool) -> Void)?
    /// A picture the avatar dialog opens with (test mode's avatar-dialog), taken once.
    @ObservationIgnored public var pendingAvatarFile: URL?

    @ObservationIgnored private var bytes: [Data: Data] = [:]
    @ObservationIgnored private var images: [Data: CGImage] = [:]
    @ObservationIgnored private var lru: [Data] = []
    @ObservationIgnored private var failedAt: [Data: Date] = [:]
    @ObservationIgnored private var queue: [Data] = []
    @ObservationIgnored private var inFlight = 0
    /// Bytes kept decoded in memory, at most (the cache holds the rest).
    @ObservationIgnored public var memoryCap = 16 << 20
    @ObservationIgnored private var memoryUsed = 0

    public init(cache: BlobCaching, source: BlobSource?) {
        self.cache = cache
        self.source = source
    }

    // MARK: reading

    public func phase(_ hash: Data) -> Phase? { phases[hash] }

    /// The bytes, when loaded.
    public func data(_ hash: Data) -> Data? {
        _ = phases[hash]
        return bytes[hash]
    }

    /// The picture, when loaded and decodable.
    public func image(_ hash: Data) -> CGImage? {
        guard phases[hash] == .ready else { return nil }
        if let i = images[hash] { return i }
        guard let d = bytes[hash], let i = AvatarPipeline.decode(d) else { return nil }
        images[hash] = i
        return i
    }

    /// The text (UTF-8), when loaded.
    public func text(_ hash: Data) -> String? {
        guard phases[hash] == .ready, let d = bytes[hash] else { return nil }
        return String(decoding: d, as: UTF8.self)
    }

    // MARK: loading

    /// Make sure a blob is (being) loaded. Idempotent; cheap to call from every view.
    public func request(_ hash: Data) {
        guard hash.count == 32 else { return }
        switch phases[hash] {
        case .ready?, .loading?: return
        case .failed?:
            if let t = failedAt[hash], Date().timeIntervalSince(t) < retryAfter { return }
        case nil: break
        }
        phases[hash] = .loading
        let cache = cache
        Task {
            let hit = await Task.detached(priority: .userInitiated) { cache.get(hash) }.value
            if let hit {
                self.loaded(hash, hit, fromCache: true)
            } else {
                self.queue.append(hash)
                self.pump()
            }
        }
    }

    /// Forget failures so the next request fetches again (after a reconnect).
    public func retryFailed() {
        failedAt.removeAll()
        for (h, p) in phases { if case .failed = p { phases[h] = nil } }
    }

    /// Retry what failed each time the engine (re)connects.
    public func watch(_ engine: Engine) -> EngineSubscription {
        engine.subscribe { [weak self] e in
            if case .status(.connected) = e { self?.retryFailed() }
        }
    }

    private func pump() {
        while inFlight < maxInFlight, !queue.isEmpty {
            let hash = queue.removeFirst()
            guard let source else {
                fail(hash, "Not connected.")
                continue
            }
            inFlight += 1
            Task {
                let r = await source.fetchBlob(hash)
                self.inFlight -= 1
                switch r {
                case .success(let d):
                    if BlobHash.sha256(d) == hash {
                        self.loaded(hash, d, fromCache: false)
                        let cache = self.cache
                        Task.detached(priority: .utility) { cache.put(hash, d) }
                    } else {
                        self.fail(hash, "The server sent something else.")
                    }
                case .failure(let e): self.fail(hash, e.message.isEmpty ? e.code.rawValue : e.message)
                }
                self.pump()
            }
        }
    }

    private func loaded(_ hash: Data, _ d: Data, fromCache: Bool) {
        keep(hash, d)
        failedAt[hash] = nil
        phases[hash] = .ready
        onLoaded?(hash, d, fromCache)
    }

    private func fail(_ hash: Data, _ why: String) {
        failedAt[hash] = Date()
        phases[hash] = .failed(why)
    }

    private func keep(_ hash: Data, _ d: Data) {
        if bytes[hash] == nil { memoryUsed += d.count }
        bytes[hash] = d
        lru.removeAll { $0 == hash }
        lru.append(hash)
        while memoryUsed > memoryCap, lru.count > 1 {
            let old = lru.removeFirst()
            memoryUsed -= bytes.removeValue(forKey: old)?.count ?? 0
            images[old] = nil
            phases[old] = nil
        }
    }

    // MARK: uploading

    /// Upload one of yours; on success the bytes are kept under the stored hash
    /// (so your new avatar shows at once) and the hash is returned.
    public func put(_ purpose: BlobPurpose, mime: String, _ data: Data, target: SessionID = 0) async -> Result<Data, CommandError> {
        guard let source else { return .failure(CommandError(code: .disconnected, message: "Not connected.")) }
        var p = Libneo_V1_BlobPut()
        p.purpose = purpose.proto
        p.targetID = target
        p.mime = mime
        let r = await source.putBlob(p, data)
        if case .success(let hash) = r, BlobHash.sha256(data) == hash {
            loaded(hash, data, fromCache: false)
            let cache = cache
            Task.detached(priority: .utility) { cache.put(hash, data) }
        }
        return r
    }
}

/// How a comment is saved: inline in UserState when short, as a COMMENT
/// blob when longer than the server's inline_text_threshold (the web's
/// CommentEditorDialog).
public enum CommentPlan: Equatable, Sendable {
    case inline(String)
    case blob(Data)

    public static let defaultInline = 128

    public static func plan(_ text: String, inlineThreshold: UInt32) -> CommentPlan {
        let v = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : text
        let limit = inlineThreshold > 0 ? Int(inlineThreshold) : defaultInline
        return v.utf8.count > limit ? .blob(Data(v.utf8)) : .inline(v)
    }
}
