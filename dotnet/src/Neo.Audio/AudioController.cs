// The audio pipeline's public face for the live engine and the UI: the
// platform-neutral port of macos/Sources/NeoAudio/AudioController.swift.
// Single-threaded (the UI thread); owns the engine, the worker threads and
// the shared memory. The UI calls Sample() about every 50 ms (a
// DispatcherTimer) to publish levels and talking state.
//
//   var audio = new AudioController(liveEngineVoicePort, wasapiBackend);
//   audio.Start();
//   audio.SetMode(GateMode.Ptt); audio.PttDown(); audio.PttUp();
//   audio.SetDeafened(true);
//   audio.Bind(42, "ab12...");
//   audio.SetUserVolume(0.5f, "ab12...");
//
// Per-user volume and mute are kept by identity fingerprint (what settings
// store); the live engine tells the controller which session has which
// fingerprint.

namespace Neo.Audio;

public sealed class AudioController : IDisposable
{
    public sealed record Options
    {
        /// <summary>Open the microphone (false: listen only).</summary>
        public bool CaptureEnabled { get; init; } = true;
        /// <summary>Replace the microphone with a sine (NEO_TEST_TONE_HZ).</summary>
        public double? TestToneHz { get; init; }
        /// <summary>Write the mixed output to this WAV file (NEO_TEST_RECORD).</summary>
        public string? RecordPath { get; init; }
        /// <summary>
        /// No OS devices: a VirtualAudioDevice on a manual clock, pulled by
        /// RenderManual (and fed by CaptureManual). The Mac's offline manual rendering.
        /// </summary>
        public bool ManualRendering { get; init; }
        /// <summary>Settings of the virtual device in manual mode.</summary>
        public VirtualDeviceOptions Virtual { get; init; } = new();
        /// <summary>Run the TX and decode threads (false: tests call Pump()).</summary>
        public bool Threads { get; init; } = true;

        /// <summary>Options with the test hooks read from the environment.</summary>
        public static Options FromEnvironment(IReadOnlyDictionary<string, string>? env = null)
        {
            string? Get(string k)
            {
                if (env is not null) return env.TryGetValue(k, out var v) ? v : null;
                return Environment.GetEnvironmentVariable(k);
            }
            var o = new Options();
            if (double.TryParse(Get("NEO_TEST_TONE_HZ"), System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out var hz) && hz > 0)
            {
                o = o with { TestToneHz = hz };
            }
            if (Get("NEO_TEST_RECORD") is { Length: > 0 } path) o = o with { RecordPath = path };
            return o;
        }
    }

    /// <summary>What the level meter and the self-talking ring show.</summary>
    public readonly record struct InputLevel(
        float Db, float ThresholdDb, float GainDb, float NoiseDb, bool Open, bool Clipping, bool Sending)
    {
        public static InputLevel Initial => new((float)GateLevels.FloorDb, -40, 0, -50, false, false, false);
    }

    public sealed record Stats(int FramesSent, int FramesDropped, long CaptureOverruns, int InboxDropped,
        IReadOnlyList<SpeakerStats> Speakers);

    private readonly Options _options;
    private readonly IVoicePort _port;
    private readonly IAudioBackend? _backend;
    private readonly CaptureStorage _capture = new();
    private readonly MixerStorage _mixer = new();
    private readonly VoiceWorker _worker;
    private AudioEngine? _engine;
    private VirtualAudioDevice? _manualDevice;
    private readonly TalkingStore _store = new();
    private ListenSettings _listen = new();
    private readonly Dictionary<string, float> _volumeByFingerprint = [];
    private readonly HashSet<string> _mutedFingerprints = [];
    private readonly Dictionary<uint, string?> _fingerprintBySession = [];
    private HashSet<uint> _prioritySessions = [];
    private IDisposable? _deviceObserver;
    private double _reportedGain;
    private DateTime _reportedAt = DateTime.MinValue;

    /// <param name="port">The network side (the live engine, or a LoopbackVoicePort).</param>
    /// <param name="backend">The OS devices (Neo.Platform's WASAPI backend); may be null with ManualRendering.</param>
    public AudioController(IVoicePort port, IAudioBackend? backend = null, Options? options = null)
    {
        _port = port;
        _backend = backend;
        _options = options ?? Options.FromEnvironment();
        _worker = new VoiceWorker(port, _capture, _mixer, new WorkerConfig { ToneHz = _options.TestToneHz });
        EngineConfig = new AudioEngineConfig { CaptureEnabled = _options.CaptureEnabled };
        RefreshDevices();
    }

    /// <summary>The TX and decode threads' steps and the device's renders so far (any thread: heartbeats for test mode's "health").</summary>
    public (long Tx, long Decode, int Renders) Heartbeats
    {
        get
        {
            var (tx, decode) = _worker.Steps;
            return (tx, decode, _mixer.RenderCount);
        }
    }

    // Published state (the UI reads it after Sample() or a Changed event).
    public InputLevel Level { get; private set; } = InputLevel.Initial;
    public IReadOnlyDictionary<uint, VoiceContext> Talking { get; private set; } = new Dictionary<uint, VoiceContext>();
    public bool Running { get; private set; }
    public AudioEngineReport? EngineReport { get; private set; }
    public string? LastError { get; private set; }
    public IReadOnlyList<AudioDeviceInfo> InputDevices { get; private set; } = [];
    public IReadOnlyList<AudioDeviceInfo> OutputDevices { get; private set; } = [];

    /// <summary>Something published above changed (raised on the thread that changed it: the UI thread).</summary>
    public event Action? Changed;

    /// <summary>Called for every talking edge seen by Sample().</summary>
    public Action<TalkingEdge>? OnTalkingEdge { get; set; }

    /// <summary>
    /// The learned automatic input gain moved by >= 1 dB (at most every 10 s):
    /// settings should remember it for this device.
    /// </summary>
    public Action<double>? OnAutoGain { get; set; }

    /// <summary>InputDevices / OutputDevices were enumerated again after a device change (on the Dispatch thread).</summary>
    public event Action? DevicesListChanged;

    /// <summary>The device a ConfigurationChanged or device-list change wants rebuilt (any thread); the UI marshals it.</summary>
    public Action<Action>? Dispatch { get; set; }

    // Settings (read back by the UI).
    public TransmitSettings Transmit { get; private set; } = new();
    public AudioEngineConfig EngineConfig { get; private set; }
    public float OutputVolume { get; private set; } = 1;
    public uint SelfSession { get; private set; }

    // Lifecycle.

    public void Start()
    {
        if (Running) return;
        // The tap must exist before any render runs; the file needs the
        // output rate, known once the engine is up.
        if (_options.RecordPath is not null) _worker.EnableRecordTap();
        _port.SetVoiceReceiver(new InboxReceiver(_worker.Inbox));
        try
        {
            StartEngine();
            if (_options.RecordPath is { } path) _worker.OpenRecorder(path, (int)(_engine?.OutputRate ?? 48_000));
        }
        catch (Exception e)
        {
            LastError = e.Message;
            _port.SetVoiceReceiver(null);
            throw;
        }
        if (_options.Threads) _worker.StartThreads();
        _deviceObserver = _backend?.Observe(() => Post(DevicesChanged));
        Running = true;
        Changed?.Invoke();
    }

    public void Stop()
    {
        if (!Running) return;
        _deviceObserver?.Dispose();
        _deviceObserver = null;
        _port.SetVoiceReceiver(null);
        StopEngine();
        _worker.StopThreads();
        _worker.FinishRecording();
        _store.Clear();
        Talking = new Dictionary<uint, VoiceContext>();
        Level = InputLevel.Initial;
        Running = false;
        Changed?.Invoke();
    }

    public void Dispose()
    {
        Stop();
        _worker.Dispose();
    }

    private void StartEngine()
    {
        IAudioDevice device;
        if (_options.ManualRendering)
        {
            var o = _options.Virtual with { Clock = VirtualClock.Manual };
            if (!EngineConfig.CaptureEnabled) o = o with { Capture = null };
            _manualDevice = new VirtualAudioDevice(o);
            device = _manualDevice;
        }
        else
        {
            if (_backend is null) throw new AudioDeviceException("no audio backend");
            device = _backend.Open(EngineConfig);
        }
        var e = new AudioEngine(device, _capture, _mixer);
        // Listen before starting: a device may report a change (lost, new
        // format) while it starts, from any thread. One reported before the
        // engine is in place is remembered and handled once it is (rebuilding
        // from inside the start would replace an engine not yet installed).
        var phase = Starting;
        e.ConfigurationChanged += () =>
        {
            if (Interlocked.CompareExchange(ref phase, LostWhileStarting, Starting) == Installed) Post(RebuildEngine);
        };
        try
        {
            e.Start();
        }
        catch
        {
            e.Dispose();
            throw;
        }
        _engine = e;
        EngineReport = e.Report;
        var inRate = e.InputRate > 0 ? e.InputRate : 48_000;
        var outRate = e.OutputRate;
        _worker.Update(c => c with { InputRate = inRate, OutputRate = outRate });
        // Last: without a Dispatch the rebuild runs right here.
        if (Interlocked.Exchange(ref phase, Installed) == LostWhileStarting) Post(RebuildEngine);
    }

    // StartEngine's phases of a new engine, for a change it reports meanwhile.
    private const int Starting = 0, LostWhileStarting = 1, Installed = 2;

    private void StopEngine()
    {
        _engine?.Dispose();
        _engine = null;
        _manualDevice = null;
    }

    private void Post(Action a)
    {
        if (Dispatch is { } d) d(a);
        else a();
    }

    /// <summary>Stop and start the engine with the current configuration (device or processing change, or the device's ConfigurationChanged).</summary>
    public void RebuildEngine()
    {
        if (!Running) return;
        StopEngine();
        try
        {
            StartEngine();
            LastError = null;
        }
        catch (Exception e)
        {
            LastError = e.Message;
        }
        Changed?.Invoke();
    }

    // Manual mode (tests, self-test).

    /// <summary>Pull frames of mixed output (ManualRendering).</summary>
    public float[] RenderManual(int frames) => _manualDevice?.Render(frames) ?? [];

    /// <summary>Run the virtual device's capture side for frames (ManualRendering): its CaptureSource into the sink.</summary>
    public void CaptureManual(int frames) => _manualDevice?.Capture(frames);

    /// <summary>The capture sink, to feed it directly as a device would (tests).</summary>
    public CaptureSink CaptureSinkForTests => _capture.Sink;

    /// <summary>Run the TX and decode steps once at now ms (Threads: false).</summary>
    public void Pump(double now)
    {
        _worker.TxStep(now);
        _worker.RxStep(now);
    }

    /// <summary>Sample levels and talking now (the UI's 20 Hz poll).</summary>
    public void Sample()
    {
        var l = _worker.Levels;
        var next = new InputLevel(l.InputDb.Load(), l.ThresholdDb.Load(), l.GainDb.Load(), l.NoiseDb.Load(), l.GateOpen,
            l.Clipping, l.Sending);
        var changed = false;
        if (next != Level)
        {
            Level = next;
            changed = true;
        }
        var snap = _worker.Board.Snapshot();
        snap.Remove(SelfSession);
        var edges = _store.Apply(snap);
        if (edges.Count > 0)
        {
            Talking = _store.All;
            changed = true;
            foreach (var e in edges) OnTalkingEdge?.Invoke(e);
        }
        ReportAutoGain();
        if (changed) Changed?.Invoke();
    }

    private void ReportAutoGain()
    {
        if (!Transmit.Auto) return;
        double g = Level.GainDb;
        if (Math.Abs(g - _reportedGain) < 1 || (DateTime.UtcNow - _reportedAt).TotalSeconds < 10) return;
        _reportedGain = g;
        _reportedAt = DateTime.UtcNow;
        OnAutoGain?.Invoke(Math.Round(g * 10, MidpointRounding.AwayFromZero) / 10);
    }

    // Transmit.

    private void UpdateTx(Func<TransmitSettings, TransmitSettings> change)
    {
        Transmit = change(Transmit);
        var t = Transmit;
        _worker.Update(c => c with { Tx = t });
    }

    public void SetMode(GateMode mode) => UpdateTx(t => t with { Mode = mode });
    public void PttDown() => UpdateTx(t => t with { PttDown = true });
    public void PttUp() => UpdateTx(t => t with { PttDown = false });
    /// <summary>Self-mute, server mute or suppression: nothing is sent.</summary>
    public void SetMuted(bool on) => UpdateTx(t => t with { Muted = on });
    public void SetAutoAudio(bool on) => UpdateTx(t => t with { Auto = on });
    public void SetThreshold(double db) => UpdateTx(t => t with { ThresholdDb = db });
    public void SetRelease(double ms) => UpdateTx(t => t with { ReleaseMs = ms });
    /// <summary>Manual input gain (auto off), or the device's learned start gain (auto on).</summary>
    public void SetInputGain(double db) => UpdateTx(t => t with { GainDb = db });
    /// <summary>Bitrate from ServerConfig (clamped to 6..128 kbit/s by the encoder).</summary>
    public void SetBitrate(int bps) => UpdateTx(t => t with { Bitrate = bps });
    /// <summary>0 your channel, 1..30 a voice target (whisper/shout), 31 server loopback.</summary>
    public void SetTarget(byte target) => UpdateTx(t => t with { Target = target });
    public void SetPosition(System.Numerics.Vector3? pos) => UpdateTx(t => t with { Position = pos });

    /// <summary>Encode then decode locally, without the network (audio diagnostics).</summary>
    public void SetLocalLoopback(bool on) => _worker.Update(c => c with { LocalLoopback = on });

    public void SetTestTone(double? hz) => _worker.Update(c => c with { ToneHz = hz });

    // Listen.

    public void SetDeafened(bool on)
    {
        _mixer.SetDeafened(on);
        _listen = _listen with { Deafened = on };
        UpdateTx(t => t with { Deafened = on });
        PushListen();
        if (on)
        {
            _store.Clear();
            Talking = new Dictionary<uint, VoiceContext>();
            Changed?.Invoke();
        }
    }

    public bool Deafened => _listen.Deafened;

    public void SetOutputVolume(float v)
    {
        OutputVolume = Math.Max(0, v);
        _mixer.SetOutputVolume(OutputVolume);
    }

    /// <summary>Your own session: never shown as talking from received audio.</summary>
    public void SetSelfSession(uint s) => SelfSession = s;

    /// <summary>Who has which identity (null: unknown/anonymous).</summary>
    public void Bind(uint session, string? fingerprint)
    {
        _fingerprintBySession[session] = fingerprint;
        PushListen();
    }

    /// <summary>The session left: forget it.</summary>
    public void RemoveSession(uint session)
    {
        _fingerprintBySession.Remove(session);
        _prioritySessions.Remove(session);
        PushListen();
    }

    public void SetUserVolume(float v, string fingerprint)
    {
        _volumeByFingerprint[fingerprint] = Math.Max(0, v);
        PushListen();
    }

    public void SetUserMuted(bool on, string fingerprint)
    {
        if (on) _mutedFingerprints.Add(fingerprint);
        else _mutedFingerprints.Remove(fingerprint);
        PushListen();
    }

    /// <summary>Sessions flagged priority speaker; while one talks the rest are ducked.</summary>
    public void SetPrioritySpeakers(IEnumerable<uint> sessions)
    {
        _prioritySessions = [.. sessions];
        PushListen();
    }

    public void SetPlayoutBounds(double minMs, double maxMs)
    {
        _listen = _listen with { PlayoutMinMs = minMs, PlayoutMaxMs = maxMs };
        PushListen();
    }

    private void PushListen()
    {
        var volume = new Dictionary<uint, float>();
        var muted = new HashSet<uint>();
        foreach (var (s, fp) in _fingerprintBySession)
        {
            if (fp is null) continue;
            if (_volumeByFingerprint.TryGetValue(fp, out var v)) volume[s] = v;
            if (_mutedFingerprints.Contains(fp)) muted.Add(s);
        }
        _listen = _listen with { Volume = volume, Muted = muted, Priority = new HashSet<uint>(_prioritySessions) };
        var l = _listen;
        _worker.Update(c => c with { Listen = l });
    }

    // Devices and processing.

    public void RefreshDevices()
    {
        var all = _backend?.Devices() ?? [];
        InputDevices = all.Where(d => d.HasInput).ToList();
        OutputDevices = all.Where(d => d.HasOutput).ToList();
    }

    private void DevicesChanged()
    {
        RefreshDevices();
        DevicesListChanged?.Invoke();
        // A chosen device that vanished, or a default that moved under us.
        RebuildEngine();
    }

    private void UpdateEngine(Func<AudioEngineConfig, AudioEngineConfig> change)
    {
        var old = EngineConfig;
        EngineConfig = change(EngineConfig);
        if (EngineConfig != old) RebuildEngine();
    }

    public void SetInputDevice(string? id)
    {
        UpdateEngine(c => c with { InputId = id });
        UpdateTx(t => t with { AutoEpoch = t.AutoEpoch + 1 });
    }

    public void SetOutputDevice(string? id) => UpdateEngine(c => c with { OutputId = id });
    public void SetEchoCancellation(bool on) => UpdateEngine(c => c with { EchoCancellation = on });
    public void SetNoiseSuppression(bool on) => UpdateEngine(c => c with { NoiseSuppression = on });
    public void SetAgc(bool on) => UpdateEngine(c => c with { Agc = on });

    // Stats.

    public Stats GetStats() =>
        new(_worker.Levels.FramesSent, _worker.Levels.FramesDropped, _capture.Overruns, _worker.Inbox.Dropped, []);
}
