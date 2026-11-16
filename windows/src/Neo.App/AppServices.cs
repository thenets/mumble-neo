// Everything the app's windows share (the Mac's AppContext): the launch
// options, the engine and the model, the blob store, the device lists, and
// the fake scenario's start.

using Neo.Core;

namespace Neo.App;

/// <summary>An audio device as the device menus list it ("" = the system default).</summary>
public sealed record AudioDevice(string Id, string Name);

/// <summary>Where the device menus get their lists.</summary>
public interface IAudioDevices
{
    IReadOnlyList<AudioDevice> Inputs { get; }
    IReadOnlyList<AudioDevice> Outputs { get; }
}

/// <summary>
/// A fixed list, until the WASAPI enumeration is wired in.
/// TODO(Phase 3, voice controls): Neo.Platform's MMDevice enumeration.
/// </summary>
public sealed class StaticAudioDevices : IAudioDevices
{
    public IReadOnlyList<AudioDevice> Inputs { get; } =
        [new("{0.0.1.00000000}.{mic-array}", "Microphone Array (Realtek Audio)"), new("{0.0.1.00000000}.{usb-mic}", "USB Microphone")];

    public IReadOnlyList<AudioDevice> Outputs { get; } =
        [new("{0.0.0.00000000}.{speakers}", "Speakers (Realtek Audio)"), new("{0.0.0.00000000}.{headset}", "Headset Earphone")];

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
    private readonly EngineSubscription? _blobsWatch;
    private readonly EngineSubscription? _fakeBlobs;

    /// <summary>The versions the Settings Connection pane shows.</summary>
    public static IReadOnlyList<(string, string)> Versions
    {
        get
        {
            var v = typeof(AppServices).Assembly.GetName().Version?.ToString(3) ?? "dev";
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

    public AppServices(LaunchOptions launch)
    {
        Launch = launch;
        IBlobStorage storage = launch.Ephemeral ? new MemoryBlobStorage() : new FileBlobStorage(launch.DataDirectory);
        // TODO(lane G): LiveEngine when NEO_FAKE is not set.
        Scenario = launch.Fake ?? FakeScenario.Join;
        var engine = Scenario.Value.MakeEngine();
        Devices = new StaticAudioDevices();
        // TODO(Phase 3): Credential Manager passwords and the file-backed TrustStore for the live engine.
        Model = new AppModel(engine, new SettingsStore(storage), new RecentServers(storage), storage, new MemoryPasswords(), new MemoryTrust());
        // Every change of the stored settings reaches the engine (the dock, Settings, the demo).
        Model.Settings.Changed += (_, _) => Model.ApplyAudioSettings();
        IBlobCache cache = launch.Ephemeral ? new MemoryBlobCache() : MakeDiskCache(launch.DataDirectory);
        // TODO(Phase 3, avatars): a WIC IImageCodec, so pictures decode (initials until then).
        Blobs = new BlobStore(cache, null);
        _blobsWatch = Blobs.Watch(engine);
        var source = new FakeBlobSource();
        Blobs.Source = source;
        _fakeBlobs = FakeBlobs.Install(engine, source, null);
        if (Scenario != FakeScenario.Join)
        {
            // A fake run starts from a known form: the scenario's server and name.
            Model.Settings.Update(s => s with { DefaultAddress = FakeScenarios.Address, DisplayName = FakeScenarios.Name });
        }
    }

    private static IBlobCache MakeDiskCache(string dir)
    {
        try
        {
            return new DiskBlobCache(DiskBlobCache.DefaultDirectory(dir));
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

    public void Dispose()
    {
        _fakeBlobs?.Dispose();
        _blobsWatch?.Dispose();
        Model.Dispose();
        Model.Engine.Dispose();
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
