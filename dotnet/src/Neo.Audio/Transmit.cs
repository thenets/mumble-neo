// The TX thread's work: capture samples at the input device's rate ->
// 48 kHz mono -> 960-sample frames -> AutoLevel / gain + limiter -> Gate ->
// Opus -> IVoicePort.SendVoice, as the web engine's onFrame and VoiceEncoder
// (web/src/engine/core.ts, web/src/audio/encoder.ts), ported from
// macos/Sources/NeoAudio/Transmit.swift:
//   - seq counts 10 ms units, +2 per frame, from a random even start;
//   - when the gate closes, a terminator (empty payload, the next seq) goes
//     out twice, the second copy one frame (20 ms) later, to the spurt's
//     target;
//   - on Wait (or NotSynced) the frame is dropped; seq moves on.
// Not thread-safe: owned by the TX thread (tests drive it directly).
// Allocation-free per frame.

using System.Numerics;

namespace Neo.Audio;

/// <summary>Transmit settings, set from the UI thread.</summary>
public record struct TransmitSettings
{
    public TransmitSettings() { }

    public GateMode Mode { get; set; } = GateMode.Vad;
    public double ThresholdDb { get; set; } = -40;
    public double ReleaseMs { get; set; } = 300;
    public int PreRollFrames { get; set; } = 2;
    /// <summary>Automatic audio: AutoLevel owns the gain, threshold and release.</summary>
    public bool Auto { get; set; } = true;
    /// <summary>Manual input gain, dB (when Auto is off); the learned start gain when on.</summary>
    public double GainDb { get; set; }
    public int Bitrate { get; set; } = OpusVoice.DefaultBitrate;
    /// <summary>Self-mute (or server mute / suppress): nothing is sent.</summary>
    public bool Muted { get; set; }
    /// <summary>Deafened implies muted (as the web: self-deaf sends nothing either).</summary>
    public bool Deafened { get; set; }
    public bool PttDown { get; set; }
    /// <summary>0 your channel, 1..30 a voice target, 31 server loopback.</summary>
    public byte Target { get; set; } = VoiceTarget.Channel;
    public Vector3? Position { get; set; }
    /// <summary>Bump to restart automatic audio from GainDb (a new input device).</summary>
    public int AutoEpoch { get; set; }

    internal readonly bool GateMuted => Muted || Deafened;
}

/// <summary>Levels published by the TX thread (atomics), read by the 20 Hz poll.</summary>
public sealed class TransmitLevels
{
    internal const int OpenBit = 1, ClipBit = 2, VoicedBit = 4, SendingBit = 8;

    /// <summary>Input level after gain, dBFS.</summary>
    public AtomicFloat InputDb { get; } = new((float)GateLevels.FloorDb);
    public AtomicFloat ThresholdDb { get; } = new(-40);
    public AtomicFloat GainDb { get; } = new(0);
    public AtomicFloat NoiseDb { get; } = new(-50);
    private int _flags;
    private int _sent;
    private int _dropped;

    internal void SetFlags(int f) => Volatile.Write(ref _flags, f);
    public bool GateOpen => (Volatile.Read(ref _flags) & OpenBit) != 0;
    public bool Clipping => (Volatile.Read(ref _flags) & ClipBit) != 0;
    public bool Voiced => (Volatile.Read(ref _flags) & VoicedBit) != 0;
    /// <summary>The gate is open and the last frame was accepted by the port: "you are talking".</summary>
    public bool Sending => (Volatile.Read(ref _flags) & SendingBit) != 0;
    internal void CountFrame() => Interlocked.Increment(ref _sent);
    internal void CountDrop() => Interlocked.Increment(ref _dropped);
    public int FramesSent => Volatile.Read(ref _sent);
    public int FramesDropped => Volatile.Read(ref _dropped);
}

public record struct TransmitStats(int FramesEncoded, int Terminators, int Waits, int NotSynced);

public sealed class TransmitPipeline : IDisposable
{
    private readonly Func<IVoicePort?> _port;
    private TransmitSettings _settings = new();
    private readonly Gate _gate = new(new GateOptions());
    private readonly AutoLevel _autoLevel = new();
    private readonly OpusVoiceEncoder _encoder;
    private PushResampler _resampler = new(1);
    private readonly float[] _frame = new float[OpusVoice.FrameSamples];
    private readonly float[] _pcm = new float[OpusVoice.FrameSamples];
    private int _filled;
    private double _lastGainDb;
    private ushort _nextSeq;
    private bool _talking;
    private byte _spurtTarget;
    private Vector3? _spurtPos;
    /// <summary>The second terminator copy, sent with the next frame tick.</summary>
    private (ushort Seq, byte Target, Vector3? Pos)? _pendingTerminator;
    private readonly byte[] _packet = new byte[OpusVoice.MaxPacket];
    private readonly FrameSink _sink;
    private TransmitStats _stats;

    public TransmitPipeline(TransmitLevels levels, Func<IVoicePort?> port, ushort? firstSeq = null)
    {
        Levels = levels;
        _port = port;
        _nextSeq = (ushort)((firstSeq ?? (ushort)Random.Shared.Next(0, 0x10000)) & 0xfffe);
        _encoder = new OpusVoiceEncoder();
        _sink = new FrameSink(this);
        Apply(_settings);
    }

    public TransmitLevels Levels { get; }

    public TransmitStats Stats => _stats;

    public TransmitSettings CurrentSettings => _settings;

    public void Dispose() => _encoder.Dispose();

    public void Apply(TransmitSettings next)
    {
        var old = _settings;
        _settings = next;
        // Automatic audio switched on, or another device: start the analysis
        // over from the gain this device had.
        if (next.Auto && (!old.Auto || next.AutoEpoch != old.AutoEpoch)) _autoLevel.Reset(next.GainDb);
        _encoder.SetBitrate(next.Bitrate);
        ConfigureGate();
    }

    /// <summary>The input device's sample rate (device reopened): start the frame over.</summary>
    public void SetInputRate(double rate)
    {
        _resampler = new PushResampler(rate / OpusVoice.SampleRate);
        _filled = 0;
        if (_gate.Reset()) EndSpurt();
    }

    /// <summary>The learned automatic gain, dB (what a device remembers).</summary>
    public double AutoGainDb => _autoLevel.GainDb;

    private void ConfigureGate()
    {
        // A held voice-target binding transmits like push-to-talk, even in VAD mode.
        var forced = _settings.PttDown && _settings.Target != 0 && _settings.Mode == GateMode.Vad;
        var o = _gate.CurrentOptions with
        {
            Mode = forced ? GateMode.Ptt : _settings.Mode,
            PreRollFrames = _settings.PreRollFrames,
        };
        if (_settings.Auto)
        {
            o.ThresholdDb = _autoLevel.State().ThresholdDb;
            o.ReleaseMs = AutoLevelTuning.AutoReleaseMs;
            o.RequireVoiced = true;
        }
        else
        {
            o.ThresholdDb = _settings.ThresholdDb;
            o.ReleaseMs = _settings.ReleaseMs;
            o.RequireVoiced = false;
        }
        _gate.Configure(o);
        _gate.SetManual(_settings.PttDown, _settings.GateMuted);
    }

    /// <summary>Captured samples at the input rate.</summary>
    public void Feed(ReadOnlySpan<float> samples) => _resampler.Push(samples, _sink);

    private sealed class FrameSink(TransmitPipeline p) : ISampleSink
    {
        public void Write(float s)
        {
            p._frame[p._filled++] = s;
            if (p._filled == OpusVoice.FrameSamples)
            {
                p._filled = 0;
                p.ProcessFrame();
            }
        }
    }

    /// <summary>One 48 kHz frame (bypassing the resampler; the test tone and tests).</summary>
    public void FeedFrame(ReadOnlySpan<float> pcm)
    {
        if (pcm.Length != OpusVoice.FrameSamples) throw new ArgumentException("a voice frame is 960 samples", nameof(pcm));
        pcm.CopyTo(_frame);
        ProcessFrame();
    }

    private void ProcessFrame()
    {
        if (_pendingTerminator is { } t)
        {
            _pendingTerminator = null;
            SendTerminator(t.Seq, t.Target, t.Pos);
        }
        var pcm = _pcm.AsSpan();
        _frame.AsSpan().CopyTo(pcm);
        var gain = _settings.Auto ? _autoLevel.GainDb : _settings.GainDb;
        var voiced = true;
        AutoLevelState? auto = null;
        var peakDb = AutoLevel.FramePeakDb(pcm);
        var clip = peakDb >= GateLevels.ClipDb;
        if (_settings.Auto)
        {
            var a = _autoLevel.Analyse(AutoLevel.AnalysisDb(pcm), null, peakDb, clip);
            auto = a;
            gain = a.GainDb;
            voiced = a.Voiced;
            _gate.Configure(_gate.CurrentOptions with { ThresholdDb = a.ThresholdDb });
        }
        if (gain != 0 || _lastGainDb != 0) AutoLevel.ApplyGain(pcm, gain, _lastGainDb);
        _lastGainDb = gain;
        var db = GateLevels.FrameDb(pcm);
        var d = _gate.Push(pcm, db, voiced);

        Levels.InputDb.Store((float)db);
        Levels.GainDb.Store((float)gain);
        Levels.ThresholdDb.Store((float)(auto?.ThresholdDb ?? _settings.ThresholdDb));
        if (auto is { } au) Levels.NoiseDb.Store((float)au.NoiseDb);

        var sent = false;
        for (var i = 0; i < d.SendCount; i++) sent = EncodeAndSend(_gate.Sent(i)) || sent;
        if (d.Closed) EndSpurt();
        var flags = 0;
        if (d.Open) flags |= TransmitLevels.OpenBit;
        if (clip) flags |= TransmitLevels.ClipBit;
        if (voiced) flags |= TransmitLevels.VoicedBit;
        if (d.Open && sent) flags |= TransmitLevels.SendingBit;
        Levels.SetFlags(flags);
    }

    private bool EncodeAndSend(ReadOnlySpan<float> pcm)
    {
        int n;
        try
        {
            n = _encoder.Encode(pcm, _packet);
        }
        catch (OpusException)
        {
            return false;
        }
        var seq = _nextSeq;
        _nextSeq += 2;
        _talking = true;
        _spurtTarget = _settings.Target;
        _spurtPos = _settings.Position;
        _stats.FramesEncoded++;
        return Send(_spurtTarget, seq, VoiceFlags.None, _spurtPos, n);
    }

    /// <summary>The gate closed: the terminator now and once more 20 ms later.</summary>
    private void EndSpurt()
    {
        if (!_talking) return;
        _talking = false;
        var seq = _nextSeq;
        _nextSeq += 2;
        _stats.Terminators++;
        SendTerminator(seq, _spurtTarget, _spurtPos);
        _pendingTerminator = (seq, _spurtTarget, _spurtPos);
    }

    private void SendTerminator(ushort seq, byte target, Vector3? pos) => Send(target, seq, VoiceFlags.Terminator, pos, 0);

    private bool Send(byte target, ushort seq, VoiceFlags flags, Vector3? pos, int bytes)
    {
        var port = _port();
        if (port is null) return false;
        var f = flags;
        if (pos is not null) f |= VoiceFlags.Positional;
        var r = port.SendVoice(new OutboundVoiceFrame(target, seq, f, pos, _packet.AsSpan(0, bytes)));
        switch (r)
        {
            case VoiceSendResult.Sent:
                Levels.CountFrame();
                return true;
            case VoiceSendResult.Wait:
                _stats.Waits++;
                Levels.CountDrop();
                break;
            case VoiceSendResult.NotSynced:
                _stats.NotSynced++;
                Levels.CountDrop();
                break;
        }
        return false;
    }

    /// <summary>Capture stopped or restarted: close the gate (terminator if it was open).</summary>
    public void Reset()
    {
        _filled = 0;
        _resampler.Reset();
        if (_gate.Reset()) EndSpurt();
    }

    /// <summary>Flush the pending second terminator (on stop).</summary>
    public void FlushTerminator()
    {
        if (_pendingTerminator is { } t)
        {
            _pendingTerminator = null;
            SendTerminator(t.Seq, t.Target, t.Pos);
        }
    }
}
