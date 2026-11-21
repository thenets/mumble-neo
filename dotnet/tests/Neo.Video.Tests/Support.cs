using System.Numerics;
using System.Threading.Channels;
using Libneo.V1;
using Neo.Core;
using Neo.Native;
using Neo.V1;
using BlobPut = Libneo.V1.BlobPut;

namespace Neo.Video.Tests;

/// <summary>A core whose camera side is scripted: orders from a function, submits and resets recorded.</summary>
internal sealed class ScriptedCore : INeoCore
{
    private readonly System.Threading.Channels.Channel<LibNeoEvent> _events = System.Threading.Channels.Channel.CreateUnbounded<LibNeoEvent>();
    private uint _token;

    public record Submit(uint Token, int Layer, byte Flags, byte Temporal, byte[] Data);

    /// <summary>The order for each frame (null: the camera is off).</summary>
    public Func<uint, CameraOrder?> Orders { get; set; } = _ => null;

    public List<Submit> Submits { get; } = [];
    public List<uint> DecoderResets { get; } = [];
    public List<ulong> FrameTimes { get; } = [];
    public ICoreCameraReceiver? Receiver { get; private set; }

    public int SubmitCount
    {
        get
        {
            lock (Submits) return Submits.Count;
        }
    }

    public List<Submit> SubmitsCopy()
    {
        lock (Submits) return [.. Submits];
    }

    public ChannelReader<LibNeoEvent> Events => _events.Reader;
    public void Connect(Libneo.V1.ConnectOptions options) { }
    public void Disconnect() { }
    public void RetryNow() { }
    public long Send(ClientMessage message) => 1;
    public int SendVoice(byte target, ushort seq, byte flags, Vector3? pos, ReadOnlySpan<byte> opus) => 0;
    public void SetVoiceReceiver(ICoreVoiceReceiver? receiver) { }
    public long BlobGet(ReadOnlySpan<byte> hash) => 1;
    public long BlobPut(BlobPut put, ReadOnlySpan<byte> bytes) => 1;
    public void BlobCancel(long id) { }
    public void Close() => _events.Writer.TryComplete();
    public void Dispose() => Close();

    public bool CameraEnabled => true;

    public long CameraFrame(ulong captureMonoNs, out CameraOrder order)
    {
        lock (Submits) FrameTimes.Add(captureMonoNs);
        var next = Interlocked.Increment(ref _token);
        if (Orders(next) is not { } o)
        {
            order = default;
            return LibNeo.EState;
        }
        order = o with { Token = o.Token == 0 && o.EncodeCount > 0 ? next : o.Token };
        return order.EncodeCount > 0 ? order.Token : 0;
    }

    public int CameraSubmit(uint token, int layer, byte flags, byte temporal, ReadOnlySpan<byte> data)
    {
        lock (Submits) Submits.Add(new Submit(token, layer, flags, temporal, data.ToArray()));
        return LibNeo.Ok;
    }

    public int CameraDecoderReset(uint session)
    {
        lock (DecoderResets) DecoderResets.Add(session);
        return LibNeo.Ok;
    }

    public void SetCameraReceiver(ICoreCameraReceiver? receiver) => Receiver = receiver;

    /// <summary>An order with these layers (encode and keyframe flags per layer).</summary>
    public static CameraOrder Order(uint configGen, int fps, int temporal, params CameraLayerOrder[] layers) =>
        new(0, 7, configGen, fps, temporal, layers.Length, layers.Count(l => l.Encode),
            layers.Length > 0 ? layers[0] : default, layers.Length > 1 ? layers[1] : default);
}

/// <summary>A sink that keeps what it was given.</summary>
internal sealed class RecordingSink : ICameraFrameSink
{
    private readonly List<(uint Session, int Width, int Height, bool Mirrored, byte Y0)> _frames = [];
    private readonly List<uint> _ended = [];

    public void CameraFrame(uint session, VideoFrame frame)
    {
        lock (_frames) _frames.Add((session, frame.Width, frame.Height, frame.Mirrored, frame.Y[frame.Y.Length / 2]));
        frame.Dispose();
    }

    public void CameraEnded(uint session)
    {
        lock (_frames) _ended.Add(session);
    }

    public List<(uint Session, int Width, int Height, bool Mirrored, byte Y0)> Frames
    {
        get
        {
            lock (_frames) return [.. _frames];
        }
    }

    public List<uint> Ended
    {
        get
        {
            lock (_frames) return [.. _ended];
        }
    }
}

/// <summary>A codec that records what is asked of it and returns fixed bytes.</summary>
internal sealed class FakeCodecs : IVideoCodecFactory
{
    public List<FakeEncoder> Encoders { get; } = [];
    public bool FailNext { get; set; }
    public bool Available => true;
    public string? Reason => null;
    public int TemporalLayers => 3;

    public IVideoEncoder CreateEncoder(VideoEncoderConfig config)
    {
        var e = new FakeEncoder(this, config);
        lock (Encoders) Encoders.Add(e);
        return e;
    }

    public IVideoDecoder CreateDecoder() => throw new NotSupportedException();

    public List<FakeEncoder> EncodersCopy()
    {
        lock (Encoders) return [.. Encoders];
    }
}

internal sealed class FakeEncoder(FakeCodecs owner, VideoEncoderConfig config) : IVideoEncoder
{
    private readonly byte[] _out = [0x82, 0x49, 0x83, 0x42, 0x00];
    private int _n;

    public VideoEncoderConfig Config { get; private set; } = config;
    public List<(uint Bitrate, int Fps)> Reconfigures { get; } = [];
    public List<bool> Keyframes { get; } = [];
    public bool Disposed { get; private set; }

    public void Reconfigure(uint bitrateBps, int fps)
    {
        Reconfigures.Add((bitrateBps, fps));
        Config = Config with { BitrateBps = bitrateBps, Fps = fps };
    }

    public EncodedFrame Encode(VideoFrame frame, long ptsUs, bool keyframe)
    {
        Assert.Equal(Config.Width, frame.Width);
        Assert.Equal(Config.Height, frame.Height);
        Keyframes.Add(keyframe);
        if (owner.FailNext)
        {
            owner.FailNext = false;
            return EncodedFrame.Fail;
        }
        var t = keyframe ? 0 : (_n % 4) switch { 0 => 0, 2 => 1, _ => 2 };
        _n = keyframe ? 1 : _n + 1;
        return new EncodedFrame(EncodeStatus.Encoded, keyframe, t, _out);
    }

    public void Dispose() => Disposed = true;
}

internal static class Wait
{
    public static void Until(Func<bool> cond, int timeoutMs = 10_000, string? what = null)
    {
        var deadline = Environment.TickCount64 + timeoutMs;
        while (!cond())
        {
            if (Environment.TickCount64 > deadline) Assert.Fail($"timed out waiting for {what ?? "the condition"}");
            Thread.Sleep(5);
        }
    }
}
