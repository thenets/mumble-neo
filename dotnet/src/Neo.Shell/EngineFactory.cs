// Which engine this launch runs on (the Mac's EngineFactory in
// LaunchOptions.swift): FakeEngine with NEO_FAKE, otherwise the live stack
// (libneo + Neo.Audio, Neo.Live.LiveStack) with the identity key from the
// OS key store (PlatformServices.IdentityKeys; a file with NEO_IDENTITY_FILE,
// memory when ephemeral or in test mode), on the OS audio
// (PlatformServices.AudioBackend) or, in test mode, on Neo.Audio's virtual device.

using Neo.Audio;
using Neo.Core;

namespace Neo.Shell;

public static class EngineFactory
{
    public sealed record Made(IEngine Engine, FakeScenario? Scenario, Neo.Live.LiveStack? Stack, IdentityKey? Identity);

    public static string Version => typeof(EngineFactory).Assembly.GetName().Version?.ToString(3) ?? "dev";

    /// <summary>Build it on the UI thread: the live engine handles libneo's events on the context current here.</summary>
    public static Made Make(LaunchOptions o, PlatformServices platform)
    {
        if (o.Fake is { } scenario) return new Made(scenario.MakeEngine(), scenario, null, null);
        IdentityKey? key = null;
        try
        {
            key = Identity(o, platform);
            var audio = AudioController.Options.FromEnvironment();
            // The test tone replaces the microphone: no capture at all.
            if (audio.TestToneHz is not null) audio = audio with { CaptureEnabled = false };
            var stack = Neo.Live.LiveStack.Make(key, Version, Backend(o, platform), audio, cameras: Cameras(o, platform));
            return new Made(stack.Engine, null, stack, key);
        }
        catch (Exception e)
        {
            Log.Error("cannot start the live engine; running on the fake join screen", e);
            (key as IDisposable)?.Dispose();
            return new Made(FakeScenario.Join.MakeEngine(), FakeScenario.Join, null, null);
        }
    }

    /// <summary>
    /// The audio devices: the OS's, or in test mode the virtual device on the
    /// real clock (no OS audio: the tone, or NEO_TEST_WAV looped, in; the mix
    /// to NEO_TEST_RECORD). NEO_TEST_AUDIO=device keeps the OS audio in test mode,
    /// =virtual takes the virtual device outside it.
    /// </summary>
    public static IAudioBackend Backend(LaunchOptions o, PlatformServices platform)
    {
        var want = LaunchOptions.Value("NEO_TEST_AUDIO");
        if (want == "virtual" || (o.Test is not null && want != "device"))
        {
            var capture = LaunchOptions.Value("NEO_TEST_WAV") is { } wav ? CaptureSource.Wav(wav, loop: true) : CaptureSource.Silence();
            return new VirtualAudioBackend(new VirtualDeviceOptions { Clock = VirtualClock.RealTime, Capture = capture });
        }
        return platform.AudioBackend();
    }

    /// <summary>
    /// The cameras: the OS's, or in test mode the synthetic test pattern
    /// (NEO_TEST_CAMERA=synthetic, the default there; =device keeps the OS
    /// cameras, =off sends none; =synthetic also works outside test mode).
    /// </summary>
    public static Neo.Video.ICameraDevices? Cameras(LaunchOptions o, PlatformServices platform)
    {
        var want = LaunchOptions.Value("NEO_TEST_CAMERA");
        if (want == "off") return null;
        if (want == "synthetic" || (o.Test is not null && want != "device")) return new Neo.Video.SyntheticCameraDevices();
        try
        {
            return platform.CameraDevices?.Invoke();
        }
        catch (Exception e)
        {
            Log.Error("cameras unavailable; camera video is receive-only", e);
            return null;
        }
    }

    public static IdentityKey Identity(LaunchOptions o, PlatformServices platform)
    {
        try
        {
            if (o.IdentityFile is { } f) return IdentityStore.LoadOrCreate(new FileKeyStorage(f));
            if (o.Ephemeral) return IdentityStore.LoadOrCreate(new MemoryKeyStorage());
            return platform.IdentityKeys().LoadOrCreate();
        }
        catch (Exception e)
        {
            // The OS key store refused: a key for this launch only, so the app still works.
            Log.Error("cannot keep the identity key; using a temporary one", e);
            return IdentityStore.LoadOrCreate(new MemoryKeyStorage());
        }
    }
}

/// <summary>
/// The live audio stack's devices (the OS endpoints, or the virtual device in
/// test mode). While the audio runs, the controller watches the endpoints
/// (IAudioBackend.Observe) and keeps its lists current; before a join the
/// lists are taken again when a menu or a pane asks (Refresh).
/// </summary>
public sealed class LiveAudioDevices : IAudioDevices
{
    private readonly Neo.Live.AudioBridge _audio;

    public LiveAudioDevices(Neo.Live.AudioBridge audio)
    {
        _audio = audio;
        audio.Controller.DevicesListChanged += () => Changed?.Invoke();
    }

    public IReadOnlyList<AudioDevice> Inputs => _audio.Inputs.Select(d => new AudioDevice(d.Id, d.Name)).ToList();
    public IReadOnlyList<AudioDevice> Outputs => _audio.Outputs.Select(d => new AudioDevice(d.Id, d.Name)).ToList();

    public event Action? Changed;

    public void Refresh()
    {
        if (_audio.Controller.Running) return; // watched: current already
        var before = (Inputs, Outputs);
        try
        {
            _audio.Controller.RefreshDevices();
        }
        catch (Exception e)
        {
            Log.Error("audio devices", e);
            return;
        }
        if (!before.Inputs.SequenceEqual(Inputs) || !before.Outputs.SequenceEqual(Outputs)) Changed?.Invoke();
    }
}

/// <summary>
/// The OS secret store (the Credential Manager, ...), or memory for this
/// launch once it refuses a write (Windows: error 1312 outside the user's own
/// logon session: SSH, a scheduled task).
/// </summary>
public sealed class FallbackSecrets(ISecretStore primary) : ISecretStore
{
    private readonly MemorySecrets _memory = new();
    private bool _failed;

    public string? Secret(string account)
    {
        if (_failed) return _memory.Secret(account);
        try
        {
            return primary.Secret(account);
        }
        catch (Exception e)
        {
            Log.Error("credential read", e);
            return _memory.Secret(account);
        }
    }

    public void SetSecret(string? value, string account)
    {
        _memory.SetSecret(value, account);
        if (_failed) return;
        try
        {
            primary.SetSecret(value, account);
        }
        catch (Exception e)
        {
            _failed = true;
            Log.Error("cannot keep passwords in the OS secret store; keeping them for this launch only", e);
        }
    }
}
