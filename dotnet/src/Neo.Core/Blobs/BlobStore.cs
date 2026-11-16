// The views' blobs: avatars and long comments by hash, observable, so an
// avatar redraws when its picture arrives. A port of
// macos/Sources/NeoKit/Blobs/BlobStore.swift. Order of lookup: the bytes in
// memory, the cache (disk, or memory when ephemeral), then the server, with
// at most 4 fetches in flight (libneo enforces the same) and one fetch per
// hash however many views ask. A failed fetch is tried again when asked for
// after RetryAfter (a reconnect, a roster change), never in a loop.
//
// Threading: like AppModel, a BlobStore is used from one thread (the UI
// thread); cache reads run on the thread pool and come back to it through
// the SynchronizationContext.

using System.ComponentModel;
using Google.Protobuf;

namespace Neo.Core;

public abstract record BlobPhase
{
    private BlobPhase() { }

    public sealed record Loading : BlobPhase;
    public sealed record Ready : BlobPhase;
    public sealed record Failed(string Why) : BlobPhase;

    public static readonly BlobPhase LoadingPhase = new Loading();
    public static readonly BlobPhase ReadyPhase = new Ready();
}

/// <summary>Raised when a hash's phase changes (what an avatar view listens for).</summary>
public sealed class BlobPhaseChangedEventArgs(ByteString hash) : EventArgs
{
    public ByteString Hash { get; } = hash;
}

public sealed class BlobStore : INotifyPropertyChanged
{
    private readonly Dictionary<ByteString, BlobPhase> _phases = [];
    private readonly Dictionary<ByteString, byte[]> _bytes = [];
    private readonly Dictionary<ByteString, RgbaImage> _images = [];
    private readonly LinkedList<ByteString> _lru = [];
    private readonly Dictionary<ByteString, DateTime> _failedAt = [];
    private readonly Queue<ByteString> _queue = [];
    private int _inFlight;
    private long _memoryUsed;

    public BlobStore(IBlobCache cache, IBlobSource? source, IImageCodec? codec = null)
    {
        Cache = cache;
        Source = source;
        Codec = codec;
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    /// <summary>A hash's phase changed (its bytes arrived, or failed, or were evicted).</summary>
    public event EventHandler<BlobPhaseChangedEventArgs>? PhaseChanged;

    public IBlobCache Cache { get; }
    public IBlobSource? Source { get; set; }

    /// <summary>Decodes pictures for Image(); without one, Image() is always null.</summary>
    public IImageCodec? Codec { get; }

    public int MaxInFlight { get; } = 4;
    public TimeSpan RetryAfter { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>Called once per hash when its bytes arrive (cache or server); test mode reports it.</summary>
    public Action<ByteString, byte[], bool>? OnLoaded { get; set; }

    /// <summary>A picture the avatar dialog opens with (test mode's avatar-dialog), taken once.</summary>
    public string? PendingAvatarFile { get; set; }

    /// <summary>Bytes kept in memory, at most (the cache holds the rest).</summary>
    public long MemoryCap { get; set; } = 16 << 20;

    /// <summary>What the views read: per hash, its phase.</summary>
    public IReadOnlyDictionary<ByteString, BlobPhase> Phases => _phases;

    private void SetPhase(ByteString hash, BlobPhase? phase)
    {
        if (phase is null) _phases.Remove(hash);
        else _phases[hash] = phase;
        PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(Phases)));
        PhaseChanged?.Invoke(this, new BlobPhaseChangedEventArgs(hash));
    }

    // reading

    public BlobPhase? Phase(ByteString hash) => _phases.GetValueOrDefault(hash);

    /// <summary>The bytes, when loaded.</summary>
    public byte[]? Data(ByteString hash) => _bytes.GetValueOrDefault(hash);

    /// <summary>The picture, when loaded and decodable (at most 256 px).</summary>
    public RgbaImage? Image(ByteString hash)
    {
        if (Phase(hash) is not BlobPhase.Ready || Codec is null) return null;
        if (_images.TryGetValue(hash, out var i)) return i;
        if (!_bytes.TryGetValue(hash, out var d) || AvatarPipeline.Decode(Codec, d) is not { } img) return null;
        _images[hash] = img;
        return img;
    }

    /// <summary>The text (UTF-8), when loaded.</summary>
    public string? Text(ByteString hash) =>
        Phase(hash) is BlobPhase.Ready && _bytes.TryGetValue(hash, out var d) ? System.Text.Encoding.UTF8.GetString(d) : null;

    // loading

    /// <summary>Make sure a blob is (being) loaded. Idempotent; cheap to call from every view.</summary>
    public void Request(ByteString hash)
    {
        if (hash.Length != 32) return;
        switch (Phase(hash))
        {
            case BlobPhase.Ready or BlobPhase.Loading:
                return;
            case BlobPhase.Failed:
                if (_failedAt.TryGetValue(hash, out var t) && DateTime.UtcNow - t < RetryAfter) return;
                break;
        }
        SetPhase(hash, BlobPhase.LoadingPhase);
        _ = LookUpAsync(hash);
    }

    private async Task LookUpAsync(ByteString hash)
    {
        var cache = Cache;
        var hit = await Task.Run(() => cache.Get(hash));
        if (hit is not null)
        {
            Loaded(hash, hit, true);
        }
        else
        {
            _queue.Enqueue(hash);
            Pump();
        }
    }

    /// <summary>Forget failures so the next request fetches again (after a reconnect).</summary>
    public void RetryFailed()
    {
        _failedAt.Clear();
        foreach (var h in _phases.Where(p => p.Value is BlobPhase.Failed).Select(p => p.Key).ToList()) SetPhase(h, null);
    }

    /// <summary>Retry what failed each time the engine (re)connects.</summary>
    public EngineSubscription Watch(IEngine engine) => engine.Subscribe(e =>
    {
        if (e is EngineEvent.Status { Value: ConnectionStatus.Connected }) RetryFailed();
    });

    private void Pump()
    {
        while (_inFlight < MaxInFlight && _queue.Count > 0)
        {
            var hash = _queue.Dequeue();
            if (Source is not { } source)
            {
                Fail(hash, "Not connected.");
                continue;
            }
            _inFlight += 1;
            _ = FetchAsync(source, hash);
        }
    }

    private async Task FetchAsync(IBlobSource source, ByteString hash)
    {
        var r = await source.FetchBlobAsync(hash);
        _inFlight -= 1;
        switch (r)
        {
            case BlobResult.Ok(var d):
                if (BlobHash.Sha256(d.Span) == hash)
                {
                    var bytes = d.ToByteArray();
                    Loaded(hash, bytes, false);
                    var cache = Cache;
                    _ = Task.Run(() => cache.Put(hash, bytes));
                }
                else
                {
                    Fail(hash, "The server sent something else.");
                }
                break;
            case BlobResult.Fail(var e):
                Fail(hash, e.Message.Length == 0 ? e.Code.RawValue() : e.Message);
                break;
        }
        Pump();
    }

    private void Loaded(ByteString hash, byte[] d, bool fromCache)
    {
        Keep(hash, d);
        _failedAt.Remove(hash);
        SetPhase(hash, BlobPhase.ReadyPhase);
        OnLoaded?.Invoke(hash, d, fromCache);
    }

    private void Fail(ByteString hash, string why)
    {
        _failedAt[hash] = DateTime.UtcNow;
        SetPhase(hash, new BlobPhase.Failed(why));
    }

    private void Keep(ByteString hash, byte[] d)
    {
        if (!_bytes.ContainsKey(hash)) _memoryUsed += d.Length;
        _bytes[hash] = d;
        _lru.Remove(hash);
        _lru.AddLast(hash);
        while (_memoryUsed > MemoryCap && _lru.Count > 1)
        {
            var old = _lru.First!.Value;
            _lru.RemoveFirst();
            if (_bytes.Remove(old, out var gone)) _memoryUsed -= gone.Length;
            _images.Remove(old);
            SetPhase(old, null);
        }
    }

    // uploading

    /// <summary>
    /// Upload one of yours; on success the bytes are kept under the stored
    /// hash (so your new avatar shows at once) and the hash is returned.
    /// </summary>
    public async Task<BlobResult> PutAsync(BlobPurpose purpose, string mime, byte[] data, uint target = 0)
    {
        if (Source is not { } source) return new BlobResult.Fail(new CommandError(ResultCode.Disconnected, "Not connected."));
        var p = new Libneo.V1.BlobPut { Purpose = purpose.ToProto(), TargetId = target, Mime = mime };
        var r = await source.PutBlobAsync(p, ByteString.CopyFrom(data));
        if (r is BlobResult.Ok(var hash) && BlobHash.Sha256(data) == hash)
        {
            Loaded(hash, data, false);
            var cache = Cache;
            _ = Task.Run(() => cache.Put(hash, data));
        }
        return r;
    }
}

/// <summary>
/// How a comment is saved: inline in UserState when short, as a COMMENT blob
/// when longer than the server's inline_text_threshold (the web's
/// CommentEditorDialog).
/// </summary>
public abstract record CommentPlan
{
    private CommentPlan() { }

    public sealed record Inline(string Text) : CommentPlan;

    /// <summary>The UTF-8 bytes to upload (a ByteString, so plans compare by value).</summary>
    public sealed record Blob(ByteString Data) : CommentPlan;

    public const int DefaultInline = 128;

    public static CommentPlan Plan(string text, uint inlineThreshold)
    {
        var v = text.Trim().Length == 0 ? "" : text;
        var limit = inlineThreshold > 0 ? (int)inlineThreshold : DefaultInline;
        var bytes = System.Text.Encoding.UTF8.GetBytes(v);
        return bytes.Length > limit ? new Blob(ByteString.CopyFrom(bytes)) : new Inline(v);
    }
}
