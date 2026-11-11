// Where blobs come from: the server through LiveEngine (libneo's blob
// streams, at most 4 in flight there too), or FakeBlobSource for the fake
// world and the tests.

import CoreGraphics
import Foundation
import ImageIO
import NeoProto
import UniformTypeIdentifiers

/// What an uploaded blob is for (neo.v1.BlobPurpose).
public enum BlobPurpose: Equatable, Sendable {
    case avatar, comment

    var proto: Neo_V1_BlobPurpose {
        switch self {
        case .avatar: .avatar
        case .comment: .comment
        }
    }
}

@MainActor
public protocol BlobSource: AnyObject {
    /// The verified bytes of a blob.
    func fetchBlob(_ hash: Data) async -> Result<Data, CommandError>
    /// Upload; the stored blob's hash on success.
    func putBlob(_ put: Libneo_V1_BlobPut, _ bytes: Data) async -> Result<Data, CommandError>
}

extension LiveEngine: BlobSource {}

/// Blobs in memory. Puts are kept and reported (FakeBlobs makes them the
/// fake user's avatar or comment); `fetchDelay` and `failures` script the
/// tests.
@MainActor
public final class FakeBlobSource: BlobSource {
    public var blobs: [Data: Data] = [:]
    public var fetchDelayMs: UInt64 = 0
    public var failures: [Data: CommandError] = [:]
    public private(set) var fetches: [Data] = []
    public private(set) var inFlight = 0
    public private(set) var maxInFlight = 0
    public var onPut: ((Libneo_V1_BlobPut, Data, Data) -> Void)?

    public init() {}

    @discardableResult
    public func add(_ data: Data) -> Data {
        let h = BlobHash.sha256(data)
        blobs[h] = data
        return h
    }

    public func fetchBlob(_ hash: Data) async -> Result<Data, CommandError> {
        fetches.append(hash)
        inFlight += 1
        maxInFlight = max(maxInFlight, inFlight)
        defer { inFlight -= 1 }
        if fetchDelayMs > 0 { try? await Task.sleep(nanoseconds: fetchDelayMs * 1_000_000) }
        if let e = failures[hash] { return .failure(e) }
        guard let d = blobs[hash] else { return .failure(CommandError(code: .notFound, message: "No such blob.")) }
        return .success(d)
    }

    public func putBlob(_ put: Libneo_V1_BlobPut, _ bytes: Data) async -> Result<Data, CommandError> {
        let h = add(bytes)
        onPut?(put, bytes, h)
        return .success(h)
    }
}

/// The fake world's pictures: drawn avatars for a few of the scenario's
/// people, and your uploads becoming your avatar or comment, as a server
/// would announce them.
@MainActor
public enum FakeBlobs {
    public static func install(on engine: FakeEngine, source: FakeBlobSource) -> EngineSubscription {
        let pictures: [SessionID: (UInt32, UInt32)] = [2: (0xF2_8C_38, 0x8E_3B_C4), 4: (0x2D_9C_DB, 0x1A_BC_9C), 6: (0xE7_4C_3C, 0xF1_C4_0F)]
        var hashes: [SessionID: Data] = [:]
        for (s, colours) in pictures {
            if let png = drawn(colours.0, colours.1) { hashes[s] = source.add(png) }
        }
        source.onPut = { [weak engine] put, bytes, hash in
            guard let engine else { return }
            var d = UserDelta(session: FakeEngine.selfSession)
            switch put.purpose {
            case .avatar: d.avatarHash = hash
            case .comment:
                d.commentHash = hash
                d.comment = ""
            default: return
            }
            _ = bytes
            engine.inject(.userState(d, actor: FakeEngine.selfSession, version: 0))
        }
        return engine.subscribe { [weak engine] e in
            guard case .server(.sync) = e else { return }
            Task { @MainActor in
                guard let engine else { return }
                for (s, h) in hashes.sorted(by: { $0.key < $1.key }) {
                    var d = UserDelta(session: s)
                    d.avatarHash = h
                    engine.inject(.userState(d, actor: s, version: 0))
                }
            }
        }
    }

    /// A 128 px PNG: a diagonal gradient with a soft disc, so it reads as a picture, not initials.
    static func drawn(_ a: UInt32, _ b: UInt32) -> Data? {
        let px = 128
        guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
              let g = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        func colour(_ v: UInt32, _ alpha: CGFloat = 1) -> CGColor {
            CGColor(srgbRed: CGFloat(v >> 16 & 0xff) / 255, green: CGFloat(v >> 8 & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: alpha)
        }
        if let grad = CGGradient(colorsSpace: cs, colors: [colour(a), colour(b)] as CFArray, locations: [0, 1]) {
            g.drawLinearGradient(grad, start: .zero, end: CGPoint(x: px, y: px), options: [])
        }
        g.setFillColor(colour(0xFFFFFF, 0.85))
        g.fillEllipse(in: CGRect(x: 40, y: 52, width: 48, height: 48))
        g.fillEllipse(in: CGRect(x: 22, y: -30, width: 84, height: 70))
        guard let img = g.makeImage() else { return nil }
        return AvatarPipeline.encode(img, type: "image/png")
    }
}
