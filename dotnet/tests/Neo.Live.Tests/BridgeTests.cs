using System.Numerics;
using System.Threading.Channels;
using Neo.Audio;
using Neo.Core;
using Neo.Native;
using Ln = Libneo.V1;
using Pb = Neo.V1;

namespace Neo.Live.Tests;

/// <summary>A core that records voice sends and lets the test deliver on_voice.</summary>
internal sealed class VoiceCore : INeoCore
{
    public int Rc { get; set; }
    public List<(byte Target, ushort Seq, byte Flags, Vector3? Pos, byte[] Opus)> Sent { get; } = [];
    public ICoreVoiceReceiver? Receiver { get; private set; }

    public ChannelReader<LibNeoEvent> Events { get; } = System.Threading.Channels.Channel.CreateUnbounded<LibNeoEvent>().Reader;
    public void Connect(Ln.ConnectOptions options) { }
    public void Disconnect() { }
    public void RetryNow() { }
    public long Send(Pb.ClientMessage message) => 1;

    public int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus)
    {
        Sent.Add((target, seq, flags, pos, opus.ToArray()));
        return Rc;
    }

    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver) => Receiver = receiver;
    public long BlobGet(ReadOnlySpan<byte> hash) => 1;
    public long BlobPut(Ln.BlobPut put, ReadOnlySpan<byte> bytes) => 1;
    public void BlobCancel(long id) { }
    public void Close() { }
    public void Dispose() { }
}

internal sealed class Collect : IVoiceReceiver
{
    public List<(uint Sender, byte Context, VoiceFlags Flags, ushort Seq, byte[] Opus, ulong Mono, bool ViaStream)> Frames { get; } = [];

    public void VoiceArrived(in InboundVoiceFrame f) =>
        Frames.Add((f.Sender, f.Context, f.Flags, f.Seq, f.Opus.ToArray(), f.RecvMonoNs, f.ViaStream));
}

public class LiveVoicePortTests
{
    [Fact]
    public void FramesGoToTheCoreAndComeBackToTheReceiver()
    {
        var core = new VoiceCore();
        var port = new LiveVoicePort(core);
        Assert.NotNull(core.Receiver);

        byte[] opus = [1, 2, 3];
        Assert.Equal(Neo.Audio.VoiceSendResult.Sent,
            port.SendVoice(new OutboundVoiceFrame(3, 42, VoiceFlags.Positional, new Vector3(1, 2, 3), opus)));
        core.Rc = LibNeo.EWait;
        Assert.Equal(Neo.Audio.VoiceSendResult.Wait, port.SendVoice(new OutboundVoiceFrame(0, 44, VoiceFlags.None, null, opus)));
        core.Rc = LibNeo.ENotSynced;
        Assert.Equal(Neo.Audio.VoiceSendResult.NotSynced, port.SendVoice(new OutboundVoiceFrame(0, 46, VoiceFlags.Terminator, null, [])));
        Assert.Equal((byte)3, core.Sent[0].Target);
        Assert.Equal((ushort)42, core.Sent[0].Seq);
        Assert.Equal((byte)VoiceFlags.Positional, core.Sent[0].Flags);
        Assert.Equal(new Vector3(1, 2, 3), core.Sent[0].Pos);
        Assert.Equal(opus, core.Sent[0].Opus);
        Assert.Equal(new VoicePortStats(1, 1, 1, 0), port.Stats);

        // Nothing registered: dropped (and not counted).
        core.Receiver!.CoreVoice(new CoreVoiceFrame(5, 2, 0, 10, null, opus, 99, false));
        var got = new Collect();
        port.SetVoiceReceiver(got);
        core.Receiver.CoreVoice(new CoreVoiceFrame(5, 2, 1, 10, null, opus, 99, true));
        var f = Assert.Single(got.Frames);
        Assert.Equal((5u, (byte)2, VoiceFlags.Terminator, (ushort)10, 99ul, true), (f.Sender, f.Context, f.Flags, f.Seq, f.Mono, f.ViaStream));
        Assert.Equal(opus, f.Opus);
        Assert.Equal(1, port.Stats.Received);
        port.SetVoiceReceiver(null);
        core.Receiver.CoreVoice(new CoreVoiceFrame(5, 2, 0, 12, null, opus, 99, false));
        Assert.Single(got.Frames);
    }
}

public class AudioBridgeTests
{
    private static (AudioBridge Bridge, ManualScheduler Clock, List<EngineEvent> Events) Make(IAudioBackend? backend, bool capture = true)
    {
        var clock = new ManualScheduler();
        var controller = new AudioController(new LoopbackVoicePort(), backend,
            new AudioController.Options { CaptureEnabled = capture, Threads = false });
        var bridge = new AudioBridge(controller, capture, clock);
        var events = new List<EngineEvent>();
        bridge.OnEvent = events.Add;
        return (bridge, clock, events);
    }

    [Fact]
    public void StartOpensTheMicThenPollsTheLevelAndStopCloses()
    {
        var (bridge, clock, events) = Make(new VirtualAudioBackend());
        bridge.Start();
        Assert.Equal([new MicStatus(MicState.Opening), new MicStatus(MicState.Open)], events.OfType<EngineEvent.Mic>().Select(m => m.Value));
        Assert.Equal(MicState.Open, bridge.MicStatus.State);
        Assert.True(bridge.Controller.Running);
        clock.Advance(AudioBridge.LevelIntervalMs);
        Assert.Single(events.OfType<EngineEvent.Level>());
        // An unchanged level is not published again.
        clock.Advance(AudioBridge.LevelIntervalMs * 3);
        Assert.Single(events.OfType<EngineEvent.Level>());
        bridge.Stop();
        Assert.False(bridge.Controller.Running);
        Assert.Equal(MicStatus.Off, bridge.MicStatus);
        Assert.Equal(0, clock.Pending);
    }

    [Fact]
    public void ListenOnlyStaysOffAndAFailedDeviceSaysWhy()
    {
        var (quiet, _, events) = Make(new VirtualAudioBackend(), capture: false);
        quiet.Start();
        Assert.Empty(events.OfType<EngineEvent.Mic>());
        Assert.Equal(MicStatus.Off, quiet.MicStatus);
        quiet.Stop();

        var (broken, _, _) = Make(backend: null);
        broken.Start();
        Assert.Equal(MicState.Failed, broken.MicStatus.State);
        Assert.Equal(MicProblem.Other, broken.MicStatus.Problem);
        Assert.Equal(MicProblem.Denied, AudioBridge.Problem(new UnauthorizedAccessException()));
        Assert.Equal(MicProblem.NoDevice, AudioBridge.Problem(new AudioDeviceException("no device for capture")));
        Assert.Equal(MicProblem.InUse, AudioBridge.Problem(new AudioDeviceException("the device is in use")));
    }

    [Fact]
    public void SettingsReachTheController()
    {
        var (bridge, _, _) = Make(new VirtualAudioBackend());
        bridge.SetGate(new GateConfig(Neo.Core.GateMode.PttMute, ThresholdDb: -30, ReleaseMs: 250));
        bridge.SetCapture(new CaptureConfig(Auto: false, GainDb: 6));
        bridge.SetTarget(31);
        bridge.SetPushToTalk(true);
        bridge.SetMuted(true);
        bridge.SetBitrate(24_000);
        var t = bridge.Controller.Transmit;
        Assert.Equal(Neo.Audio.GateMode.PttMute, t.Mode);
        Assert.Equal(-30, t.ThresholdDb);
        Assert.Equal(250, t.ReleaseMs);
        Assert.False(t.Auto);
        Assert.Equal(6, t.GainDb);
        Assert.Equal((byte)31, t.Target);
        Assert.True(t.PttDown && t.Muted);
        Assert.Equal(24_000, t.Bitrate);
        bridge.SetDeafened(true);
        Assert.True(bridge.Controller.Deafened);
        bridge.SetDevices(new DeviceSettings(OutputVolume: 0.5, EchoCancellation: false));
        Assert.Equal(0.5f, bridge.Controller.OutputVolume);
        Assert.False(bridge.Controller.EngineConfig.EchoCancellation);
        bridge.SetSelfSession(9);
        Assert.Equal(9u, bridge.Controller.SelfSession);
        bridge.SetSelfSession(null);
        Assert.Equal(0u, bridge.Controller.SelfSession);
        Assert.Equal([("virtual", "Virtual audio device")], bridge.Inputs);
    }

    [Fact]
    public void TalkingContextsMapOneToOne()
    {
        Assert.Equal(Neo.Core.VoiceContext.Shout, AudioBridge.Context(Neo.Audio.VoiceContext.Shout));
        Assert.Equal(Neo.Core.VoiceContext.Whisper, AudioBridge.Context(Neo.Audio.VoiceContext.Whisper));
        Assert.Equal(Neo.Core.VoiceContext.Listen, AudioBridge.Context(Neo.Audio.VoiceContext.Listen));
        Assert.Equal(Neo.Core.VoiceContext.Loopback, AudioBridge.Context(Neo.Audio.VoiceContext.Loopback));
        Assert.Equal(Neo.Core.VoiceContext.Normal, AudioBridge.Context(Neo.Audio.VoiceContext.Normal));
    }
}
