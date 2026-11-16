// Neo.Audio's IVoicePort over the protocol core: the port of
// macos/Sources/NeoLive/LibNeoVoicePort.swift. The counting and the result
// mapping live in Neo.Native's LibNeoVoicePort; this adapts its types to
// Neo.Audio's:
//
//   TX thread --SendVoice--> LibNeoVoicePort.SendVoice -> neo_send_voice
//                            (sealed on the calling thread, so one thread in order)
//   on_voice  --CoreVoice--> IVoiceReceiver.VoiceArrived (the decode inbox)
//
// Neither direction touches the UI thread, allocates per frame, or runs on a
// real-time audio thread.

using Neo.Audio;
using Neo.Native;
using AudioSendResult = Neo.Audio.VoiceSendResult;
using NativeSendResult = Neo.Native.VoiceSendResult;

namespace Neo.Live;

public sealed class LiveVoicePort : IVoicePort
{
    /// <summary>Registers a LibNeoVoicePort as the core's voice receiver (until the core is closed).</summary>
    public LiveVoicePort(INeoCore core) : this(new LibNeoVoicePort(core)) { }

    public LiveVoicePort(LibNeoVoicePort port)
    {
        ArgumentNullException.ThrowIfNull(port);
        Port = port;
    }

    /// <summary>The native port (its Stats count frames sent, dropped and received).</summary>
    public LibNeoVoicePort Port { get; }

    public AudioSendResult SendVoice(in OutboundVoiceFrame f) =>
        Result(Port.SendVoice(f.Target, f.Seq, (byte)f.Flags, f.Pos, f.Opus));

    public static AudioSendResult Result(NativeSendResult r) => r switch
    {
        NativeSendResult.Sent => AudioSendResult.Sent,
        NativeSendResult.Wait => AudioSendResult.Wait,
        _ => AudioSendResult.NotSynced,
    };

    public void SetVoiceReceiver(IVoiceReceiver? receiver) =>
        Port.SetVoiceReceiver(receiver is null ? null : new Receiver(receiver));

    public VoicePortStats Stats => Port.Stats;

    private sealed class Receiver(IVoiceReceiver inner) : ICoreVoiceReceiver
    {
        public void CoreVoice(in CoreVoiceFrame f) =>
            inner.VoiceArrived(new InboundVoiceFrame(
                f.Sender, f.Context, (VoiceFlags)f.Flags, f.Seq, f.Pos, f.Opus, f.RecvMonoNs, f.ViaStream));
    }
}
