using System.Numerics;
using System.Threading.Channels;
using Libneo.V1;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Native;

/// <summary>
/// What the engine (LiveEngine) needs from the protocol core: <see
/// cref="LibNeoClient"/> over the C ABI, or a scripted fake in tests (Swift's
/// <c>NeoCore</c>). Every call returns at once; the core works asynchronously
/// and reports through <see cref="Events"/>.
/// </summary>
public partial interface INeoCore : IDisposable
{
    /// <summary>Every event, in order. Consumed by one reader (the UI thread).</summary>
    ChannelReader<LibNeoEvent> Events { get; }

    void Connect(ConnectOptions options);

    /// <summary>Never throws.</summary>
    void Disconnect();

    void RetryNow();

    /// <summary>Returns the req id the reply will carry (&gt; 0).</summary>
    long Send(ClientMessage message);

    /// <summary>
    /// neo_send_voice: <see cref="LibNeo.Ok"/>, <see cref="LibNeo.EWait"/>,
    /// <see cref="LibNeo.ENotSynced"/> or another code; never throws. From one
    /// TX thread, in send order; never from a real-time audio thread.
    /// </summary>
    int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus);

    /// <summary>Where on_voice goes (null: dropped).</summary>
    void SetVoiceReceiver(ICoreVoiceReceiver? receiver);

    long BlobGet(ReadOnlySpan<byte> hash);

    long BlobPut(BlobPut put, ReadOnlySpan<byte> bytes);

    void BlobCancel(long id);

    /// <summary>Frees the client: after this, no event or callback arrives.</summary>
    void Close();
}

/// <summary>
/// One received, decrypted frame (libneo's <c>neo_voice_frame</c>). A ref
/// struct over libneo's buffers: valid only during <see
/// cref="ICoreVoiceReceiver.CoreVoice"/>, and passing it allocates nothing.
/// </summary>
public readonly ref struct CoreVoiceFrame
{
    public CoreVoiceFrame(uint sender, byte context, byte flags, ushort seq, Vector3? pos,
        ReadOnlySpan<byte> opus, ulong recvMonoNs, bool viaStream)
    {
        Sender = sender;
        Context = context;
        Flags = flags;
        Seq = seq;
        Pos = pos;
        Opus = opus;
        RecvMonoNs = recvMonoNs;
        ViaStream = viaStream;
    }

    public uint Sender { get; }

    /// <summary>NEO_CONTEXT_* (<see cref="VoiceContext"/>).</summary>
    public byte Context { get; }

    /// <summary>NEO_VOICE_TERMINATOR | NEO_VOICE_POSITIONAL.</summary>
    public byte Flags { get; }

    /// <summary>In 10 ms units (+2 per 20 ms frame), wrapping.</summary>
    public ushort Seq { get; }

    public Vector3? Pos { get; }

    /// <summary>One 20 ms Opus packet; empty for a terminator.</summary>
    public ReadOnlySpan<byte> Opus { get; }

    /// <summary>QueryPerformanceCounter (Windows) or CLOCK_UPTIME_RAW (macOS) nanoseconds.</summary>
    public ulong RecvMonoNs { get; }

    public bool ViaStream { get; }
}

/// <summary>
/// Where on_voice goes. Called on libneo's threads, possibly concurrently:
/// copy the frame and return at once (Neo.Audio's inbox does). Must not throw
/// (an exception is swallowed at the native boundary and the frame is lost).
/// </summary>
public interface ICoreVoiceReceiver
{
    void CoreVoice(in CoreVoiceFrame frame);
}

/// <summary>Why a received frame is heard (NEO_CONTEXT_*).</summary>
public enum VoiceContext : byte
{
    Normal = LibNeo.ContextNormal,
    Shout = LibNeo.ContextShout,
    Whisper = LibNeo.ContextWhisper,
    Listen = LibNeo.ContextListen,
    Loopback = LibNeo.ContextLoopback,
}
