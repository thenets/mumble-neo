// Camera video in Neo.Core: the mapping, the reducer, the selectors of
// web/src/state/camera.ts (their tests are web/src/state/camera.test.ts),
// settings, the app model's wanted set, FakeEngine's cameras and the live
// engine's camera glue over a scripted core.

using Google.Protobuf;
using Neo.Core;
using Neo.Native;
using Ln = Libneo.V1;
using Pb = Neo.V1;

namespace Neo.Core.Tests;

/// <summary>A sink that keeps what it was given.</summary>
internal sealed class RecordingSink : ICameraFrameSink
{
    public readonly List<(uint Session, int Width, int Height, bool Mirrored)> Frames = [];
    public readonly List<uint> Ended = [];

    public void CameraFrame(uint session, VideoFrame frame)
    {
        lock (Frames) Frames.Add((session, frame.Width, frame.Height, frame.Mirrored));
        frame.Dispose();
    }

    public void CameraEnded(uint session)
    {
        lock (Frames) Ended.Add(session);
    }
}

/// <summary>An ILiveCamera that records what the engine asks of it.</summary>
internal sealed class FakeLiveCamera : ILiveCamera
{
    public CameraSupport Support { get; set; } = new(true, true);
    public int TemporalLayers => 3;
    public List<(string Device, CameraQuality Quality)> Opens { get; } = [];
    public int Closes { get; private set; }
    public List<(uint Session, bool Ended)> Viewers { get; } = [];
    public int Resets { get; private set; }
    public ICameraFrameSink? Sink { get; private set; }
    public Exception? OpenError { get; set; }
    public TaskCompletionSource<CameraCapture>? Pending { get; set; }

    public Task<CameraCapture> OpenAsync(string device, CameraQuality quality)
    {
        Opens.Add((device, quality));
        if (OpenError is { } e) return Task.FromException<CameraCapture>(e);
        if (Pending is { } p) return p.Task;
        return Task.FromResult(new CameraCapture(1280, 720, 30, device.Length == 0 ? "cam0" : device));
    }

    public void Close() => Closes++;
    public void Viewer(uint session, bool ended) => Viewers.Add((session, ended));
    public void ResetViewers() => Resets++;
    public void SetSink(ICameraFrameSink? sink) => Sink = sink;
    public void Dispose() { }
    public event Action<string>? Lost;
    public void Lose(string message) => Lost?.Invoke(message);
}

public class CameraMappingTests
{
    [Fact]
    public void CameraZeroMeansEndedAndLayersDefault()
    {
        var u = new Pb.UserState { Session = 4, Camera = new Pb.CameraInfo() };
        Assert.Equal(Optional.Some<CameraInfo?>(null), Mapping.UserDelta(u).Camera);
        Assert.False(Mapping.UserDelta(new Pb.UserState { Session = 4 }).Camera.HasValue);
        u.Camera = new Pb.CameraInfo { ShareId = 9, Codec = "vp09.00.10.08", Width = 640, Height = 360, Framerate = 30, TemporalLayers = 7 };
        var info = Mapping.UserDelta(u).Camera.Value!;
        Assert.Equal([new ScreenShareLayer(640, 360, 0)], info.Layers);
        Assert.Equal(3u, info.TemporalLayers);
        u.Camera.Layers.Add(new Pb.ScreenShareLayer { Width = 640, Height = 360, Bitrate = 900_000 });
        u.Camera.Layers.Add(new Pb.ScreenShareLayer { Width = 320, Height = 180, Bitrate = 150_000, Transcoded = true });
        var full = Mapping.UserFull(u);
        Assert.Equal(new CameraInfo(9, "vp09.00.10.08", 640, 360, 30,
            [new ScreenShareLayer(640, 360, 900_000), new ScreenShareLayer(320, 180, 150_000, true)], 3), full.Camera);
        Assert.Null(Mapping.UserFull(new Pb.UserState { Session = 4, Camera = new Pb.CameraInfo() }).Camera);
    }

    [Fact]
    public void ServerConfigCamera()
    {
        Assert.False(Mapping.ServerConfig(new Pb.ServerConfig()).Camera.Enabled);
        var cfg = Mapping.ServerConfig(new Pb.ServerConfig
        {
            Camera = new Pb.CameraConfig
            {
                Enabled = true, MaxWidth = 1280, MaxHeight = 720, MaxFps = 30, MaxBitrate = 2_000_000, MaxFrameBytes = 500_000,
                MaxCamerasPerChannel = 9, Transcode = true,
            },
        }).Camera;
        Assert.Equal(new CameraConfig
        {
            Enabled = true, MaxWidth = 1280, MaxHeight = 720, MaxFps = 30, MaxBitrate = 2_000_000, MaxFrameBytes = 500_000,
            MaxCamerasPerChannel = 9, Transcode = true,
        }, cfg);
    }

    [Fact]
    public void TheReducerAppliesAndEndsCameras()
    {
        var cam = FakeEngine.CameraOf(5);
        var u = Reducer.ApplyUserDelta(null, new UserDelta(3, Name: "Bo", Camera: Optional.Some<CameraInfo?>(cam)));
        Assert.Equal(cam, u.Camera);
        Assert.Equal(cam, Reducer.ApplyUserDelta(u, new UserDelta(3, SelfMute: true)).Camera);
        Assert.Null(Reducer.ApplyUserDelta(u, new UserDelta(3, Camera: Optional.Some<CameraInfo?>(null))).Camera);
        Assert.Equal(Optional.Some<CameraInfo?>(cam), UserDelta.Full(u).Camera);
    }

    [Fact]
    public void PermissionBitAndCommands()
    {
        Assert.Equal(0x2000u, Perm.Camera);
        Assert.True(Perm.Has(Perm.Defaults, Perm.Camera));
        Assert.True(Perm.Has(Perm.All, Perm.Camera));
        var m = CommandMapping.ClientMessage(new ClientCommand.ServerConfigSet(
            new ServerConfigChanges { CameraEnabled = false }, [ServerConfigField.CameraEnabled]));
        Assert.True(m.ServerConfigSet.HasCameraEnabled);
        Assert.False(m.ServerConfigSet.CameraEnabled);
        Assert.Equal(["camera_enabled"], m.ServerConfigSet.ResetFields);
    }

    [Fact]
    public void QualityNamesAndPresets()
    {
        foreach (var q in CameraQualities.Order)
        {
            Assert.Equal(q, CameraQualities.FromRaw(q.RawValue()));
            Assert.Equal((int)q, (int)(Ln.CameraQuality)q); // same numbers as libneo.v1
        }
        Assert.Equal("verylow", CameraQuality.VeryLow.RawValue());
        Assert.Equal("Very low", CameraQuality.VeryLow.Label());
        Assert.Null(CameraQualities.FromRaw("ultra"));
        Assert.Equal((1280, 720, 30), CameraQuality.Auto.Capture());
        Assert.Equal((640, 360, 15), CameraQuality.VeryLow.Capture());
        Assert.Equal((LibNeo.CameraQualityVeryLow), (int)Ln.CameraQuality.VeryLow);
    }

    [Fact]
    public void TilesInDevicePixels()
    {
        Assert.Equal((640u, 360u), new CameraTile(true, 320, 180, 2).DevicePixels);
        Assert.Equal((0u, 0u), new CameraTile(true, 0, 180, 2).DevicePixels);
    }
}

public class CameraSelectorTests
{
    private static AppState World(Action<List<User>>? edit = null, bool camerasOn = true, LocalCameraState? _ = null)
    {
        var users = new List<User>
        {
            new(1, "Me", 1),
            new(2, "zoe", 1, Camera: FakeEngine.CameraOf(20)),
            new(3, "Adam", 1, Camera: FakeEngine.CameraOf(30, 640, 360)),
            new(4, "Bea", 1),
            new(5, "Cy", 2, Camera: FakeEngine.CameraOf(50)),
        };
        edit?.Invoke(users);
        var s = new AppState();
        Reducer.Apply(ref s, new AppAction.Event(new ServerEvent.Sync(new SyncSnapshot(1, "", Perm.Defaults,
            FakeEngine.Config with { Camera = FakeEngine.Config.Camera with { Enabled = camerasOn } },
            [new Channel(0, null, "Root"), new Channel(1, 0, "A"), new Channel(2, 0, "B")], users.ToValueList(), 1))));
        Reducer.Apply(ref s, new AppAction.Status(new ConnectionStatus.Connected(1)));
        return s;
    }

    private static CameraWantedInputs Inputs(bool autoShow = true, IReadOnlySet<uint>? shown = null,
        Dictionary<uint, CameraTile>? tiles = null, bool hidden = false, bool decode = true) =>
        new(autoShow, shown ?? new HashSet<uint>(), tiles ?? [], CameraQuality.Low, hidden, decode);

    [Fact]
    public void ChannelCamerasAreTheOthersInYourChannelByName()
    {
        var s = World(u => u[0] = u[0] with { Camera = FakeEngine.CameraOf(10) });
        Assert.Equal([3u, 2u], CameraSelectors.ChannelCameras(s).Select(u => u.Session));
        Assert.Empty(CameraSelectors.ChannelCameras(new AppState()));
    }

    [Fact]
    public void TheGridShowsAllOrTheChosen()
    {
        var s = World();
        Assert.Equal([3u, 2u], CameraSelectors.GridCameras(s, true, new HashSet<uint>()).Select(u => u.Session));
        Assert.Equal([2u], CameraSelectors.GridCameras(s, false, new HashSet<uint> { 2, 5 }).Select(u => u.Session));
    }

    [Fact]
    public void TheWantedSet()
    {
        var s = World();
        Assert.Equal([new CameraWant(3, CameraQuality.Low), new CameraWant(2, CameraQuality.Low)], CameraSelectors.Wanted(s, Inputs()));
        // A tile out of view is not received; a measured one gives its device pixels.
        var tiles = new Dictionary<uint, CameraTile> { [3] = new(false, 320, 180), [2] = new(true, 320, 180, 1.5) };
        Assert.Equal([new CameraWant(2, CameraQuality.Low, 480, 270)], CameraSelectors.Wanted(s, Inputs(tiles: tiles)));
        Assert.Empty(CameraSelectors.Wanted(s, Inputs(hidden: true)));
        Assert.Empty(CameraSelectors.Wanted(s, Inputs(decode: false)));
        Assert.Equal([2u], CameraSelectors.Wanted(s, Inputs(autoShow: false, shown: new HashSet<uint> { 2 })).Select(w => w.Session));
        var reconnecting = s with { Status = new ConnectionStatus.Reconnecting(1, 0, new ClientError(ErrorCode.Closed, "x", true)) };
        Assert.Empty(CameraSelectors.Wanted(reconnecting, Inputs()));
        // At most NEO_CAMERA_MAX_WATCHED.
        var crowd = World(u => u.AddRange(Enumerable.Range(100, 40).Select(i => new User((uint)i, $"u{i}", 1, Camera: FakeEngine.CameraOf((uint)i)))));
        Assert.Equal(LibNeo.CameraMaxWatched, CameraSelectors.Wanted(crowd, Inputs()).Count);
    }

    [Fact]
    public void WhyYouCannotTurnYourCameraOn()
    {
        var yes = new CameraSupport(true, true);
        Assert.Null(CameraSelectors.Blocker(World(), yes));
        Assert.Equal("Not connected", CameraSelectors.Blocker(new AppState(), yes));
        Assert.Equal("Cameras are turned off on this server", CameraSelectors.Blocker(World(camerasOn: false), yes));
        Assert.Equal("no device", CameraSelectors.Blocker(World(), new CameraSupport(false, true, "no device")));
        var s = World();
        Reducer.Apply(ref s, new AppAction.Permission(1, Perm.Defaults & ~Perm.Camera));
        Assert.Equal("You do not have permission to share your camera in this channel", CameraSelectors.Blocker(s, yes));
    }

    [Fact]
    public void YourCameraIsLiveOnlyWhenTheServerAgrees()
    {
        var live = new LocalCameraState.Live(7, 1280, 720, 30, CameraQuality.Auto, "");
        Assert.IsType<OwnCamera.Idle>(CameraSelectors.Own(LocalCameraState.Off, null));
        Assert.IsType<OwnCamera.Starting>(CameraSelectors.Own(new LocalCameraState.Starting(), null));
        Assert.IsType<OwnCamera.Starting>(CameraSelectors.Own(live, new User(1, "Me", 1)));
        Assert.Equal(new OwnCamera.Live(1280, 720, 30), CameraSelectors.Own(live, new User(1, "Me", 1, Camera: FakeEngine.CameraOf(7))));
    }
}

public class CameraModelTests
{
    [Fact]
    public void TheWantedSetIsDebouncedAndSentOnlyWhenItChanges()
    {
        var (model, engine, clock) = ModelRig.Connected();
        clock.Advance(300);
        // Alice is the only other camera in the Lobby.
        Assert.Equal([new CameraWant(2, CameraQuality.Auto)], engine.CameraWants);
        var sent = engine.CameraWatchHistory.Count;
        model.ReportCameraTile(2, new CameraTile(true, 320, 180, 2));
        model.ReportCameraTile(2, new CameraTile(true, 400, 225, 2));
        Assert.Equal(sent, engine.CameraWatchHistory.Count);
        clock.Advance(260);
        Assert.Equal(sent + 1, engine.CameraWatchHistory.Count);
        Assert.Equal([new CameraWant(2, CameraQuality.Auto, 800, 450)], engine.CameraWants);
        // The same report again changes nothing.
        model.ReportCameraTile(2, new CameraTile(true, 400, 225, 2));
        clock.Advance(300);
        Assert.Equal(sent + 1, engine.CameraWatchHistory.Count);
        model.SetCameraViewQuality(CameraQuality.Mid);
        clock.Advance(300);
        Assert.Equal([new CameraWant(2, CameraQuality.Mid, 800, 450)], engine.CameraWants);
    }

    [Fact]
    public void EverySyncSendsTheSetAgain()
    {
        var (model, engine, clock) = ModelRig.Connected();
        clock.Advance(300);
        var sent = engine.CameraWatchHistory.Count;
        engine.SimulateReconnect(500);
        clock.Advance(2000);
        Assert.True(engine.CameraWatchHistory.Count > sent);
        Assert.Equal([new CameraWant(2, CameraQuality.Auto)], engine.CameraWants);
    }

    [Fact]
    public void AutoShowOffShowsOnlyTheChosen()
    {
        var (model, engine, clock) = ModelRig.Connected(new FakeEngineOptions { Script = false, ExtraCameras = 3 });
        clock.Advance(300);
        Assert.Equal(4, engine.CameraWants.Count);
        model.SetCameraAutoShow(false);
        clock.Advance(300);
        Assert.Empty(engine.CameraWants);
        model.SetCameraShown(41, true);
        clock.Advance(300);
        Assert.Equal([41u], engine.CameraWants.Select(w => w.Session));
        Assert.Equal([41u], model.GridCameras.Select(u => u.Session));
    }

    [Fact]
    public async Task StartAndStopYourCamera()
    {
        var (model, engine, clock) = ModelRig.Connected();
        Assert.Null(model.CameraBlocker);
        model.SetCameraQuality(CameraQuality.Low);
        var start = model.StartCameraAsync();
        Assert.IsType<LocalCameraState.Starting>(model.LocalCamera);
        Assert.IsType<OwnCamera.Starting>(model.OwnCamera);
        clock.Advance(100);
        Assert.True((await start).IsSuccess);
        var live = Assert.IsType<LocalCameraState.Live>(model.LocalCamera);
        Assert.Equal((640u, 360u, CameraQuality.Low), (live.Width, live.Height, live.Quality));
        Assert.Equal(new OwnCamera.Live(640, 360, 30), model.OwnCamera);
        Assert.NotNull(model.SelfUser!.Camera);
        // A live camera follows the quality setting.
        model.SetCameraQuality(CameraQuality.VeryLow);
        Assert.Equal(CameraQuality.VeryLow, Assert.IsType<LocalCameraState.Live>(model.LocalCamera).Quality);
        model.ToggleCamera();
        Assert.Equal(LocalCameraState.Off, model.LocalCamera);
        Assert.Null(model.SelfUser!.Camera);
        Assert.Empty(model.Toasts);
    }

    [Fact]
    public async Task ARefusedStartIsAnErrorToast()
    {
        var (model, engine, clock) = ModelRig.Connected();
        await engine.SendAsync(new ClientCommand.ServerConfigSet(new ServerConfigChanges { CameraEnabled = false }));
        Assert.Equal("Cameras are turned off on this server", model.CameraBlocker);
        var r = await model.StartCameraAsync();
        Assert.False(r.IsSuccess);
        Assert.Contains(model.Toasts, t => t.Kind == ToastKind.Error && t.Message.Contains("turned off", StringComparison.Ordinal));
        // Every camera ended with it.
        Assert.Null(model.State.Users.Get(2u)!.Camera);
    }

    [Fact]
    public async Task ACameraThatEndsIsNoLongerChosenOrEnlarged()
    {
        var (model, engine, clock) = ModelRig.Connected();
        model.SetCameraShown(2, true);
        model.FocusCamera(2);
        engine.SetUserCamera(2, null);
        Assert.Null(model.CameraFocus);
        Assert.Empty(model.CameraShown);
        // A channel move ends your own camera, with a toast.
        var start = model.StartCameraAsync();
        clock.Advance(100);
        await start;
        await engine.SendAsync(new ClientCommand.UserState(new UserStateChange(Channel: 4)));
        Assert.Equal(new LocalCameraState.Idle("The server turned your camera off."), model.LocalCamera);
        Assert.Contains(model.Toasts, t => t.Message == "Your camera turned off: The server turned your camera off.");
    }

    [Fact]
    public void AWindowHiddenForAWhileStopsReceiving()
    {
        var (model, engine, clock) = ModelRig.Connected();
        clock.Advance(300);
        model.WindowHidden = true;
        clock.Advance(5000);
        Assert.NotEmpty(engine.CameraWants);
        clock.Advance(5300);
        Assert.True(model.CamerasPaused);
        Assert.Empty(engine.CameraWants);
        model.WindowHidden = false;
        clock.Advance(300);
        Assert.NotEmpty(engine.CameraWants);
    }

    [Fact]
    public void BackOnTheJoinScreenNothingIsShown()
    {
        var (model, engine, clock) = ModelRig.Connected();
        model.SetCameraShown(2, true);
        model.ReportCameraTile(2, new CameraTile(true, 1, 1));
        model.Disconnect();
        Assert.Empty(model.CameraShown);
        Assert.True(model.CameraTiles.IsEmpty);
        Assert.Equal("Not connected", model.CameraBlocker);
    }
}

public class FakeCameraTests
{
    [Fact]
    public async Task TheSinkGetsPicturesOfTheWantedCamerasAndYourPreview()
    {
        var (model, engine, clock) = ModelRig.Connected(new FakeEngineOptions { Script = false, CameraFps = 10 });
        var sink = new RecordingSink();
        engine.SetCameraSink(sink);
        clock.Advance(300); // the wanted set: Alice
        clock.Advance(200);
        Assert.Contains(sink.Frames, f => f.Session == 2 && f.Width == FakeEngine.FakeFrameWidth && !f.Mirrored);
        var start = model.StartCameraAsync();
        clock.Advance(300);
        await start;
        Assert.Contains(sink.Frames, f => f.Session == CameraFrames.Self && f.Mirrored);
        // Alice turns hers off: her tile is cleared and no picture of her follows.
        engine.SetUserCamera(2, null);
        Assert.Contains(2u, sink.Ended);
        var before = sink.Frames.Count(f => f.Session == 2);
        clock.Advance(1000);
        Assert.Equal(before, sink.Frames.Count(f => f.Session == 2));
        model.StopCamera();
        Assert.Contains(CameraFrames.Self, sink.Ended);
    }

    [Fact]
    public void TheCamerasScenarioFillsTheLobby()
    {
        var engine = FakeScenario.Cameras.MakeEngine(new ManualScheduler());
        Assert.Equal("cameras", FakeScenario.Cameras.RawValue());
        Assert.Equal(FakeScenario.Cameras, FakeScenarios.FromRaw("cameras"));
        Assert.True(FakeScenario.Cameras.AutoJoins());
        engine.Connect(new ConnectOptions("a:1", "alex"));
        ((ManualScheduler)engine.Scheduler).Advance(1000);
        var cams = engine.SnapshotUsers.Where(u => u.Channel == 1 && u.Camera is not null).ToList();
        Assert.Equal(8, cams.Count); // Alice and seven more
        Assert.Contains(cams, u => u.Camera!.Height > u.Camera.Width); // a portrait one
        Assert.True(engine.CameraSupport.Encode && engine.CameraSupport.Decode);
    }
}

public class LiveCameraTests
{
    private static Pb.ServerConfig CamerasOn() => new() { MaxBandwidth = 72000, Camera = new Pb.CameraConfig { Enabled = true, MaxCamerasPerChannel = 4 } };

    private static void Connected(LiveRig r, Pb.UserState[]? users = null)
    {
        r.Core.CameraEnabled = true;
        r.Engine.Connect(new ConnectOptions("v", "Win"));
        r.ConnectAndSync(users: users, config: CamerasOn());
    }

    private static LibNeoEvent Camera(Action<Ln.CameraEvent> edit)
    {
        var e = new Ln.CameraEvent();
        edit(e);
        return new LibNeoEvent.CameraEvent(e);
    }

    private static readonly FakeLiveCamera Media = new();

    [Fact]
    public Task StartOpensTheDeviceThenStartsTheCoreAndGoesLiveOnStarted()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(async r =>
        {
            Connected(r);
            Assert.True(r.Engine.CameraSupport.Encode);
            var start = r.Engine.StartCameraAsync(new CameraStartRequest("front", CameraQuality.Mid));
            Assert.Equal([("front", CameraQuality.Mid)], cam.Opens);
            var o = Assert.Single(r.Core.CameraStarts);
            Assert.Equal((1280u, 720u, 30u, Ln.CameraQuality.Mid, 3u), (o.CaptureWidth, o.CaptureHeight, o.CaptureFps, o.Quality, o.TemporalLayers));
            Assert.IsType<LocalCameraState.Starting>(r.Engine.LocalCamera);
            r.Engine.Handle(Camera(e => e.Started = new Ln.CameraStartedEvent { ShareId = 11, Width = 960, Height = 540, Fps = 30, TemporalLayers = 3 }));
            Assert.True((await start).IsSuccess);
            Assert.Equal(new LocalCameraState.Live(11, 960, 540, 30, CameraQuality.Mid, "front"), r.Engine.LocalCamera);
            // Preset and device while live.
            Assert.True((await r.Engine.SetCameraQualityAsync(CameraQuality.Low)).IsSuccess);
            Assert.Equal([Ln.CameraQuality.Low], r.Core.CameraQualities);
            Assert.True((await r.Engine.SetCameraDeviceAsync("back")).IsSuccess);
            Assert.Equal(("back", CameraQuality.Low), cam.Opens[^1]);
            Assert.Single(r.Core.CameraReplaces);
            // Our own stop: the core, the device, Idle; the LOCAL stopped event that follows changes nothing.
            r.Engine.StopCamera();
            Assert.Equal(1, r.Core.CameraStops);
            Assert.Equal(1, cam.Closes);
            Assert.Equal(LocalCameraState.Off, r.Engine.LocalCamera);
            r.Engine.Handle(Camera(e => e.Stopped = new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.Local }));
            Assert.Equal(1, cam.Closes);
            Assert.Equal([LocalCameraPhase.Starting, LocalCameraPhase.Live, LocalCameraPhase.Live, LocalCameraPhase.Idle],
                r.Events.OfType<EngineEvent.LocalCamera>().Select(e => e.Value.Phase));
        }, () => cam);
    }

    [Fact]
    public Task ARefusalStopsWithTheReasonAndReleasesTheDevice()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(async r =>
        {
            Connected(r);
            var start = r.Engine.StartCameraAsync(new CameraStartRequest());
            r.Engine.Handle(Camera(e => e.Stopped = new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.Refused, Code = Pb.Code.Conflict }));
            var f = Assert.IsType<CommandResult.Failure>(await start);
            Assert.Equal(ResultCode.Conflict, f.Error.Code);
            Assert.Equal(new LocalCameraState.Idle("Too many cameras are on in this channel."), r.Engine.LocalCamera);
            Assert.Equal(1, cam.Closes);

            // A device that will not open.
            cam.OpenError = new CameraException("No camera found.");
            var r2 = await r.Engine.StartCameraAsync(new CameraStartRequest());
            Assert.Equal("No camera found.", Assert.IsType<CommandResult.Failure>(r2).Error.Message);
            Assert.Equal(new LocalCameraState.Idle("No camera found."), r.Engine.LocalCamera);
            Assert.Single(r.Core.CameraStarts);

            // The server ends a live camera.
            cam.OpenError = null;
            var s3 = r.Engine.StartCameraAsync(new CameraStartRequest());
            r.Engine.Handle(Camera(e => e.Started = new Ln.CameraStartedEvent { ShareId = 12, Width = 1280, Height = 720, Fps = 30 }));
            await s3;
            r.Engine.Handle(Camera(e => e.Stopped = new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.ServerEnded }));
            Assert.Equal(new LocalCameraState.Idle("The server turned your camera off."), r.Engine.LocalCamera);
            Assert.Equal(2, cam.Closes);
        }, () => cam);
    }

    [Fact]
    public Task NoAnswerTimesOut()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(async r =>
        {
            Connected(r);
            var start = r.Engine.StartCameraAsync(new CameraStartRequest());
            r.Clock.Advance(250);
            Assert.Equal(ResultCode.Timeout, Assert.IsType<CommandResult.Failure>(await start).Error.Code);
            Assert.Equal(1, cam.Closes);
        }, () => cam);
    }

    [Fact]
    public Task StoppedWhileTheDeviceOpensReleasesIt()
    {
        var cam = new FakeLiveCamera { Pending = new TaskCompletionSource<CameraCapture>() };
        return LiveRig.Run(async r =>
        {
            Connected(r);
            var start = r.Engine.StartCameraAsync(new CameraStartRequest());
            r.Engine.StopCamera();
            cam.Pending!.SetResult(new CameraCapture(640, 480, 30));
            Assert.False((await start).IsSuccess);
            Assert.Empty(r.Core.CameraStarts);
            Assert.Equal(LocalCameraState.Off, r.Engine.LocalCamera);
            Assert.True(cam.Closes >= 1);
        }, () => cam);
    }

    [Fact]
    public Task TheWantedSetGoesToTheCoreAndAgainAfterEveryConnected()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(r =>
        {
            r.Core.CameraEnabled = true;
            r.Engine.Connect(new ConnectOptions("v", "Win"));
            // Before CONNECTED it is only kept.
            r.Engine.SetCameraWatch([new CameraWant(3, CameraQuality.Low, 320, 180)]);
            Assert.Empty(r.Core.CameraWatches);
            r.ConnectAndSync(config: CamerasOn());
            var set = Assert.Single(r.Core.CameraWatches);
            Assert.Equal(new Ln.CameraWant { Session = 3, Quality = Ln.CameraQuality.Low, TileWidth = 320, TileHeight = 180 }, Assert.Single(set.Wants));
            r.Engine.SetCameraWatch([]);
            Assert.Empty(r.Core.CameraWatches[^1].Wants);
            r.Engine.SetCameraWatch(Enumerable.Range(1, 30).Select(i => new CameraWant((uint)i, CameraQuality.Auto)).ToList());
            Assert.Equal(LibNeo.CameraMaxWatched, r.Core.CameraWatches[^1].Wants.Count);
            var n = r.Core.CameraWatches.Count;
            r.Status(Ln.Phase.Reconnecting);
            r.Status(Ln.Phase.Connected, s => s.Session = 7);
            Assert.Equal(n + 1, r.Core.CameraWatches.Count);
            // Viewer events reach the media side.
            r.Engine.Handle(Camera(e => e.Viewer = new Ln.CameraViewerEvent { Session = 3, ShareId = 9, Width = 640, Height = 360 }));
            r.Engine.Handle(Camera(e => e.Viewer = new Ln.CameraViewerEvent { Session = 3, Ended = true }));
            r.Engine.Handle(Camera(e => e.Viewer = new Ln.CameraViewerEvent { Session = 4, Unsupported = "codec" }));
            Assert.Equal([(3u, false), (3u, true), (4u, true)], cam.Viewers);
            r.Engine.Handle(Camera(e => e.WatchRefused = new Ln.CameraWatchRefused { Session = 5, Code = Pb.Code.NotFound }));
            Assert.Equal(5u, Assert.Single(r.Events.OfType<EngineEvent.CameraWatchRefused>()).Session);
        }, () => cam);
    }

    [Fact]
    public Task AReconnectShowsStartingThenLiveAgainAndDisconnectReleasesEverything()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(async r =>
        {
            Connected(r);
            var start = r.Engine.StartCameraAsync(new CameraStartRequest());
            r.Engine.Handle(Camera(e => e.Started = new Ln.CameraStartedEvent { ShareId = 11, Width = 1280, Height = 720, Fps = 30 }));
            await start;
            r.Status(Ln.Phase.Reconnecting);
            Assert.IsType<LocalCameraState.Starting>(r.Engine.LocalCamera);
            Assert.Equal(0, cam.Closes);
            r.Status(Ln.Phase.Connected, s => s.Session = 7);
            r.Engine.Handle(Camera(e => e.Started = new Ln.CameraStartedEvent { ShareId = 14, Width = 1280, Height = 720, Fps = 30 }));
            Assert.Equal(14u, Assert.IsType<LocalCameraState.Live>(r.Engine.LocalCamera).ShareId);
            r.Engine.Disconnect();
            Assert.Equal(LocalCameraState.Off, r.Engine.LocalCamera);
            Assert.Equal(1, cam.Closes);
            Assert.True(cam.Resets >= 1);
            Assert.Empty(r.Engine.CameraWants);
        }, () => cam);
    }

    [Fact]
    public Task WithoutCameraV1ThereIsNoCamera() => LiveRig.Run(async r =>
    {
        r.Engine.Connect(new ConnectOptions("v", "Win"));
        r.ConnectAndSync(config: CamerasOn());
        Assert.False(r.Engine.CameraSupport.Encode);
        var f = Assert.IsType<CommandResult.Failure>(await r.Engine.StartCameraAsync(new CameraStartRequest()));
        Assert.Equal(ResultCode.Unimplemented, f.Error.Code);
        r.Engine.SetCameraWatch([new CameraWant(3, CameraQuality.Auto)]);
        Assert.Empty(r.Core.CameraWatches);
    });

    [Fact]
    public Task StatsBecomeCameraStats()
    {
        var cam = new FakeLiveCamera();
        return LiveRig.Run(r =>
        {
            Connected(r);
            var st = new Ln.Stats
            {
                CameraSend = new Ln.CameraSendStats { ShareId = 3, Step = 1, Steps = 6, Fps = 29.5f, TargetFps = 30, Bitrate = 900_000 },
            };
            st.CameraSend.Layers.Add(new Ln.CameraLayerSendStats { Width = 1280, Height = 720, Fps = 29.5f, Bitrate = 700_000, Keyframes = 2, FramesEncoded = 60 });
            st.CameraView.Add(new Ln.CameraViewStats { Session = 3, ShareId = 9, Layer = 1, Width = 640, Height = 360, Fps = 15, Bitrate = 300_000, Frames = 40 });
            r.Engine.Handle(new LibNeoEvent.StatsEvent(st));
            var c = Assert.Single(r.Events.OfType<EngineEvent.CameraStats>()).Value;
            Assert.Equal(3u, c.Outgoing!.ShareId);
            Assert.Equal(1280u, Assert.Single(c.Outgoing.Layers).Width);
            Assert.Equal(new CameraViewStats(3, 9, 1, 640, 360, 15, 300_000, 40, 0, 0), c.Incoming[3]);
            // No camera at all: no camera stats.
            r.Engine.Handle(new LibNeoEvent.StatsEvent(new Ln.Stats()));
            Assert.Single(r.Events.OfType<EngineEvent.CameraStats>());
        }, () => cam);
    }

    [Fact]
    public void StopMessages()
    {
        Assert.Equal("Cameras are turned off on this server.",
            LiveEngine.StopMessage(new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.Refused, Code = Pb.Code.Unimplemented }));
        Assert.Equal("nope", LiveEngine.StopMessage(new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.Refused, Code = Pb.Code.Internal, Message = "nope" }));
        Assert.Equal("The server rejected your camera's video.", LiveEngine.StopMessage(new Ln.CameraStoppedEvent { Reason = Ln.CameraStopReason.InvalidGops }));
        _ = Media;
    }

    [Fact]
    public void TheEventDecodes()
    {
        var e = new Ln.CameraEvent { Viewer = new Ln.CameraViewerEvent { Session = 3 } };
        var d = Assert.IsType<LibNeoEvent.CameraEvent>(LibNeoEvent.Decode(LibNeo.EventCamera, e.ToByteArray()));
        Assert.Equal(3u, d.Camera.Viewer.Session);
    }
}
