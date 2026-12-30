import Foundation
import NeoProto
import Testing

@testable import NeoKit

@Suite("BlobStore")
@MainActor
struct BlobStoreTests {
    static func blob(_ s: String) -> (Data, Data) {
        let d = Data(s.utf8)
        return (BlobHash.sha256(d), d)
    }

    /// Wait (up to 3 s, or `seconds`) for a condition the store reaches
    /// asynchronously.
    func until(seconds: Int = 3, _ cond: () -> Bool) async -> Bool {
        for _ in 0..<(seconds * 100) {
            if cond() { return true }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        return cond()
    }

    @Test func fetchesOncePerHashHoweverManyAsk() async {
        let src = FakeBlobSource()
        let (h, d) = Self.blob("hello")
        src.add(d)
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        for _ in 0..<5 { store.request(h) }
        #expect(store.phase(h) == .loading)
        #expect(await until { store.phase(h) == .ready })
        store.request(h)
        #expect(src.fetches.count == 1)
        #expect(store.data(h) == d)
        #expect(store.text(h) == "hello")
    }

    @Test func atMostFourInFlight() async {
        let src = FakeBlobSource()
        src.fetchDelayMs = 30
        let hashes = (0..<10).map { src.add(Data("blob \($0)".utf8)) }
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        for h in hashes { store.request(h) }
        #expect(await until { hashes.allSatisfy { store.phase($0) == .ready } })
        #expect(src.maxInFlight == 4)
        #expect(src.fetches.count == 10)
    }

    @Test func theCacheComesFirstAndIsFilled() async {
        let src = FakeBlobSource()
        let cache = MemoryBlobCache()
        let (h, d) = Self.blob("cached")
        cache.put(h, d)
        var loaded: [(Data, Bool)] = []
        let store = BlobStore(cache: cache, source: src)
        store.onLoaded = { hash, _, fromCache in loaded.append((hash, fromCache)) }
        store.request(h)
        #expect(await until { store.phase(h) == .ready })
        #expect(src.fetches.isEmpty)
        #expect(loaded.count == 1 && loaded[0].1)

        let (h2, d2) = Self.blob("from the server")
        src.add(d2)
        store.request(h2)
        #expect(await until { cache.get(h2) == d2 })
        #expect(loaded.last?.1 == false)
    }

    @Test func aFailureIsNotRetriedInALoop() async {
        let src = FakeBlobSource()
        let (h, d) = Self.blob("flaky")
        src.add(d)
        src.failures[h] = CommandError(code: .disconnected, message: "Not connected.")
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        // A failure is tried again once `retryAfter` of wall-clock time has
        // passed; a stalled simulator can take longer than the default 15 s
        // between the failure and the next request. No time limit here: only
        // retryFailed() may fetch again. The waits get a wide margin for the
        // same reason.
        store.retryAfter = .infinity
        store.request(h)
        #expect(await until(seconds: 60) { store.phase(h) == .failed("Not connected.") })
        store.request(h)
        #expect(store.phase(h) == .failed("Not connected."))
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(src.fetches.count == 1)
        src.failures = [:]
        store.retryFailed()
        store.request(h)
        #expect(await until(seconds: 60) { store.phase(h) == .ready })
        #expect(src.fetches.count == 2)
    }

    @Test func refusesBytesThatAreNotTheHash() async {
        let src = FakeBlobSource()
        let (h, _) = Self.blob("wanted")
        src.blobs[h] = Data("something else".utf8)
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        store.request(h)
        #expect(await until { if case .failed = store.phase(h) { true } else { false } })
        #expect(store.data(h) == nil)
    }

    @Test func withoutASourceItFails() async {
        let store = BlobStore(cache: MemoryBlobCache(), source: nil)
        let (h, _) = Self.blob("x")
        store.request(h)
        #expect(await until { store.phase(h) == .failed("Not connected.") })
        store.request(Data([1, 2, 3])) // not a hash: ignored
        #expect(store.phase(Data([1, 2, 3])) == nil)
    }

    @Test func anUploadIsKeptUnderItsHash() async {
        let src = FakeBlobSource()
        var put: (Neo_V1_BlobPurpose, String)?
        src.onPut = { p, _, _ in put = (p.purpose, p.mime) }
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        let png = Data("png bytes".utf8)
        let r = await store.put(.avatar, mime: "image/png", png)
        guard case .success(let h) = r else { Issue.record("put failed"); return }
        #expect(h == BlobHash.sha256(png))
        #expect(store.phase(h) == .ready && store.data(h) == png)
        #expect(put?.0 == .avatar && put?.1 == "image/png")
        #expect(src.fetches.isEmpty)
    }

    @Test func commentsGoInlineWhenShortAndAsABlobWhenLong() {
        #expect(CommentPlan.plan("hi", inlineThreshold: 128) == .inline("hi"))
        #expect(CommentPlan.plan("  \n ", inlineThreshold: 128) == .inline(""))
        let long = String(repeating: "é", count: 70) // 140 bytes
        #expect(CommentPlan.plan(long, inlineThreshold: 128) == .blob(Data(long.utf8)))
        #expect(CommentPlan.plan(long, inlineThreshold: 0) == .blob(Data(long.utf8)))
        #expect(CommentPlan.plan(long, inlineThreshold: 200) == .inline(long))
    }

    @Test func commentTextComesInlineOrFromTheBlob() async {
        let src = FakeBlobSource()
        let store = BlobStore(cache: MemoryBlobCache(), source: src)
        var u = User(session: 9, name: "z", channel: 0)
        #expect(ProfileActions.commentText(u, blobs: store) == "")
        u.comment = "short"
        #expect(ProfileActions.commentText(u, blobs: store) == "short")
        // A long comment arrives as a hash only: the old inline text is stale.
        let h = src.add(Data("a long comment".utf8))
        u.commentHash = h
        #expect(ProfileActions.commentText(u, blobs: store) == nil)
        store.request(h)
        #expect(await until { ProfileActions.commentText(u, blobs: store) == "a long comment" })
        // Back to a short one: the text and an empty hash.
        u.commentHash = Data()
        u.comment = "short again"
        #expect(ProfileActions.commentText(u, blobs: store) == "short again")
    }

    @Test func theFakeWorldShowsPicturesAndTakesUploads() async {
        let engine = FakeEngine()
        let src = FakeBlobSource()
        let sub = FakeBlobs.install(on: engine, source: src)
        var deltas: [UserDelta] = []
        let watch = engine.subscribe { e in
            if case .server(.userState(let d, _, _)) = e { deltas.append(d) }
        }
        engine.inject(.sync(SyncSnapshot(session: FakeEngine.selfSession, welcomeText: "", rootPermissions: 0, config: ServerConfig(), channels: [], users: [], version: 1)))
        #expect(await until { deltas.contains { $0.session == 2 && $0.avatarHash != nil } })
        let alice = deltas.first { $0.session == 2 }!.avatarHash!
        #expect(src.blobs[alice].flatMap { AvatarPipeline.decode($0) } != nil)
        _ = await src.putBlob({ var p = Libneo_V1_BlobPut(); p.purpose = .avatar; return p }(), Data("me".utf8))
        #expect(deltas.last?.session == FakeEngine.selfSession && deltas.last?.avatarHash == BlobHash.sha256(Data("me".utf8)))
        _ = (sub, watch)
    }
}
