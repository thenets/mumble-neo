// LiveEngine's audio side (Neo.Core's ILiveAudio) over Neo.Audio's
// AudioController: settings in, talking edges, levels and the mic state out.
// A port of macos/Sources/NeoLive/AudioBridge.swift. The two assemblies share
// some type names (GateMode, VoiceContext, SpeakerStats), hence the aliases.
//
// Unlike the Mac's controller, Neo.Audio's has no timer of its own: the
// bridge calls AudioController.Sample() every 50 ms while started, which
// publishes the level and the talking edges.

using System.Runtime.InteropServices;
using Google.Protobuf;
using Neo.Audio;
using Neo.Core;
using Neo.Native;
using AudioGateMode = Neo.Audio.GateMode;
using AudioVoiceContext = Neo.Audio.VoiceContext;
using CoreGateMode = Neo.Core.GateMode;
using CoreVoiceContext = Neo.Core.VoiceContext;

namespace Neo.Live;

public sealed class AudioBridge : ILiveAudio
{
    /// <summary>The level poll (the Mac's 0.05 s timer).</summary>
    public const double LevelIntervalMs = 50;

    private readonly bool _captureEnabled;
    private readonly IFakeScheduler _scheduler;
    private int? _levelTimer;
    private LevelEvent? _lastLevel;

    /// <summary>Fingerprint per session ("session:N" for one without an identity), since the controller keeps local volumes by fingerprint.</summary>
    private readonly Dictionary<uint, string> _fingerprints = [];
    private readonly Dictionary<uint, LocalUserSettings> _local = [];
    private DeviceSettings? _devices;

    /// <param name="scheduler">The level timer (default: real time on the current SynchronizationContext).</param>
    public AudioBridge(AudioController controller, bool captureEnabled, IFakeScheduler? scheduler = null)
    {
        ArgumentNullException.ThrowIfNull(controller);
        Controller = controller;
        _captureEnabled = captureEnabled;
        var context = SynchronizationContext.Current;
        _scheduler = scheduler ?? new RealScheduler(context: context);
        controller.OnTalkingEdge = e => OnEvent?.Invoke(new EngineEvent.Talking(e.Session, e.On, Context(e.Context)));
        // Device changes arrive on any thread: back to this one.
        if (context is not null && controller.Dispatch is null) controller.Dispatch = a => context.Post(_ => a(), null);
    }

    public AudioController Controller { get; }
    public Action<EngineEvent>? OnEvent { get; set; }
    public MicStatus MicStatus { get; private set; } = MicStatus.Off;

    internal static CoreVoiceContext Context(AudioVoiceContext c) => c switch
    {
        AudioVoiceContext.Shout => CoreVoiceContext.Shout,
        AudioVoiceContext.Whisper => CoreVoiceContext.Whisper,
        AudioVoiceContext.Listen => CoreVoiceContext.Listen,
        AudioVoiceContext.Loopback => CoreVoiceContext.Loopback,
        _ => CoreVoiceContext.Normal,
    };

    // Lifecycle

    public void Start()
    {
        if (Controller.Running) return;
        if (_captureEnabled) SetMic(new MicStatus(MicState.Opening));
        try
        {
            Controller.Start();
            SetMic(_captureEnabled ? new MicStatus(MicState.Open) : MicStatus.Off);
        }
        catch (Exception e) when (e is AudioDeviceException or COMException or UnauthorizedAccessException or InvalidOperationException)
        {
            SetMic(new MicStatus(MicState.Failed, Problem(e), e.Message));
        }
        StopTimer();
        ScheduleLevel();
    }

    public void Stop()
    {
        StopTimer();
        _lastLevel = null;
        Controller.Stop();
        SetMic(MicStatus.Off);
    }

    public void RetryMic()
    {
        if (!_captureEnabled) return;
        Controller.Stop();
        Start();
    }

    private void SetMic(MicStatus m)
    {
        if (m == MicStatus) return;
        MicStatus = m;
        OnEvent?.Invoke(new EngineEvent.Mic(m));
    }

    internal static MicProblem Problem(Exception error)
    {
        if (error is UnauthorizedAccessException) return MicProblem.Denied;
        var text = error.ToString().ToLowerInvariant();
        if (text.Contains("permission", StringComparison.Ordinal) || text.Contains("denied", StringComparison.Ordinal)) return MicProblem.Denied;
        if (text.Contains("no device", StringComparison.Ordinal) || text.Contains("nodevice", StringComparison.Ordinal)
            || text.Contains("not found", StringComparison.Ordinal)) return MicProblem.NoDevice;
        if (text.Contains("in use", StringComparison.Ordinal)) return MicProblem.InUse;
        return MicProblem.Other;
    }

    private void ScheduleLevel() => _levelTimer = _scheduler.After(LevelIntervalMs, () =>
    {
        _levelTimer = null;
        PublishLevel();
        ScheduleLevel();
    });

    private void StopTimer()
    {
        if (_levelTimer is { } t) _scheduler.Cancel(t);
        _levelTimer = null;
    }

    /// <summary>One poll: the controller's Sample() (talking edges), then the level if it changed.</summary>
    internal void PublishLevel()
    {
        Controller.Sample();
        var l = Controller.Level;
        var e = new LevelEvent(l.Db, l.Open, l.Clipping, l.ThresholdDb, l.GainDb);
        if (e == _lastLevel) return;
        _lastLevel = e;
        OnEvent?.Invoke(new EngineEvent.Level(e));
    }

    // Roster

    public void SetSelfSession(uint? session) => Controller.SetSelfSession(session ?? 0);

    public void Bind(uint session, string? fingerprint)
    {
        var fp = fingerprint ?? $"session:{session}";
        _fingerprints[session] = fp;
        Controller.Bind(session, fp);
        if (_local.TryGetValue(session, out var l)) ApplyLocal(fp, l);
    }

    public void RemoveSession(uint session)
    {
        _fingerprints.Remove(session);
        Controller.RemoveSession(session);
    }

    public void ResetSessions()
    {
        foreach (var s in _fingerprints.Keys.ToArray()) Controller.RemoveSession(s);
        _fingerprints.Clear();
    }

    public void SetPrioritySpeakers(IReadOnlySet<uint> sessions) => Controller.SetPrioritySpeakers(sessions);
    public void SetBitrate(int bps) => Controller.SetBitrate(bps);

    // Transmit

    public void SetMuted(bool on) => Controller.SetMuted(on);
    public void SetDeafened(bool on) => Controller.SetDeafened(on);
    public void SetTarget(uint target) => Controller.SetTarget((byte)Math.Min(target, byte.MaxValue));

    public void SetPushToTalk(bool down)
    {
        if (down) Controller.PttDown();
        else Controller.PttUp();
    }

    public void SetGate(GateConfig config)
    {
        Controller.SetMode(config.Mode switch
        {
            CoreGateMode.Ptt => AudioGateMode.Ptt,
            CoreGateMode.PttMute => AudioGateMode.PttMute,
            _ => AudioGateMode.Vad,
        });
        Controller.SetThreshold(config.ThresholdDb);
        Controller.SetRelease(config.ReleaseMs);
    }

    public void SetCapture(CaptureConfig config)
    {
        Controller.SetAutoAudio(config.Auto);
        if (!config.Auto) Controller.SetInputGain(config.GainDb);
    }

    public void SetDevices(DeviceSettings d)
    {
        var old = _devices;
        _devices = d;
        if (old?.InputDeviceId != d.InputDeviceId) Controller.SetInputDevice(d.InputDeviceId.Length == 0 ? null : d.InputDeviceId);
        if (old?.OutputDeviceId != d.OutputDeviceId) Controller.SetOutputDevice(d.OutputDeviceId.Length == 0 ? null : d.OutputDeviceId);
        // Without a microphone (the test tone) there is nothing to cancel.
        if (old?.EchoCancellation != d.EchoCancellation) Controller.SetEchoCancellation(_captureEnabled && d.EchoCancellation);
        if (old?.NoiseSuppression != d.NoiseSuppression) Controller.SetNoiseSuppression(_captureEnabled && d.NoiseSuppression);
        if (old?.AutoGain != d.AutoGain) Controller.SetAgc(d.AutoGain);
        Controller.SetOutputVolume((float)d.OutputVolume);
    }

    public void SetPlayout(PlayoutSettings p) => Controller.SetPlayoutBounds(p.MinMs, p.MaxMs);

    public void SetLocal(uint session, LocalUserSettings settings)
    {
        _local[session] = settings;
        if (_fingerprints.TryGetValue(session, out var fp)) ApplyLocal(fp, settings);
    }

    private void ApplyLocal(string fp, LocalUserSettings l)
    {
        if (l.Volume is { } v) Controller.SetUserVolume((float)v, fp);
        if (l.Muted is { } m) Controller.SetUserMuted(m, fp);
    }

    public Neo.Core.TransmitStats TransmitStats => new(Controller.GetStats().FramesSent, Controller.Level.Open, Controller.Level.Db);

    /// <summary>The devices for the UI's menus.</summary>
    public IReadOnlyList<(string Id, string Name)> Inputs => Controller.InputDevices.Select(d => (d.Id, d.Name)).ToList();

    public IReadOnlyList<(string Id, string Name)> Outputs => Controller.OutputDevices.Select(d => (d.Id, d.Name)).ToList();
}

/// <summary>
/// The whole live stack for the app: identity -> libneo client -> voice port
/// -> audio controller -> LiveEngine. Build it on the engine's thread (its
/// SynchronizationContext is where events and timers land).
/// </summary>
public sealed class LiveStack : IDisposable
{
    private LiveStack(LiveEngine engine, AudioBridge audio, LiveVoicePort port, LibNeoClient client, Neo.Video.CameraBridge? camera)
    {
        Engine = engine;
        Audio = audio;
        Port = port;
        Client = client;
        Camera = camera;
    }

    public LiveEngine Engine { get; }
    public AudioBridge Audio { get; }
    public LiveVoicePort Port { get; }
    public LibNeoClient Client { get; }

    /// <summary>Camera video's media side (null when the VP9 codec is missing: no camera-v1 then).</summary>
    public Neo.Video.CameraBridge? Camera { get; }

    public static string DefaultOs => RuntimeInformation.OSDescription;

    /// <param name="identity">Must outlive the stack: libneo calls it to sign every login.</param>
    /// <param name="backend">The OS devices (Neo.Platform's WASAPI) or a VirtualAudioBackend; null only with ManualRendering.</param>
    /// <param name="cameras">The platform's cameras (null: cameras are received, never sent).</param>
    /// <param name="video">The VP9 codec (default libvpx through neovpx); camera-v1 is announced only when it is available.</param>
    public static LiveStack Make(IdentityKey identity, string clientVersion, IAudioBackend? backend, AudioController.Options audio,
        LiveEngineOptions? engine = null, string clientName = "Mumble Neo for Windows", string? os = null,
        Neo.Video.ICameraDevices? cameras = null, Neo.Video.IVideoCodecFactory? video = null)
    {
        ArgumentNullException.ThrowIfNull(identity);
        var cfg = new Libneo.V1.ClientConfig
        {
            ClientName = clientName,
            ClientVersion = clientVersion,
            Os = os ?? DefaultOs,
            IdentitySpki = ByteString.CopyFrom(identity.Spki),
            LogLevel = Libneo.V1.LogLevel.Info,
        };
        video ??= new Neo.Video.VpxCodecFactory();
        cfg.Camera = video.Available;
        var client = new LibNeoClient(cfg, identity);
        Neo.Video.CameraBridge? camera = null;
        try
        {
            var port = new LiveVoicePort(client);
            var controller = new AudioController(port, backend, audio);
            var bridge = new AudioBridge(controller, audio.CaptureEnabled, engine?.Scheduler);
            if (client.CameraEnabled) camera = new Neo.Video.CameraBridge(client, cameras, video);
            var live = new LiveEngine(client, bridge, identity, (engine ?? new LiveEngineOptions()) with { Camera = camera });
            return new LiveStack(live, bridge, port, client, camera);
        }
        catch
        {
            camera?.Dispose();
            client.Dispose();
            throw;
        }
    }

    /// <summary>Disconnects, closes the client, then stops the audio.</summary>
    public void Dispose()
    {
        Engine.Dispose();
        Camera?.Dispose();
        Audio.Controller.Dispose();
    }
}
