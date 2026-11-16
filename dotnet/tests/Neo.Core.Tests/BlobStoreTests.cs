// A port of macos/Tests/NeoKitTests/BlobStoreTests.swift. Each async case
// runs on one thread (SingleThreadContext), as BlobStore does in the app.

using System.Text;
using Google.Protobuf;
using Neo.Core;

namespace Neo.Core.Tests;

public class BlobStoreTests
{
    private static (ByteString Hash, byte[] Data) Blob(string s)
    {
        var d = Encoding.UTF8.GetBytes(s);
        return (BlobHash.Sha256(d), d);
    }

    private static readonly BlobPhase Ready = BlobPhase.ReadyPhase;

    [Fact]
    public void FetchesOncePerHashHoweverManyAsk() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        var (h, d) = Blob("hello");
        src.Add(d);
        var store = new BlobStore(new MemoryBlobCache(), src);
        for (var i = 0; i < 5; i++) store.Request(h);
        Assert.Equal(BlobPhase.LoadingPhase, store.Phase(h));
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) == Ready));
        store.Request(h);
        Assert.Single(src.Fetches);
        Assert.Equal(d, store.Data(h));
        Assert.Equal("hello", store.Text(h));
    });

    [Fact]
    public void AtMostFourInFlight() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource { FetchDelayMs = 30 };
        var hashes = Enumerable.Range(0, 10).Select(i => src.Add(Encoding.UTF8.GetBytes($"blob {i}"))).ToList();
        var store = new BlobStore(new MemoryBlobCache(), src);
        foreach (var h in hashes) store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => hashes.All(h => store.Phase(h) == Ready)));
        Assert.Equal(4, src.MaxInFlight);
        Assert.Equal(10, src.Fetches.Count);
    });

    [Fact]
    public void TheCacheComesFirstAndIsFilled() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        var cache = new MemoryBlobCache();
        var (h, d) = Blob("cached");
        cache.Put(h, d);
        var loaded = new List<(ByteString, bool)>();
        var store = new BlobStore(cache, src) { OnLoaded = (hash, _, fromCache) => loaded.Add((hash, fromCache)) };
        store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) == Ready));
        Assert.Empty(src.Fetches);
        Assert.True(loaded.Count == 1 && loaded[0].Item2);

        var (h2, d2) = Blob("from the server");
        src.Add(d2);
        store.Request(h2);
        Assert.True(await SingleThreadContext.Until(() => cache.Get(h2) is { } got && got.SequenceEqual(d2)));
        Assert.False(loaded[^1].Item2);
    });

    [Fact]
    public void AFailureIsNotRetriedInALoop() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        var (h, d) = Blob("flaky");
        src.Add(d);
        src.Failures[h] = new CommandError(ResultCode.Disconnected, "Not connected.");
        var store = new BlobStore(new MemoryBlobCache(), src);
        store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) == new BlobPhase.Failed("Not connected.")));
        store.Request(h);
        await Task.Delay(50);
        Assert.Single(src.Fetches);
        src.Failures = [];
        store.RetryFailed();
        store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) == Ready));
        Assert.Equal(2, src.Fetches.Count);
    });

    [Fact]
    public void RefusesBytesThatAreNotTheHash() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        var (h, _) = Blob("wanted");
        src.Blobs[h] = ByteString.CopyFromUtf8("something else");
        var store = new BlobStore(new MemoryBlobCache(), src);
        store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) is BlobPhase.Failed));
        Assert.Null(store.Data(h));
    });

    [Fact]
    public void WithoutASourceItFails() => SingleThreadContext.Run(async () =>
    {
        var store = new BlobStore(new MemoryBlobCache(), null);
        var (h, _) = Blob("x");
        store.Request(h);
        Assert.True(await SingleThreadContext.Until(() => store.Phase(h) == new BlobPhase.Failed("Not connected.")));
        var notAHash = ByteString.CopyFrom(1, 2, 3);
        store.Request(notAHash); // not a hash: ignored
        Assert.Null(store.Phase(notAHash));
    });

    [Fact]
    public void AnUploadIsKeptUnderItsHash() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        (Neo.V1.BlobPurpose, string)? put = null;
        src.OnPut = (p, _, _) => put = (p.Purpose, p.Mime);
        var store = new BlobStore(new MemoryBlobCache(), src);
        var png = Encoding.UTF8.GetBytes("png bytes");
        var r = await store.PutAsync(BlobPurpose.Avatar, "image/png", png);
        var h = Assert.IsType<BlobResult.Ok>(r).Value;
        Assert.Equal(BlobHash.Sha256(png), h);
        Assert.True(store.Phase(h) == Ready && store.Data(h)!.SequenceEqual(png));
        Assert.Equal((Neo.V1.BlobPurpose.Avatar, "image/png"), put);
        Assert.Empty(src.Fetches);
    });

    [Fact]
    public void CommentsGoInlineWhenShortAndAsABlobWhenLong()
    {
        Assert.Equal(new CommentPlan.Inline("hi"), CommentPlan.Plan("hi", 128));
        Assert.Equal(new CommentPlan.Inline(""), CommentPlan.Plan("  \n ", 128));
        var longText = string.Concat(Enumerable.Repeat("é", 70)); // 140 bytes
        var blob = new CommentPlan.Blob(ByteString.CopyFromUtf8(longText));
        Assert.Equal(blob, CommentPlan.Plan(longText, 128));
        Assert.Equal(blob, CommentPlan.Plan(longText, 0));
        Assert.Equal(new CommentPlan.Inline(longText), CommentPlan.Plan(longText, 200));
    }

    [Fact]
    public void CommentTextComesInlineOrFromTheBlob() => SingleThreadContext.Run(async () =>
    {
        var src = new FakeBlobSource();
        var store = new BlobStore(new MemoryBlobCache(), src);
        var u = new User(9, "z", 0);
        Assert.Equal("", ProfileActions.CommentText(u, store));
        u = u with { Comment = "short" };
        Assert.Equal("short", ProfileActions.CommentText(u, store));
        // A long comment arrives as a hash only: the old inline text is stale.
        var h = src.Add(Encoding.UTF8.GetBytes("a long comment"));
        u = u with { CommentHash = h };
        Assert.Null(ProfileActions.CommentText(u, store));
        store.Request(h);
        var withHash = u;
        Assert.True(await SingleThreadContext.Until(() => ProfileActions.CommentText(withHash, store) == "a long comment"));
        // Back to a short one: the text and an empty hash.
        u = u with { CommentHash = ByteString.Empty, Comment = "short again" };
        Assert.Equal("short again", ProfileActions.CommentText(u, store));
    });

    [Fact]
    public void TheFakeWorldShowsPicturesAndTakesUploads() => SingleThreadContext.Run(async () =>
    {
        var clock = new ManualScheduler();
        using var engine = new FakeEngine(new FakeEngineOptions { Script = false }, clock);
        var src = new FakeBlobSource();
        var codec = new TestCodec();
        using var sub = FakeBlobs.Install(engine, src, codec);
        var deltas = new List<UserDelta>();
        using var watch = engine.Subscribe(e =>
        {
            if (e is EngineEvent.Server { Event: ServerEvent.UserState us }) deltas.Add(us.Delta);
        });
        engine.Inject(new ServerEvent.Sync(new SyncSnapshot(FakeEngine.SelfSession, "", 0, new ServerConfig(), default, default, 1)));
        clock.Advance(1);
        Assert.Contains(deltas, d => d.Session == 2 && d.AvatarHash is not null);
        var alice = deltas.First(d => d.Session == 2).AvatarHash!;
        Assert.NotNull(AvatarPipeline.Decode(codec, src.Blobs[alice].Span));
        await src.PutBlobAsync(new Libneo.V1.BlobPut { Purpose = Neo.V1.BlobPurpose.Avatar }, ByteString.CopyFromUtf8("me"));
        Assert.True(deltas[^1].Session == FakeEngine.SelfSession && deltas[^1].AvatarHash == BlobHash.Sha256("me"u8));
    });
}
