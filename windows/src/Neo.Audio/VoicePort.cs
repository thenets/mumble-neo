// The seam between the audio pipeline and the network core (libneo), as
// macos/Sources/NeoAudio/VoicePort.swift:
//
//   TX thread --IVoicePort.SendVoice--> neo_send_voice
//   on_voice  --IVoiceReceiver.VoiceArrived--> inbox --> decode thread
//
// Neo.Audio does not bind libneo: the live engine implements IVoicePort over
// a neo handle and forwards its on_voice callback to the receiver the
// AudioController registers with SetVoiceReceiver.

using System.Numerics;

namespace Neo.Audio;

/// <summary>The T and P bits of a voice frame (libneo.h NEO_VOICE_*).</summary>
[Flags]
public enum VoiceFlags : byte
{
    None = 0,
    /// <summary>Last frame of a talk spurt; the Opus payload is empty.</summary>
    Terminator = 0x1,
    /// <summary>A position comes with the frame.</summary>
    Positional = 0x2,
}

/// <summary>
/// Voice targets for SendVoice (libneo.h NEO_TARGET_*): 0 your channel,
/// 1..30 a VoiceTargetSet id, 31 loopback (the server echoes it back).
/// </summary>
public static class VoiceTarget
{
    public const byte Channel = 0;
    public const byte Loopback = 31;
}

/// <summary>Why a received frame is heard (libneo.h NEO_CONTEXT_*).</summary>
public enum VoiceContext : byte
{
    Normal = 0,
    Shout = 1,
    Whisper = 2,
    Listen = 3,
    Loopback = 31,
}

public static class VoiceContexts
{
    /// <summary>The context for a wire value; unknown values are Normal.</summary>
    public static VoiceContext FromWire(byte wire) => wire switch
    {
        0 or 1 or 2 or 3 or 31 => (VoiceContext)wire,
        _ => VoiceContext.Normal,
    };
}

/// <summary>neo_send_voice's answer.</summary>
public enum VoiceSendResult
{
    /// <summary>Sealed and handed to the transport (NEO_OK).</summary>
    Sent,
    /// <summary>The transport cannot take it now; the frame was dropped (NEO_EWAIT).</summary>
    Wait,
    /// <summary>No session or no E2EE sender key yet (NEO_ENOTSYNCED).</summary>
    NotSynced,
}

/// <summary>One outbound 20 ms frame. The Opus bytes are valid only during the call.</summary>
public readonly ref struct OutboundVoiceFrame(byte target, ushort seq, VoiceFlags flags, Vector3? pos, ReadOnlySpan<byte> opus)
{
    public byte Target { get; } = target;
    /// <summary>10 ms units, +2 per frame.</summary>
    public ushort Seq { get; } = seq;
    public VoiceFlags Flags { get; } = flags;
    /// <summary>x right, y up, z forward, metres; set with Positional.</summary>
    public Vector3? Pos { get; } = pos;
    public ReadOnlySpan<byte> Opus { get; } = opus;
}

/// <summary>
/// One received, decrypted frame, as libneo's neo_voice_frame. The Opus
/// bytes are valid only during the call.
/// </summary>
public readonly ref struct InboundVoiceFrame(
    uint sender, byte context, VoiceFlags flags, ushort seq, Vector3? pos, ReadOnlySpan<byte> opus, ulong recvMonoNs,
    bool viaStream)
{
    public uint Sender { get; } = sender;
    public byte Context { get; } = context;
    public VoiceFlags Flags { get; } = flags;
    public ushort Seq { get; } = seq;
    public Vector3? Pos { get; } = pos;
    public ReadOnlySpan<byte> Opus { get; } = opus;
    /// <summary>libneo's monotonic receive time (compare only with other values of it).</summary>
    public ulong RecvMonoNs { get; } = recvMonoNs;
    /// <summary>It came on the reliable fallback stream rather than as a datagram.</summary>
    public bool ViaStream { get; } = viaStream;
}

/// <summary>
/// Where received voice goes. The AudioController implements it through the
/// inbox; VoiceArrived copies the frame into the lock-protected inbox and
/// returns at once, so it is safe to call from libneo's on_voice on any
/// thread, concurrently. Never call it from a real-time thread.
/// </summary>
public interface IVoiceReceiver
{
    void VoiceArrived(in InboundVoiceFrame frame);
}

/// <summary>The network side of voice; the live engine implements it over libneo.</summary>
public interface IVoicePort
{
    /// <summary>
    /// Seal and send one frame (neo_send_voice). Called from the TX thread
    /// (never a real-time one); must not block.
    /// </summary>
    VoiceSendResult SendVoice(in OutboundVoiceFrame frame);

    /// <summary>Start (or with null stop) delivering received frames to the receiver.</summary>
    void SetVoiceReceiver(IVoiceReceiver? receiver);
}

/// <summary>
/// A port with no network: every sent frame comes straight back as if the
/// server had looped it (sender Session, context loopback). For the audio
/// diagnostics and tests.
/// </summary>
public sealed class LoopbackVoicePort(uint session = 0xFFFF_FFFF) : IVoicePort
{
    private volatile IVoiceReceiver? _receiver;
    private int _sent;
    private int _terminators;

    public uint Session { get; } = session;

    public void SetVoiceReceiver(IVoiceReceiver? receiver) => _receiver = receiver;

    public VoiceSendResult SendVoice(in OutboundVoiceFrame f)
    {
        Interlocked.Increment(ref _sent);
        if ((f.Flags & VoiceFlags.Terminator) != 0) Interlocked.Increment(ref _terminators);
        _receiver?.VoiceArrived(new InboundVoiceFrame(Session, (byte)VoiceContext.Loopback, f.Flags, f.Seq, f.Pos, f.Opus,
            MonoClock.Nanos, false));
        return VoiceSendResult.Sent;
    }

    public int SentFrames => Volatile.Read(ref _sent);
    public int SentTerminators => Volatile.Read(ref _terminators);
}

/// <summary>A received frame's header, copied out of the callback; the payload is in the inbox's slot.</summary>
public readonly record struct ReceivedVoice(
    uint Sender, VoiceContext Context, VoiceFlags Flags, ushort Seq, Vector3? Pos, ulong RecvMonoNs, bool ViaStream)
{
    public static ReceivedVoice From(in InboundVoiceFrame f) =>
        new(f.Sender, VoiceContexts.FromWire(f.Context), f.Flags, f.Seq, f.Pos, f.RecvMonoNs, f.ViaStream);

    public bool IsTerminator => (Flags & VoiceFlags.Terminator) != 0;
}

/// <summary>
/// The lock-protected inbox between on_voice (any thread, concurrently) and
/// the decode thread. Bounded: past Limit frames the oldest are dropped (the
/// decode thread stalled; that audio is stale anyway). Allocation-free: the
/// frames live in preallocated slots of MaxPacket bytes.
/// </summary>
public sealed class VoiceInbox
{
    private readonly object _lock = new();
    private readonly ReceivedVoice[] _headers;
    private readonly int[] _lengths;
    private readonly byte[] _payloads;
    private int _head;
    private int _count;
    private int _dropped;

    public VoiceInbox(int limit = 2048)
    {
        Limit = limit;
        _headers = new ReceivedVoice[limit];
        _lengths = new int[limit];
        _payloads = new byte[limit * OpusVoice.MaxPacket];
    }

    public int Limit { get; }

    public void Push(in InboundVoiceFrame f) => Push(ReceivedVoice.From(f), f.Opus);

    public void Push(in ReceivedVoice v, ReadOnlySpan<byte> opus)
    {
        var len = Math.Min(opus.Length, OpusVoice.MaxPacket);
        lock (_lock)
        {
            if (_count >= Limit)
            {
                _head = (_head + 1) % Limit;
                _count--;
                _dropped++;
            }
            var i = (_head + _count) % Limit;
            _headers[i] = v;
            _lengths[i] = len;
            opus[..len].CopyTo(_payloads.AsSpan(i * OpusVoice.MaxPacket));
            _count++;
        }
    }

    /// <summary>
    /// Take the oldest frame: its header, and its payload copied into
    /// opus (at least MaxPacket bytes); false when empty.
    /// </summary>
    public bool TryTake(out ReceivedVoice v, Span<byte> opus, out int length)
    {
        lock (_lock)
        {
            if (_count == 0)
            {
                v = default;
                length = 0;
                return false;
            }
            var i = _head;
            v = _headers[i];
            length = _lengths[i];
            _payloads.AsSpan(i * OpusVoice.MaxPacket, length).CopyTo(opus);
            _head = (_head + 1) % Limit;
            _count--;
            return true;
        }
    }

    public int Count
    {
        get
        {
            lock (_lock) return _count;
        }
    }

    public int Dropped
    {
        get
        {
            lock (_lock) return _dropped;
        }
    }
}

/// <summary>Bridges IVoiceReceiver to the inbox (safe from any thread).</summary>
public sealed class InboxReceiver(VoiceInbox inbox) : IVoiceReceiver
{
    public VoiceInbox Inbox { get; } = inbox;

    public void VoiceArrived(in InboundVoiceFrame frame) => Inbox.Push(frame);
}
