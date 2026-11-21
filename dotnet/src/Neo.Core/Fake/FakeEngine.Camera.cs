// FakeEngine's cameras: Alice (Lobby) and Carol (Gaming) have one on, the
// "cameras" scenario adds more in the Lobby (FakeEngineOptions.ExtraCameras),
// your own camera starts and stops like the server's (CameraStarted after a
// moment, a UserState with the camera, ended by a channel move or
// camera_enabled off), and the camera sink gets synthetic pictures
// (SyntheticFrames, CameraFps a second) of every wanted camera plus your
// own preview, so a shell can draw its camera grid without a server.

namespace Neo.Core;

public sealed partial class FakeEngine
{
    /// <summary>The size of the synthetic pictures.</summary>
    public const int FakeFrameWidth = 320, FakeFrameHeight = 180;

    private static readonly string[] CameraNames = ["Grace", "Heidi", "Ivan", "Judy", "Mallory", "Niaj", "Olivia", "Peggy", "Rupert", "Sybil", "Trent", "Victor"];

    private LocalCameraState _localCamera = LocalCameraState.Off;
    private CameraStartRequest _cameraRequest = new();
    private TaskCompletionSource<CommandResult>? _cameraStart;
    private IReadOnlyList<CameraWant> _cameraWants = [];
    private readonly HashSet<uint> _framed = [];
    private ICameraFrameSink? _cameraSink;
    private int _cameraTimer = -1;
    private long _cameraTick;
    private uint _nextCameraShare = 300;

    /// <summary>A camera as the server announces it (two simulcast layers).</summary>
    public static CameraInfo CameraOf(uint shareId, uint width = 1280, uint height = 720) => new(
        shareId, "vp09.00.10.08", width, height, 30,
        [new ScreenShareLayer(width, height, 1_200_000), new ScreenShareLayer(width / 2, height / 2, 300_000)], 3);

    /// <summary>The extra camera users of the camera grid scenario (sessions 40...).</summary>
    public static IEnumerable<User> CameraUsers(int count) =>
        Enumerable.Range(0, Math.Clamp(count, 0, CameraNames.Length))
            .Select(i => MakeUser((uint)(40 + i), CameraNames[i], 1) with { Camera = CameraOf((uint)(240 + i), i % 3 == 2 ? 720u : 1280u, i % 3 == 2 ? 1280u : 720u) });

    public CameraSupport CameraSupport { get; } = new(true, true);

    public LocalCameraState LocalCamera => _localCamera;

    /// <summary>The wanted set last given (tests).</summary>
    public IReadOnlyList<CameraWant> CameraWants => _cameraWants;

    /// <summary>Every wanted set given, in order (tests).</summary>
    public List<IReadOnlyList<CameraWant>> CameraWatchHistory { get; } = [];

    public Task<CommandResult> StartCameraAsync(CameraStartRequest request)
    {
        if (Status is not ConnectionStatus.Connected || !_userMap.TryGetValue(SelfSession, out var me))
            return Task.FromResult(Fail(ResultCode.Disconnected, "Not connected."));
        if (!_serverConfig.Camera.Enabled) return Task.FromResult(Fail(ResultCode.Unimplemented, "Cameras are turned off on this server."));
        if ((PermsFor(me.Channel) & Perm.Camera) == 0)
            return Task.FromResult(CommandResult.Fail(new CommandError(ResultCode.PermissionDenied,
                "You do not have permission to share your camera in this channel.", Perm.Camera, me.Channel)));
        if (_userMap.Values.Count(u => u.Channel == me.Channel && u.Camera is not null && u.Session != SelfSession)
            >= _serverConfig.Camera.MaxCamerasPerChannel)
        {
            SetLocalCamera(new LocalCameraState.Idle("Too many cameras are on in this channel."));
            return Task.FromResult(Fail(ResultCode.Conflict, "Too many cameras are on in this channel."));
        }
        if (_localCamera is not LocalCameraState.Idle) return Task.FromResult(CommandResult.Ok());
        _cameraRequest = request;
        SetLocalCamera(new LocalCameraState.Starting());
        var tcs = new TaskCompletionSource<CommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _cameraStart = tcs;
        Later(80, () => GoLive(request.Quality));
        return tcs.Task;
    }

    private void GoLive(CameraQuality quality)
    {
        if (_localCamera is not LocalCameraState.Starting || Status is not ConnectionStatus.Connected) return;
        var (w, h, fps) = quality.Capture();
        var share = _nextCameraShare++;
        var info = CameraOf(share, (uint)w, (uint)h) with { Framerate = (uint)fps };
        UserDeltaEmit(new UserDelta(SelfSession, Camera: Optional.Some<CameraInfo?>(info)), SelfSession);
        SetLocalCamera(new LocalCameraState.Live(share, (uint)w, (uint)h, (uint)fps, quality, _cameraRequest.Device));
        SettleCameraStart(CommandResult.Ok());
        PumpCameras();
    }

    public void StopCamera()
    {
        if (_localCamera is LocalCameraState.Idle) return;
        EndOwnCamera(null);
    }

    private void EndOwnCamera(string? error)
    {
        SettleCameraStart(Fail(ResultCode.Disconnected, error ?? "The camera was turned off."));
        if (_userMap.GetValueOrDefault(SelfSession)?.Camera is not null)
            UserDeltaEmit(new UserDelta(SelfSession, Camera: Optional.Some<CameraInfo?>(null)), SelfSession);
        SetLocalCamera(new LocalCameraState.Idle(error));
        if (_framed.Remove(CameraFrames.Self)) _cameraSink?.CameraEnded(CameraFrames.Self);
    }

    /// <summary>The server ended your camera (a channel move, cameras turned off).</summary>
    private void CameraEndedByServer(string message)
    {
        SettleCameraStart(Fail(ResultCode.Disconnected, message));
        SetLocalCamera(new LocalCameraState.Idle(message));
        if (_framed.Remove(CameraFrames.Self)) _cameraSink?.CameraEnded(CameraFrames.Self);
    }

    private void SettleCameraStart(CommandResult r)
    {
        var tcs = _cameraStart;
        _cameraStart = null;
        tcs?.TrySetResult(r);
    }

    public Task<CommandResult> SetCameraQualityAsync(CameraQuality quality)
    {
        _cameraRequest = _cameraRequest with { Quality = quality };
        if (_localCamera is LocalCameraState.Live l)
        {
            var (w, h, fps) = quality.Capture();
            SetLocalCamera(l with { Quality = quality, Width = (uint)w, Height = (uint)h, Framerate = (uint)fps });
        }
        return Task.FromResult(CommandResult.Ok());
    }

    public Task<CommandResult> SetCameraDeviceAsync(string device)
    {
        _cameraRequest = _cameraRequest with { Device = device };
        if (_localCamera is LocalCameraState.Live l) SetLocalCamera(l with { Device = device });
        return Task.FromResult(CommandResult.Ok());
    }

    public void SetCameraWatch(IReadOnlyList<CameraWant> wants)
    {
        _cameraWants = [.. wants.Take(Neo.Native.LibNeo.CameraMaxWatched)];
        CameraWatchHistory.Add(_cameraWants);
        PumpCameras();
    }

    public void SetCameraSink(ICameraFrameSink? sink)
    {
        _cameraSink = sink;
        _framed.Clear();
        PumpCameras();
    }

    /// <summary>Simulate a remote user turning a camera on (null: off).</summary>
    public void SetUserCamera(uint session, CameraInfo? camera)
    {
        if (!_userMap.ContainsKey(session)) return;
        UserDeltaEmit(new UserDelta(session, Camera: Optional.Some(camera)), session);
    }

    private void SetLocalCamera(LocalCameraState s)
    {
        if (s == _localCamera) return;
        _localCamera = s;
        _hub.Emit(new EngineEvent.LocalCamera(s));
    }

    private void CameraSynced()
    {
        // The camera outlives a reconnect: it comes back live (a new share id).
        if (_localCamera is LocalCameraState.Starting && _cameraStart is null) GoLive(_cameraRequest.Quality);
        PumpCameras();
    }

    private void CameraReconnecting()
    {
        if (_localCamera is LocalCameraState.Live) SetLocalCamera(new LocalCameraState.Starting());
        _cameraWants = [];
        EndFramed();
    }

    private void CameraDisconnected()
    {
        if (_localCamera is not LocalCameraState.Idle)
        {
            SettleCameraStart(Fail(ResultCode.Disconnected, "Not connected."));
            SetLocalCamera(LocalCameraState.Off);
        }
        _cameraWants = [];
        EndFramed();
    }

    private void EndAllCameras()
    {
        foreach (var u in _userMap.Values.Where(u => u.Camera is not null && u.Session != SelfSession).ToList())
            UserDeltaEmit(new UserDelta(u.Session, Camera: Optional.Some<CameraInfo?>(null)), 0);
        if (_localCamera is not LocalCameraState.Idle) EndOwnCamera("Cameras are turned off on this server.");
        PumpCameras();
    }

    private void EndFramed()
    {
        if (_cameraTimer >= 0) Scheduler.Cancel(_cameraTimer);
        _cameraTimer = -1;
        foreach (var s in _framed.ToList()) _cameraSink?.CameraEnded(s);
        _framed.Clear();
    }

    /// <summary>The sessions whose pictures go to the sink now.</summary>
    private List<uint> FramedNow()
    {
        var output = new List<uint>();
        if (Status is not ConnectionStatus.Connected || _cameraSink is null) return output;
        if (_localCamera is LocalCameraState.Live) output.Add(CameraFrames.Self);
        var me = _userMap.GetValueOrDefault(SelfSession);
        foreach (var w in _cameraWants)
        {
            if (_userMap.GetValueOrDefault(w.Session) is { Camera: not null } u && u.Channel == me?.Channel && u.Session != SelfSession)
                output.Add(w.Session);
        }
        return output;
    }

    /// <summary>Send a picture of every camera shown now, and keep doing so while there is one.</summary>
    private void PumpCameras()
    {
        var now = FramedNow();
        foreach (var gone in _framed.Where(s => !now.Contains(s)).ToList())
        {
            _framed.Remove(gone);
            _cameraSink?.CameraEnded(gone);
        }
        if (now.Count == 0 || Options.CameraFps <= 0)
        {
            if (_cameraTimer >= 0) Scheduler.Cancel(_cameraTimer);
            _cameraTimer = -1;
            return;
        }
        if (_cameraTimer >= 0) return;
        _cameraTimer = Scheduler.After(1000 / Options.CameraFps, () =>
        {
            _cameraTimer = -1;
            DrawCameras();
            PumpCameras();
        });
    }

    private void DrawCameras()
    {
        var tick = _cameraTick++;
        foreach (var s in FramedNow())
        {
            var frame = SyntheticFrames.Make(FakeFrameWidth, FakeFrameHeight, (int)s, tick);
            frame.Mirrored = s == CameraFrames.Self;
            _framed.Add(s);
            _cameraSink!.CameraFrame(s, frame);
        }
    }
}
