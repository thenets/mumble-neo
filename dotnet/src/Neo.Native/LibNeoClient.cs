using System.Numerics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading.Channels;
using Google.Protobuf;
using Libneo.V1;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Native;

/// <summary>
/// A thin, safe wrapper over one libneo client handle (Swift's
/// <c>LibNeoClient</c>): it owns the handle and the callback context, and
/// turns <c>on_event</c> into a <see cref="Channel{T}"/>. The engine builds on
/// it; it holds no UI state.
/// </summary>
/// <remarks>
/// The callbacks are <c>[UnmanagedCallersOnly]</c> statics that find this
/// client's <see cref="CallbackBox"/> through a <see cref="GCHandle"/> passed as
/// <c>ctx</c>; the handle is freed only after <c>neo_client_free</c> has
/// returned (no callback in flight, none to come). A callback never lets an
/// exception reach native code. The library itself is never unloaded.
/// </remarks>
public sealed unsafe partial class LibNeoClient : INeoCore
{
    /// <summary><c>neo_version()</c>.</summary>
    public static string Version => LibNeo.Version;

    private readonly Lock _lock = new();
    private readonly CallbackBox _box;
    private GCHandle _ctx;
    private long _handle; // 0 once freed

    /// <summary>
    /// Creates a client (<c>neo_client_new</c>). The first event is a Status in
    /// PHASE_IDLE. <paramref name="signer"/> answers the <c>sign</c> callback;
    /// without one every connection attempt fails with "sign-failed".
    /// </summary>
    /// <exception cref="LibNeoException">The config was refused.</exception>
    public LibNeoClient(ClientConfig config, ISigner? signer = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        _box = new CallbackBox(signer);
        _ctx = GCHandle.Alloc(_box);
        var cb = new NeoCallbacks
        {
            Ctx = GCHandle.ToIntPtr(_ctx),
            OnEvent = &OnEvent,
            OnVoice = &OnVoice,
            Sign = &OnSign,
        };
        var cfg = config.ToByteArray();
        long h;
        fixed (byte* p = cfg)
        {
            h = LibNeo.neo_client_new(p, (nuint)cfg.Length, &cb);
        }
        if (h <= 0)
        {
            _ctx.Free();
            _box.Events.Writer.TryComplete();
            GC.SuppressFinalize(this);
            throw new LibNeoException(h == 0 ? LibNeo.EInval : h);
        }
        _handle = h;
        if (config.Camera)
        {
            // Before any neo_connect: camera-v1 goes in Hello only with these registered.
            var ccb = new NeoCameraCallbacks
            {
                Size = (nuint)sizeof(NeoCameraCallbacks),
                Ctx = GCHandle.ToIntPtr(_ctx),
                OnCameraFrame = &OnCameraFrame,
            };
            var rc = LibNeo.neo_camera_set_callbacks(h, &ccb);
            if (rc < 0)
            {
                Close();
                throw new LibNeoException(rc);
            }
            CameraEnabled = true;
        }
    }

    ~LibNeoClient() => Close();

    /// <summary>
    /// Every event, in the order the core sent it, for one reader. Never blocks
    /// the dispatcher (unbounded: the core already bounds its own queue). Ends
    /// when the client is closed.
    /// </summary>
    public ChannelReader<LibNeoEvent> Events => _box.Events.Reader;

    /// <summary>
    /// Frees the client (<c>neo_client_free</c>): waits for callbacks in flight
    /// and completes <see cref="Events"/>. Idempotent. Never call it from a
    /// callback (it would deadlock).
    /// </summary>
    public void Close()
    {
        long h;
        lock (_lock)
        {
            h = _handle;
            _handle = 0;
        }
        if (h <= 0)
        {
            return;
        }
        LibNeo.neo_client_free(h);
        _box.Voice = null;
        _box.Camera = null;
        _box.Events.Writer.TryComplete();
        _ctx.Free();
        GC.SuppressFinalize(this);
    }

    public void Dispose() => Close();

    private long Handle()
    {
        lock (_lock)
        {
            return _handle > 0 ? _handle : throw new LibNeoException(LibNeo.EClosed);
        }
    }

    /// <summary>The lowest level of <see cref="LibNeoEvent.LogEvent"/>s delivered.</summary>
    public void SetLogLevel(LogLevel level) =>
        LibNeoException.Check(LibNeo.neo_set_log_level(Handle(), (int)level));

    /// <summary>Test hook: the core answers with a log event "echo: &lt;text&gt;".</summary>
    public void DebugEcho(string text) =>
        LibNeoException.Check(LibNeo.neo_debug_echo(Handle(), text));

    // ---- INeoCore ----

    public void Connect(ConnectOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        var pb = options.ToByteArray();
        var h = Handle();
        fixed (byte* p = pb)
        {
            LibNeoException.Check(LibNeo.neo_connect(h, p, (nuint)pb.Length));
        }
    }

    public void Disconnect()
    {
        long h;
        lock (_lock)
        {
            h = _handle;
        }
        if (h > 0)
        {
            LibNeo.neo_disconnect(h);
        }
    }

    public void RetryNow() => LibNeoException.Check(LibNeo.neo_retry_now(Handle()));

    public long Send(ClientMessage message)
    {
        ArgumentNullException.ThrowIfNull(message);
        var pb = message.ToByteArray();
        var h = Handle();
        fixed (byte* p = pb)
        {
            return LibNeoException.Check(LibNeo.neo_send(h, p, (nuint)pb.Length));
        }
    }

    public int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus)
    {
        long h;
        lock (_lock)
        {
            h = _handle;
        }
        if (h <= 0)
        {
            return LibNeo.EClosed;
        }
        fixed (byte* o = opus)
        {
            if (pos is { } v)
            {
                var xyz = stackalloc float[3] { v.X, v.Y, v.Z };
                return LibNeo.neo_send_voice(h, target, seq, flags, xyz, o, (nuint)opus.Length);
            }
            return LibNeo.neo_send_voice(h, target, seq, flags, null, o, (nuint)opus.Length);
        }
    }

    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver)
    {
        lock (_lock)
        {
            if (_handle > 0)
            {
                _box.Voice = receiver;
            }
        }
    }

    public long BlobGet(ReadOnlySpan<byte> hash)
    {
        if (hash.Length != 32)
        {
            throw new LibNeoException(LibNeo.EInval);
        }
        var h = Handle();
        fixed (byte* p = hash)
        {
            return LibNeoException.Check(LibNeo.neo_blob_get(h, p));
        }
    }

    public long BlobPut(BlobPut put, ReadOnlySpan<byte> bytes)
    {
        ArgumentNullException.ThrowIfNull(put);
        var pb = put.ToByteArray();
        var h = Handle();
        fixed (byte* p = pb)
        fixed (byte* b = bytes)
        {
            return LibNeoException.Check(LibNeo.neo_blob_put(h, p, (nuint)pb.Length, b, (nuint)bytes.Length));
        }
    }

    public void BlobCancel(long id) => LibNeoException.Check(LibNeo.neo_blob_cancel(Handle(), id));

    // ---- callbacks (libneo threads) ----

    /// <summary>What the C callbacks reach through ctx.</summary>
    private sealed class CallbackBox(ISigner? signer)
    {
        public readonly Channel<LibNeoEvent> Events = Channel.CreateUnbounded<LibNeoEvent>(new UnboundedChannelOptions
        {
            SingleWriter = true,
            // Never run the reader's continuation on libneo's dispatcher thread.
            AllowSynchronousContinuations = false,
        });

        public readonly ISigner? Signer = signer;

        /// <summary>Read lock-free on every frame; written rarely.</summary>
        public volatile ICoreVoiceReceiver? Voice;

        /// <summary>Read lock-free on every camera frame; written rarely.</summary>
        public volatile ICoreCameraReceiver? Camera;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static CallbackBox? Box(nint ctx) =>
        ctx == 0 ? null : GCHandle.FromIntPtr(ctx).Target as CallbackBox;

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvCdecl)])]
    private static void OnEvent(nint ctx, int kind, byte* pb, nuint len)
    {
        try
        {
            var box = Box(ctx);
            if (box is null)
            {
                return;
            }
            var payload = pb == null ? ReadOnlySpan<byte>.Empty : new ReadOnlySpan<byte>(pb, checked((int)len));
            box.Events.Writer.TryWrite(LibNeoEvent.Decode(kind, payload));
        }
        catch
        {
            // Never into native code.
        }
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvCdecl)])]
    private static void OnVoice(nint ctx, NeoVoiceFrame* f)
    {
        try
        {
            if (f == null || Box(ctx)?.Voice is not { } receiver)
            {
                return;
            }
            Vector3? pos = f->Pos == null ? null : new Vector3(f->Pos[0], f->Pos[1], f->Pos[2]);
            var opus = f->Opus == null ? ReadOnlySpan<byte>.Empty : new ReadOnlySpan<byte>(f->Opus, checked((int)f->OpusLen));
            receiver.CoreVoice(new CoreVoiceFrame(f->Sender, f->Context, f->Flags, f->Seq, pos, opus,
                f->RecvMonoNs, f->ViaStream != 0));
        }
        catch
        {
            // Never into native code; the frame is lost.
        }
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvCdecl)])]
    private static int OnSign(nint ctx, byte* msg, nuint len, byte* outSig)
    {
        try
        {
            if (outSig == null || Box(ctx)?.Signer is not { } signer)
            {
                return -1;
            }
            var message = msg == null ? ReadOnlySpan<byte>.Empty : new ReadOnlySpan<byte>(msg, checked((int)len));
            Span<byte> sig = stackalloc byte[64];
            if (!signer.TrySign(message, sig))
            {
                return -1;
            }
            sig.CopyTo(new Span<byte>(outSig, 64));
            return 0;
        }
        catch
        {
            return -1;
        }
    }
}
