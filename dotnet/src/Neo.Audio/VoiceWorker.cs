// The two worker threads and the state they share with the UI thread. Port
// of macos/Sources/NeoAudio/VoiceWorker.swift.
//
//   TX thread:     capture ring (or the test tone) -> TransmitPipeline -> IVoicePort
//   decode thread: inbox -> ReceivePipeline -> slot rings; the recorder tap -> WAV
//
// Settings travel UI -> workers under a lock with a version number (a worker
// re-applies when the version moved); levels and talking travel back
// through atomics (TransmitLevels, TalkingBoard). Each step is also callable
// directly, without threads, so tests can pump the whole pipeline with their
// own clock.

namespace Neo.Audio;

/// <summary>Everything the UI thread tells the workers.</summary>
public sealed record WorkerConfig
{
    public TransmitSettings Tx { get; init; } = new();
    public ListenSettings Listen { get; init; } = new();
    public double InputRate { get; init; } = 48_000;
    public double OutputRate { get; init; } = 48_000;
    public double? ToneHz { get; init; }
    /// <summary>Encode, then decode locally (no network).</summary>
    public bool LocalLoopback { get; init; }
    internal int Version { get; init; }
}

public sealed class VoiceWorker : IDisposable
{
    /// <summary>The sender id local loopback frames come back with.</summary>
    public const uint LocalLoopbackSession = 0xFFFF_FFFF;
    private const int BufSamples = 8192;

    private readonly object _configLock = new();
    private WorkerConfig _config;
    private readonly IVoicePort _port;

    // TX thread state.
    private readonly TransmitPipeline _tx;
    private int _txVersion = -1;
    private double _txInputRate;
    private SineSource? _txTone;
    private double _txToneAt;
    private readonly float[] _txBuf = new float[BufSamples];
    private readonly float[] _toneFrame = new float[OpusVoice.FrameSamples];
    private volatile bool _useLoopback;

    // Decode thread state.
    private int _rxVersion = -1;
    private double _rxOutputRate = 48_000;
    private WavWriter? _recorder;
    private SpscRing? _recordRing;
    private readonly float[] _recBuf = new float[BufSamples];

    private long _txSteps, _rxSteps;
    private volatile bool _stopFlag;
    private Thread? _txThread;
    private Thread? _rxThread;

    public VoiceWorker(IVoicePort port, CaptureStorage capture, MixerStorage mixer, WorkerConfig config)
    {
        _port = port;
        Capture = capture;
        Mixer = mixer;
        _config = config;
        Loopback = new LoopbackVoicePort(LocalLoopbackSession);
        Rx = new ReceivePipeline(mixer, Board, config.OutputRate);
        _tx = new TransmitPipeline(Levels, () => _useLoopback ? Loopback : _port);
    }

    public CaptureStorage Capture { get; }
    public MixerStorage Mixer { get; }
    public TalkingBoard Board { get; } = new();
    public TransmitLevels Levels { get; } = new();
    public VoiceInbox Inbox { get; } = new();
    public LoopbackVoicePort Loopback { get; }
    public ReceivePipeline Rx { get; }

    public void Update(Func<WorkerConfig, WorkerConfig> change)
    {
        lock (_configLock)
        {
            var next = change(_config);
            _config = next with { Version = unchecked(_config.Version + 1) };
        }
    }

    public WorkerConfig Current
    {
        get
        {
            lock (_configLock) return _config;
        }
    }

    /// <summary>Tap the mixed output (call before any device starts rendering).</summary>
    public void EnableRecordTap() => _recordRing ??= Mixer.EnableRecording(1 << 17);

    /// <summary>Write the tap to a WAV file (before the threads start). Until then the tap's samples are discarded.</summary>
    public void OpenRecorder(string path, int rate)
    {
        _recordRing?.Skip(_recordRing.AvailableToRead());
        _recorder = new WavWriter(path, rate);
    }

    /// <summary>Close the WAV file (after StopThreads); returns its path.</summary>
    public string? FinishRecording()
    {
        DrainRecorder();
        var path = _recorder?.Path;
        _recorder?.Close();
        _recorder = null;
        return path;
    }

    // Threads.

    public void StartThreads()
    {
        if (_txThread is not null) return;
        _stopFlag = false;
        _txThread = new Thread(() =>
        {
            while (!_stopFlag)
            {
                TxStep(MonoClock.Millis);
                Thread.Sleep(4);
            }
            _tx.FlushTerminator();
        }) { Name = "neo.audio.tx", IsBackground = true, Priority = ThreadPriority.AboveNormal };
        _rxThread = new Thread(() =>
        {
            while (!_stopFlag)
            {
                RxStep(MonoClock.Millis);
                Thread.Sleep(2);
            }
        }) { Name = "neo.audio.decode", IsBackground = true, Priority = ThreadPriority.AboveNormal };
        _txThread.Start();
        _rxThread.Start();
    }

    public void StopThreads()
    {
        if (_txThread is null) return;
        _stopFlag = true;
        _txThread.Join();
        _rxThread?.Join();
        _txThread = null;
        _rxThread = null;
    }

    public void Dispose()
    {
        StopThreads();
        _tx.Dispose();
    }

    // TX step.

    /// <summary>Apply settings, then move whatever was captured (or the tone's share of the elapsed time) through the pipeline.</summary>
    public void TxStep(double now)
    {
        Interlocked.Increment(ref _txSteps);
        WorkerConfig? cfg = null;
        lock (_configLock)
        {
            if (_config.Version != _txVersion) cfg = _config;
        }
        if (cfg is not null)
        {
            _txVersion = cfg.Version;
            _tx.Apply(cfg.Tx);
            _useLoopback = cfg.LocalLoopback;
            Loopback.SetVoiceReceiver(cfg.LocalLoopback ? new InboxReceiver(Inbox) : null);
            if (cfg.InputRate != _txInputRate)
            {
                _txInputRate = cfg.InputRate;
                _tx.SetInputRate(cfg.InputRate);
            }
            if (cfg.ToneHz is { } hz)
            {
                if (_txTone?.Freq != hz)
                {
                    _txTone = new SineSource(hz, 0.3f);
                    _txToneAt = now;
                }
            }
            else
            {
                _txTone = null;
            }
        }
        if (_txTone is { } tone)
        {
            // The tone replaces the microphone: drop what was captured.
            Capture.Ring.Skip(Capture.Ring.AvailableToRead());
            var due = (int)((now - _txToneAt) * 48);
            var frames = due / OpusVoice.FrameSamples;
            for (var i = 0; i < frames; i++)
            {
                tone.Fill(_toneFrame);
                _tx.FeedFrame(_toneFrame);
            }
            _txTone = tone;
            _txToneAt += frames * OpusVoice.FrameSamples / 48.0;
            return;
        }
        while (true)
        {
            var n = Capture.Ring.Read(_txBuf);
            if (n == 0) break;
            _tx.Feed(_txBuf.AsSpan(0, n));
        }
    }

    /// <summary>Feed one 48 kHz frame straight in (tests).</summary>
    public void TxFeedFrame(ReadOnlySpan<float> pcm) => _tx.FeedFrame(pcm);

    public TransmitStats TxStats => _tx.Stats;

    /// <summary>TX and decode steps run so far (any thread: the threads' heartbeats, for test mode's "health").</summary>
    public (long Tx, long Decode) Steps => (Interlocked.Read(ref _txSteps), Interlocked.Read(ref _rxSteps));

    public double AutoGainDb => _tx.AutoGainDb;

    // Decode step.

    public void RxStep(double now)
    {
        Interlocked.Increment(ref _rxSteps);
        WorkerConfig? cfg = null;
        lock (_configLock)
        {
            if (_config.Version != _rxVersion) cfg = _config;
        }
        if (cfg is not null)
        {
            _rxVersion = cfg.Version;
            Rx.SetOutputRate(cfg.OutputRate);
            Rx.Apply(cfg.Listen);
            _rxOutputRate = cfg.OutputRate;
        }
        Rx.ReceiveAll(Inbox, now);
        Rx.Tick(now);
        var ahead = Math.Max(2 * Mixer.LastRenderFrames, (int)(_rxOutputRate * 0.010)) + ReceivePipeline.Chunk;
        Rx.Fill(ahead, now);
        DrainRecorder();
    }

    private void DrainRecorder()
    {
        if (_recordRing is null || _recorder is null) return;
        while (true)
        {
            var n = _recordRing.Read(_recBuf);
            if (n == 0) break;
            _recorder.Write(_recBuf.AsSpan(0, n));
        }
    }
}
