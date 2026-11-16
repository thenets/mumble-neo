using System.Numerics;

namespace Neo.Native;

/// <summary>What happened to one outgoing frame (Neo.Audio's VoiceSendResult, as NeoAudio's).</summary>
public enum VoiceSendResult
{
    Sent,
    /// <summary>Dropped (transport or E2EE busy): carry on with the next frame.</summary>
    Wait,
    /// <summary>No session yet (or another error): nothing went out.</summary>
    NotSynced,
}

/// <summary>Counters of a <see cref="LibNeoVoicePort"/>.</summary>
public readonly record struct VoicePortStats(long Sent, long Waits, long NotSynced, long Received);

/// <summary>
/// The voice path over the protocol core (Swift's <c>LibNeoVoicePort</c>):
/// <code>
///   TX thread --SendVoice--> INeoCore.SendVoice (neo_send_voice: sealed on
///                            the calling thread, so one thread in order)
///   on_voice  --CoreVoice--> the receiver (the decode inbox)
/// </code>
/// Neither direction touches the UI thread or allocates per frame, and
/// neither may run on a real-time audio thread. Neo.Audio's VoicePort adapts
/// onto this.
/// </summary>
public sealed class LibNeoVoicePort : ICoreVoiceReceiver
{
    private readonly INeoCore _core;
    private volatile ICoreVoiceReceiver? _receiver;
    private long _sent, _waits, _notSynced, _received;

    /// <summary>Registers itself as the core's voice receiver (until the core is closed).</summary>
    public LibNeoVoicePort(INeoCore core)
    {
        ArgumentNullException.ThrowIfNull(core);
        _core = core;
        core.SetVoiceReceiver(this);
    }

    public VoiceSendResult SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus)
    {
        var r = Result(_core.SendVoice(target, seq, flags, pos, opus));
        switch (r)
        {
            case VoiceSendResult.Sent: Interlocked.Increment(ref _sent); break;
            case VoiceSendResult.Wait: Interlocked.Increment(ref _waits); break;
            default: Interlocked.Increment(ref _notSynced); break;
        }
        return r;
    }

    /// <summary>neo_send_voice's code as a send result.</summary>
    public static VoiceSendResult Result(int rc) => rc switch
    {
        LibNeo.Ok => VoiceSendResult.Sent,
        LibNeo.EWait => VoiceSendResult.Wait,
        _ => VoiceSendResult.NotSynced,
    };

    /// <summary>Where received frames go (null: dropped).</summary>
    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver) => _receiver = receiver;

    public void CoreVoice(in CoreVoiceFrame frame)
    {
        if (_receiver is not { } r)
        {
            return;
        }
        Interlocked.Increment(ref _received);
        r.CoreVoice(in frame);
    }

    public VoicePortStats Stats => new(
        Interlocked.Read(ref _sent), Interlocked.Read(ref _waits),
        Interlocked.Read(ref _notSynced), Interlocked.Read(ref _received));
}
