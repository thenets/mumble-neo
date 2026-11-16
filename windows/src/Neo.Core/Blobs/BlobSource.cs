// Where blobs come from: the server through the live engine (libneo's blob
// streams, at most 4 in flight there too), or FakeBlobSource for the fake
// world and the tests. A port of macos/Sources/NeoKit/Blobs/BlobSource.swift.

using Google.Protobuf;

namespace Neo.Core;

/// <summary>What an uploaded blob is for (neo.v1.BlobPurpose).</summary>
public enum BlobPurpose { Avatar, Comment }

public static class BlobPurposes
{
    public static Neo.V1.BlobPurpose ToProto(this BlobPurpose p) =>
        p == BlobPurpose.Avatar ? Neo.V1.BlobPurpose.Avatar : Neo.V1.BlobPurpose.Comment;
}

/// <summary>A blob call's outcome: the bytes (or, for a put, the stored hash), or why not.</summary>
public abstract record BlobResult
{
    private BlobResult() { }

    public sealed record Ok(ByteString Value) : BlobResult;
    public sealed record Fail(CommandError Error) : BlobResult;
}

/// <summary>Swift's BlobSource. Used from the UI thread, like the engine.</summary>
public interface IBlobSource
{
    /// <summary>The verified bytes of a blob.</summary>
    Task<BlobResult> FetchBlobAsync(ByteString hash);

    /// <summary>Upload; the stored blob's hash on success.</summary>
    Task<BlobResult> PutBlobAsync(Libneo.V1.BlobPut put, ByteString bytes);
}

/// <summary>
/// Blobs in memory. Puts are kept and reported (FakeBlobs makes them the fake
/// user's avatar or comment); FetchDelayMs and Failures script the tests.
/// </summary>
public sealed class FakeBlobSource : IBlobSource
{
    public Dictionary<ByteString, ByteString> Blobs { get; } = [];
    public int FetchDelayMs { get; set; }
    public Dictionary<ByteString, CommandError> Failures { get; set; } = [];
    public List<ByteString> Fetches { get; } = [];
    public int InFlight { get; private set; }
    public int MaxInFlight { get; private set; }

    /// <summary>Called on every put: the request, the bytes and the stored hash.</summary>
    public Action<Libneo.V1.BlobPut, ByteString, ByteString>? OnPut { get; set; }

    public ByteString Add(ByteString data)
    {
        var h = BlobHash.Sha256(data.Span);
        Blobs[h] = data;
        return h;
    }

    public ByteString Add(byte[] data) => Add(ByteString.CopyFrom(data));

    public async Task<BlobResult> FetchBlobAsync(ByteString hash)
    {
        Fetches.Add(hash);
        InFlight += 1;
        MaxInFlight = Math.Max(MaxInFlight, InFlight);
        try
        {
            if (FetchDelayMs > 0) await Task.Delay(FetchDelayMs);
            if (Failures.TryGetValue(hash, out var e)) return new BlobResult.Fail(e);
            if (!Blobs.TryGetValue(hash, out var d)) return new BlobResult.Fail(new CommandError(ResultCode.NotFound, "No such blob."));
            return new BlobResult.Ok(d);
        }
        finally
        {
            InFlight -= 1;
        }
    }

    public Task<BlobResult> PutBlobAsync(Libneo.V1.BlobPut put, ByteString bytes)
    {
        var h = Add(bytes);
        OnPut?.Invoke(put, bytes, h);
        return Task.FromResult<BlobResult>(new BlobResult.Ok(h));
    }
}

/// <summary>
/// The fake world's pictures: drawn avatars for a few of the scenario's
/// people, and your uploads becoming your avatar or comment, as a server
/// would announce them.
/// </summary>
public static class FakeBlobs
{
    /// <summary>Install on a fake engine; without a codec the people keep their initials (nothing to encode with).</summary>
    public static EngineSubscription Install(FakeEngine engine, FakeBlobSource source, IImageCodec? codec)
    {
        var pictures = new SortedDictionary<uint, (uint, uint)> { [2] = (0xF28C38, 0x8E3BC4), [4] = (0x2D9CDB, 0x1ABC9C), [6] = (0xE74C3C, 0xF1C40F) };
        var hashes = new SortedDictionary<uint, ByteString>();
        if (codec is not null)
        {
            foreach (var (s, (a, b)) in pictures)
            {
                if (codec.Encode(Drawn(a, b), "image/png", null) is { } png) hashes[s] = source.Add(png);
            }
        }
        source.OnPut = (put, _, hash) =>
        {
            UserDelta d;
            switch (put.Purpose)
            {
                case Neo.V1.BlobPurpose.Avatar:
                    d = new UserDelta(FakeEngine.SelfSession, AvatarHash: hash);
                    break;
                case Neo.V1.BlobPurpose.Comment:
                    d = new UserDelta(FakeEngine.SelfSession, CommentHash: hash, Comment: "");
                    break;
                default:
                    return;
            }
            engine.Inject(new ServerEvent.UserState(d, FakeEngine.SelfSession, 0));
        };
        return engine.Subscribe(e =>
        {
            if (e is not EngineEvent.Server { Event: ServerEvent.Sync }) return;
            // After the sync is applied (the Mac defers to the next main-actor turn).
            engine.Scheduler.After(0, () =>
            {
                foreach (var (s, h) in hashes) engine.Inject(new ServerEvent.UserState(new UserDelta(s, AvatarHash: h), s, 0));
            });
        });
    }

    /// <summary>A 128 px picture: a diagonal gradient with a soft disc and shoulders, so it reads as a picture, not initials.</summary>
    internal static RgbaImage Drawn(uint a, uint b)
    {
        const int px = 128;
        var img = new RgbaImage(px, px);
        static double C(uint v, int shift) => (v >> shift) & 0xff;
        static bool InEllipse(double x, double y, double ex, double ey, double w, double h)
        {
            double dx = (x - (ex + w / 2)) / (w / 2), dy = (y - (ey + h / 2)) / (h / 2);
            return dx * dx + dy * dy <= 1;
        }
        for (var y = 0; y < px; y++)
        {
            for (var x = 0; x < px; x++)
            {
                var t = (x + y) / (2.0 * (px - 1));
                double r = C(a, 16) + (C(b, 16) - C(a, 16)) * t, g = C(a, 8) + (C(b, 8) - C(a, 8)) * t, bl = C(a, 0) + (C(b, 0) - C(a, 0)) * t;
                // Top-left origin: the head above, the shoulders at the bottom edge.
                if (InEllipse(x + 0.5, y + 0.5, 40, 28, 48, 48) || InEllipse(x + 0.5, y + 0.5, 22, 88, 84, 70))
                {
                    r = r * 0.15 + 255 * 0.85;
                    g = g * 0.15 + 255 * 0.85;
                    bl = bl * 0.15 + 255 * 0.85;
                }
                var p = img.Pixel(x, y);
                p[0] = (byte)Math.Round(r);
                p[1] = (byte)Math.Round(g);
                p[2] = (byte)Math.Round(bl);
                p[3] = 255;
            }
        }
        return img;
    }
}
