using System.Numerics;
using System.Threading.Channels;
using Libneo.V1;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Native.Tests;

/// <summary>A core whose SendVoice answers with a scripted code and records frames.</summary>
internal sealed class VoiceCore : INeoCore
{
    private readonly Channel<LibNeoEvent> _events = Channel.CreateUnbounded<LibNeoEvent>();
    public readonly List<(byte Target, ushort Seq, byte Flags, Vector3? Pos, byte[] Opus)> Sent = [];
    public volatile int Rc;
    public volatile ICoreVoiceReceiver? Receiver;

    public ChannelReader<LibNeoEvent> Events => _events.Reader;
    public void Connect(ConnectOptions options) { }
    public void Disconnect() { }
    public void RetryNow() { }
    public long Send(ClientMessage message) => 1;

    public int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus)
    {
        lock (Sent)
        {
            Sent.Add((target, seq, flags, pos, opus.ToArray()));
        }
        return Rc;
    }

    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver) => Receiver = receiver;
    public long BlobGet(ReadOnlySpan<byte> hash) => 1;
    public long BlobPut(BlobPut put, ReadOnlySpan<byte> bytes) => 1;
    public void BlobCancel(long id) { }
    public void Close() { }
    public void Dispose() { }
}

/// <summary>macos/Tests/NeoLiveTests/VoicePortTests.swift.</summary>
public class VoicePortTests
{
    [Fact]
    public void FramesGoToTheCoreAndCodesMap()
    {
        var core = new VoiceCore();
        var port = new LibNeoVoicePort(core);
        byte[] opus = [0x78, 1, 2, 3];
        Assert.Equal(VoiceSendResult.Sent, port.SendVoice(2, 40, 0, null, opus));
        core.Rc = LibNeo.EWait;
        Assert.Equal(VoiceSendResult.Wait, port.SendVoice(0, 42, LibNeo.VoiceTerminator, null, opus));
        Assert.Equal(VoiceSendResult.NotSynced, LibNeoVoicePort.Result(LibNeo.ENotSynced));
        Assert.Equal(VoiceSendResult.NotSynced, LibNeoVoicePort.Result(LibNeo.EClosed));
        var s = core.Sent;
        Assert.Equal(2, s.Count);
        Assert.Equal(2, s[0].Target);
        Assert.Equal(40, s[0].Seq);
        Assert.Equal(opus, s[0].Opus);
        Assert.Equal(1, s[1].Flags);
        Assert.Equal(new VoicePortStats(1, 1, 0, 0), port.Stats);
    }

    [Fact]
    public void OnVoiceReachesTheReceiverOnlyWhileSet()
    {
        var core = new VoiceCore();
        var port = new LibNeoVoicePort(core);
        var sink = new VoiceCollector();
        Assert.Same(port, core.Receiver);
        byte[] opus = [0x78, 9];
        void Deliver() => port.CoreVoice(new CoreVoiceFrame(5, 2, 0, 8, new Vector3(1, 2, 3), opus, 77, true));
        Deliver();
        port.SetVoiceReceiver(sink);
        // Concurrently, as libneo's readers do.
        Parallel.For(0, 8, _ => Deliver());
        port.SetVoiceReceiver(null);
        Deliver();
        var got = sink.Frames;
        Assert.Equal(8, got.Count);
        Assert.All(got, f =>
        {
            Assert.Equal(5u, f.Sender);
            Assert.Equal((byte)VoiceContext.Whisper, f.Context);
            Assert.Equal(opus, f.Opus);
            Assert.Equal(new Vector3(1, 2, 3), f.Pos);
            Assert.True(f.ViaStream);
            Assert.Equal(77ul, f.RecvMonoNs);
        });
        Assert.Equal(8, port.Stats.Received);
    }

    [Fact]
    public void TalkingContextsMatchTheHeader()
    {
        Assert.Equal(2, (byte)VoiceContext.Whisper);
        Assert.Equal(31, (byte)VoiceContext.Loopback);
        Assert.Equal(LibNeo.TargetLoopback, (byte)VoiceContext.Loopback);
    }
}
