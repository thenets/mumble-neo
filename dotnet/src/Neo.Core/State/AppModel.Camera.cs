// Camera video in the app model: the native port of web/src/state/camera.ts
// (its stores and bindCamera). Your camera's state and stats come from the
// engine; the grid's own state lives here: which camera tiles are on screen
// and how big (reported by each tile), which cameras you chose to show when
// they do not show by themselves, the enlarged one, and whether the window
// has been hidden for a while.
//
// The wanted set (CameraSelectors.Wanted) is worked out whenever any of that
// or the roster changes, and goes to the engine (SetCameraWatch) debounced
// by 250 ms and only when it changed; after every sync it is sent again even
// if it looks the same (session ids are new). Settings a live camera follows:
// CameraQuality and CameraDeviceId.

using System.Collections.Immutable;

namespace Neo.Core;

public sealed partial class AppModel
{
    private LocalCameraState _localCamera = LocalCameraState.Off;
    private CameraStats? _cameraStats;
    private ValueMap<uint, CameraTile> _cameraTiles;
    private ImmutableHashSet<uint> _cameraShown = [];
    private uint? _cameraFocus;
    private bool _windowHidden;
    private bool _camerasPaused;
    private int _hiddenTimer = -1;
    private int _watchTimer = -1;
    private IReadOnlyList<CameraWant>? _sentWants;

    /// <summary>Your camera as the engine runs it.</summary>
    public LocalCameraState LocalCamera { get => _localCamera; private set => Set(ref _localCamera, value); }

    /// <summary>The camera pipeline's stats (null: none yet, or nothing running).</summary>
    public CameraStats? CameraStats { get => _cameraStats; private set => Set(ref _cameraStats, value); }

    /// <summary>What this client can do with cameras.</summary>
    public CameraSupport CameraSupport => Engine.CameraSupport;

    /// <summary>Each camera tile's last report (in view, size).</summary>
    public ValueMap<uint, CameraTile> CameraTiles { get => _cameraTiles; private set => Set(ref _cameraTiles, value); }

    /// <summary>Cameras you chose to show while they do not show by themselves (Settings.CameraAutoShow off).</summary>
    public ImmutableHashSet<uint> CameraShown { get => _cameraShown; private set => Set(ref _cameraShown, value); }

    /// <summary>The enlarged camera (null: the plain grid).</summary>
    public uint? CameraFocus { get => _cameraFocus; private set => Set(ref _cameraFocus, value); }

    /// <summary>
    /// The main window is hidden (minimised, or in the tray): after
    /// <see cref="CameraSelectors.HiddenStopMs"/> nothing is received until it shows again.
    /// </summary>
    public bool WindowHidden
    {
        get => _windowHidden;
        set
        {
            if (!Set(ref _windowHidden, value)) return;
            if (_hiddenTimer >= 0) _timers.Cancel(_hiddenTimer);
            _hiddenTimer = -1;
            if (value)
            {
                _hiddenTimer = _timers.After(CameraSelectors.HiddenStopMs, () =>
                {
                    _hiddenTimer = -1;
                    CamerasPaused = true;
                });
            }
            else
            {
                CamerasPaused = false;
            }
        }
    }

    /// <summary>The window has been hidden long enough to stop receiving cameras.</summary>
    public bool CamerasPaused
    {
        get => _camerasPaused;
        private set
        {
            if (Set(ref _camerasPaused, value)) ScheduleCameraWatch();
        }
    }

    /// <summary>Your camera as the voice bar shows it (live only when the server agrees).</summary>
    public OwnCamera OwnCamera => CameraSelectors.Own(LocalCamera, SelfUser);

    /// <summary>Why you cannot turn your camera on right now, or null when you can.</summary>
    public string? CameraBlocker => CameraSelectors.Blocker(State, CameraSupport);

    /// <summary>The cameras the grid shows, by name (your own preview is the shell's, from LocalCamera).</summary>
    public List<User> GridCameras => CameraSelectors.GridCameras(State, Settings.Settings.CameraAutoShow, CameraShown);

    /// <summary>The cameras the engine should receive now.</summary>
    public List<CameraWant> WantedCameras => CameraSelectors.Wanted(State, new CameraWantedInputs(
        Settings.Settings.CameraAutoShow, CameraShown, CameraTiles, Settings.Settings.CameraViewQuality, CamerasPaused,
        CameraSupport.Decode));

    // actions

    /// <summary>Turn your camera on with the device and quality from settings; a failure is an error toast.</summary>
    public async Task<CommandResult> StartCameraAsync()
    {
        var s = Settings.Settings;
        var r = await Engine.StartCameraAsync(new CameraStartRequest(s.CameraDeviceId, s.CameraQuality));
        if (r is CommandResult.Failure f && f.Error.Code != ResultCode.Disconnected)
            ShowToast($"Could not turn your camera on: {f.Error.Message}", ToastKind.Error);
        return r;
    }

    public void StopCamera() => Engine.StopCamera();

    /// <summary>The camera button: on, or off (also cancelling a start).</summary>
    public void ToggleCamera()
    {
        if (LocalCamera is LocalCameraState.Idle) _ = StartCameraAsync();
        else StopCamera();
    }

    /// <summary>"Camera quality" (the most you send); a live camera follows it.</summary>
    public void SetCameraQuality(CameraQuality q) => Settings.Update(s => s with { CameraQuality = q });

    /// <summary>"Incoming video quality".</summary>
    public void SetCameraViewQuality(CameraQuality q) => Settings.Update(s => s with { CameraViewQuality = q });

    /// <summary>The camera to open ("" = the default); a live camera switches to it.</summary>
    public void SetCameraDevice(string id) => Settings.Update(s => s with { CameraDeviceId = id });

    /// <summary>"Show cameras automatically".</summary>
    public void SetCameraAutoShow(bool on) => Settings.Update(s => s with { CameraAutoShow = on });

    /// <summary>Show a camera in the grid (with automatic showing off), or hide it again.</summary>
    public void SetCameraShown(uint session, bool on)
    {
        if (CameraShown.Contains(session) == on) return;
        CameraShown = on ? CameraShown.Add(session) : CameraShown.Remove(session);
        ScheduleCameraWatch();
    }

    /// <summary>Enlarge one camera (null: back to the grid).</summary>
    public void FocusCamera(uint? session) => CameraFocus = session;

    /// <summary>A tile reports where it is (visible, size); null when it goes away.</summary>
    public void ReportCameraTile(uint session, CameraTile? tile)
    {
        var cur = CameraTiles.Get(session);
        if (tile == cur) return;
        CameraTiles = tile is null ? CameraTiles.Remove(session) : CameraTiles.SetItem(session, tile);
        ScheduleCameraWatch();
    }

    /// <summary>Send the wanted set now if it changed (the debounce timer's job; tests and test mode call it).</summary>
    public void FlushCameraWatch()
    {
        if (_watchTimer >= 0) _timers.Cancel(_watchTimer);
        _watchTimer = -1;
        var want = WantedCameras;
        if (_sentWants is not null && want.SequenceEqual(_sentWants)) return;
        _sentWants = want;
        Engine.SetCameraWatch(want);
    }

    private void ScheduleCameraWatch()
    {
        if (_watchTimer >= 0) return;
        _watchTimer = _timers.After(CameraSelectors.WatchDebounceMs, () =>
        {
            _watchTimer = -1;
            FlushCameraWatch();
        });
    }

    // engine and settings

    /// <summary>The camera part of Handle: after the event was applied to the state.</summary>
    private void HandleCameraEvent(EngineEvent e)
    {
        switch (e)
        {
            case EngineEvent.LocalCamera(var lc):
                // A camera that ends with an error while live (a start's own failure is shown by its caller).
                if (lc is LocalCameraState.Idle { Error: { } err } && LocalCamera is LocalCameraState.Live)
                    ShowToast($"Your camera turned off: {err}", ToastKind.Error);
                LocalCamera = lc;
                OnPropertyChanged(nameof(OwnCamera));
                return;
            case EngineEvent.CameraStats(var st):
                CameraStats = st;
                return;
            case EngineEvent.CameraWatchRefused:
                return;
            case EngineEvent.Status(var s):
                if (s is ConnectionStatus.Idle) ResetCameras();
                OnPropertyChanged(nameof(CameraBlocker));
                ScheduleCameraWatch();
                return;
            case EngineEvent.Server(var ev):
                // After a sync the engine has nothing subscribed: send the set again even if it looks the same.
                if (ev is ServerEvent.Sync) _sentWants = null;
                if (ev is ServerEvent.Sync or ServerEvent.UserState or ServerEvent.UserRemoved or ServerEvent.Config or ServerEvent.Permission)
                {
                    PruneCameras();
                    OnPropertyChanged(nameof(OwnCamera));
                    OnPropertyChanged(nameof(CameraBlocker));
                    ScheduleCameraWatch();
                }
                return;
        }
    }

    /// <summary>A camera that ends is no longer enlarged or chosen.</summary>
    private void PruneCameras()
    {
        if (CameraFocus is { } f && !CameraSelectors.ChannelCameras(State).Any(u => u.Session == f)) CameraFocus = null;
        var gone = CameraShown.Where(id => State.Users.Get(id)?.Camera is null).ToList();
        if (gone.Count > 0) CameraShown = CameraShown.Except(gone);
    }

    /// <summary>Back on the join screen: no camera, nothing shown.</summary>
    private void ResetCameras()
    {
        CameraStats = null;
        CameraShown = [];
        CameraFocus = null;
        CameraTiles = default;
        _sentWants = null;
    }

    /// <summary>Settings that a live camera follows, and the ones the wanted set depends on.</summary>
    private void CameraSettingsChanged(Settings old, Settings now)
    {
        if (old.CameraAutoShow != now.CameraAutoShow || old.CameraViewQuality != now.CameraViewQuality) ScheduleCameraWatch();
        if (LocalCamera is LocalCameraState.Idle) return;
        if (old.CameraQuality != now.CameraQuality) _ = FollowAsync(Engine.SetCameraQualityAsync(now.CameraQuality), "Could not change the camera quality");
        if (old.CameraDeviceId != now.CameraDeviceId) _ = FollowAsync(Engine.SetCameraDeviceAsync(now.CameraDeviceId), "Could not switch cameras");
    }

    private async Task FollowAsync(Task<CommandResult> t, string what)
    {
        if (await t is CommandResult.Failure f) ShowToast($"{what}: {f.Error.Message}", ToastKind.Error);
    }

    private void DisposeCameras()
    {
        if (_watchTimer >= 0) _timers.Cancel(_watchTimer);
        if (_hiddenTimer >= 0) _timers.Cancel(_hiddenTimer);
        _watchTimer = _hiddenTimer = -1;
    }
}
