// Everything the app's windows share (the Mac's AppContext): the launch
// options, the engine (fake or live: EngineFactory.cs) and the model, the
// blob store, the device lists, the keyboard's control of the transmit path
// (KeyRouter), the desktop preferences, and the fake scenario's start.

using Neo.Core;

namespace Neo.Shell;

/// <summary>An audio device as the device menus list it ("" = the system default).</summary>
public sealed record AudioDevice(string Id, string Name);

/// <summary>Where the device menus get their lists.</summary>
public interface IAudioDevices
{
    IReadOnlyList<AudioDevice> Inputs { get; }
    IReadOnlyList<AudioDevice> Outputs { get; }

    /// <summary>Devices came or went, or a default changed (on the UI thread).</summary>
    event Action? Changed;

    /// <summary>Enumerate again now (a menu is opening).</summary>
    void Refresh();
}

/// <summary>A fixed list, for the fake world (the live one is LiveAudioDevices).</summary>
public sealed class StaticAudioDevices : IAudioDevices
{
    public IReadOnlyList<AudioDevice> Inputs { get; } =
        [new("{0.0.1.00000000}.{mic-array}", "Microphone Array (Realtek Audio)"), new("{0.0.1.00000000}.{usb-mic}", "USB Microphone")];

    public IReadOnlyList<AudioDevice> Outputs { get; } =
        [new("{0.0.0.00000000}.{speakers}", "Speakers (Realtek Audio)"), new("{0.0.0.00000000}.{headset}", "Headset Earphone")];

    public event Action? Changed { add { } remove { } }

    public void Refresh() { }

    /// <summary>A device list with the saved device first when it is not connected now (VoiceSettings.swift deviceChoices).</summary>
    public static List<AudioDevice> Choices(IReadOnlyList<AudioDevice> list, string saved)
    {
        if (saved.Length == 0 || list.Any(d => d.Id == saved)) return [.. list];
        return [new AudioDevice(saved, "Saved device (not connected)"), .. list];
    }
}

public sealed class AppServices : IDisposable
{
    public LaunchOptions Launch { get; }
    public AppModel Model { get; }
    public IAudioDevices Devices { get; }
    public FakeScenario? Scenario { get; }
    public BlobStore Blobs { get; }
    /// <summary>The keyboard's control of the transmit path (in-window and global keys, the loopback test).</summary>
    public KeyRouter Keys { get; }
    /// <summary>The desktop app's own preferences (close to tray).</summary>
    public DesktopPrefs Prefs { get; }
    /// <summary>The live stack (null on FakeEngine).</summary>
    public Neo.Live.LiveStack? Live { get; }
    /// <summary>The engine's camera pictures: the newest per camera, for the camera grid to draw.</summary>
    public CameraFrameStore CameraFrames { get; } = new();
    /// <summary>Where settings and the other small documents live (the data directory, or memory when ephemeral).</summary>
    public IBlobStorage Storage { get; }
    private readonly IdentityKey? _identity;
    private readonly EngineSubscription? _blobsWatch;
    private readonly EngineSubscription? _fakeBlobs;
    private bool _disposed;

    /// <summary>The versions the Settings Connection pane shows.</summary>
    public static IReadOnlyList<(string, string)> Versions
    {
        get
        {
            var v = EngineFactory.Version;
            string core;
            try
            {
                core = global::Neo.Native.LibNeo.Version;
            }
            catch (Exception e)
            {
                core = $"unavailable ({e.GetType().Name})";
            }
            return [("Mumble Neo", v), ("Protocol core", core), (".NET", Environment.Version.ToString())];
        }
    }

    /// <param name="platform">The OS pieces (the audio, the key store, the secret store, the image codec).</param>
    public AppServices(LaunchOptions launch, PlatformServices platform)
    {
        Launch = launch;
        IBlobStorage storage = launch.Ephemeral ? new MemoryBlobStorage() : new FileBlobStorage(launch.DataDirectory);
        Storage = storage;
        var made = EngineFactory.Make(launch, platform);
        Scenario = made.Scenario;
        Live = made.Stack;
        _identity = made.Identity;
        var engine = made.Engine;
        Devices = Live is { } stack ? new LiveAudioDevices(stack.Audio) : new StaticAudioDevices();
        IPasswordStore passwords = new MemoryPasswords();
        ITrustStore trust = new MemoryTrust();
        if (Live is not null)
        {
            // TOFU pins and remembered passwords: in the data directory and the
            // OS secret store, or in memory with the rest when ephemeral.
            trust = new TrustStore(storage);
            passwords = new PasswordStore(launch.Ephemeral
                ? new MemorySecrets()
                : new FallbackSecrets(platform.Secrets()));
        }
        Model = new AppModel(engine, new SettingsStore(storage), new RecentServers(storage), storage, passwords, trust);
        engine.SetCameraSink(CameraFrames);
        // Every change of the stored settings reaches the engine (the dock, Settings, the demo).
        Model.Settings.Changed += (_, _) => Model.ApplyAudioSettings();
        Keys = new KeyRouter(Model);
        Prefs = new DesktopPrefs(storage);
        IBlobCache cache = launch.Ephemeral
            ? new MemoryBlobCache()
            : MakeDiskCache(platform.BlobCacheDirectory ?? DiskBlobCache.DefaultDirectory(launch.DataDirectory));
        var codec = MakeCodec(platform);
        Blobs = new BlobStore(cache, Live?.Engine, codec);
        _blobsWatch = Blobs.Watch(engine);
        if (engine is FakeEngine fakeEngine)
        {
            var source = new FakeBlobSource();
            Blobs.Source = source;
            _fakeBlobs = FakeBlobs.Install(fakeEngine, source, codec);
        }
        if (Scenario is { } sc && sc != FakeScenario.Join)
        {
            // A fake run starts from a known form: the scenario's server and name.
            Model.Settings.Update(s => s with { DefaultAddress = FakeScenarios.Address, DisplayName = FakeScenarios.Name });
        }
    }

    private static IImageCodec? MakeCodec(PlatformServices platform)
    {
        try
        {
            return platform.ImageCodec?.Invoke();
        }
        catch (Exception e)
        {
            Log.Error("no image codec; avatars show initials", e);
            return null;
        }
    }

    private static IBlobCache MakeDiskCache(string dir)
    {
        try
        {
            return new DiskBlobCache(dir);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"mumble-neo: cannot keep the blob cache on disk ({e.Message}); keeping it in memory");
            return new MemoryBlobCache();
        }
    }

    /// <summary>The fake scenario's start: join by itself, then whatever it scripts.</summary>
    public void StartScenario(Action<DialogRoute> openDialog)
    {
        if (Scenario is not { } scenario || Model.Engine is not FakeEngine fake) return;
        var model = Model;
        if (scenario.AutoJoins() || Launch.AutoJoin) model.Join(new ConnectOptions(FakeScenarios.Address, FakeScenarios.Name));
        var started = false;
        void Check(object? _, System.ComponentModel.PropertyChangedEventArgs e)
        {
            if (started || e.PropertyName != nameof(AppModel.State) || !model.State.Synced) return;
            started = true;
            model.PropertyChanged -= Check;
            // On the next turn, after the sync is applied (the Mac's track runs it later too).
            After(50, () =>
            {
                scenario.AfterConnect(fake);
                VoiceDemo.Start(this);
            });
            if (Launch.DialogRoute() is { } d) After(400, () => openDialog(d));
        }
        model.PropertyChanged += Check;
    }

    /// <summary>Run f on the UI thread after ms.</summary>
    public static void After(double ms, Action f) => new RealScheduler().After(ms, f);

    /// <summary>Disconnects, closes libneo and stops the audio (which finishes NEO_TEST_RECORD). Idempotent.</summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _fakeBlobs?.Dispose();
        _blobsWatch?.Dispose();
        Keys.Dispose();
        Model.Dispose();
        Model.Engine.SetCameraSink(null);
        if (Live is { } stack) stack.Dispose();
        else Model.Engine.Dispose();
        CameraFrames.Dispose();
        (_identity as IDisposable)?.Dispose();
    }
}

/// <summary>
/// Screenshot setups for whisper, shout, listening and local volume on
/// FakeEngine (macos/Sources/NeoApp/VoiceDemo.swift).
/// </summary>
public static class VoiceDemo
{
    public static void Start(AppServices app)
    {
        var o = app.Launch;
        var model = app.Model;
        if (o.DemoVoice) Seed(model);
        if (o.DemoWhisper is { } id) AppServices.After(200, () => model.WhisperTarget = id);
        if (o.VolumePopover is { } place)
        {
            AppServices.After(600, () =>
            {
                model.SelectedUser = 2;
                model.LocalVolumePopover = new LocalVolumeAnchor(2, place);
            });
        }
    }

    private static void Seed(AppModel model)
    {
        string Fp(uint s) => model.State.Users.Get(s)?.Fingerprint ?? "";
        model.Settings.Update(s => s with
        {
            VoiceTargets =
            [
                new VoiceTargetBinding(1, "Alice", "F5", [new StoredVoiceTarget(Fingerprints: new[] { Fp(2) })]),
                new VoiceTargetBinding(2, "Shout Gaming", "F6", [new StoredVoiceTarget(Channel: 2, Links: true, Children: true)]),
                new VoiceTargetBinding(3, "Raid leads", "KeyG",
                [
                    new StoredVoiceTarget(Fingerprints: new[] { Fp(2), Fp(4), new string('9', 64) }),
                    new StoredVoiceTarget(CurrentChannel: true, Group: "admin"),
                ]),
            ],
        });
        model.ToggleListening(4);
        model.SetLocal(3, volume: 0.4);
        model.SetLocal(6, muted: true);
    }
}
