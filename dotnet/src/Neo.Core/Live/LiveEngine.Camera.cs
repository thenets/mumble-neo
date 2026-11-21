// The live engine's camera video: the protocol half that the web client's
// engine does around its camera pipeline (engine/core.ts startCamera ...),
// over libneo's neo_camera_* calls and CAMERA events (docs/libneo.md,
// "Camera video"). The media half (device, VP9, frames) is the ILiveCamera
// in LiveEngineOptions.Camera.
//
//   StartCameraAsync: open the device (ILiveCamera.OpenAsync), then
//     neo_camera_start with the capture it got; resolves on the CAMERA
//     started event (LocalCamera Live) or the stopped one (REFUSED: Idle
//     with the reason).
//   CAMERA stopped (any reason but our own stop): release the device, Idle
//     with the reason. viewer: decoders. watch_refused: an engine event.
//   RECONNECTING: a live camera shows as Starting; libneo restarts it after
//     CONNECTED by itself (a started event). The wanted set is sent again
//     after every CONNECTED.

using Neo.Native;
using Ln = Libneo.V1;

namespace Neo.Core;

public sealed partial class LiveEngine
{
    private TaskCompletionSource<CommandResult>? _cameraStart;
    private int _cameraStartTimer = -1;
    private CameraStartRequest _cameraRequest = new();
    private CameraCapture? _capture;
    private IReadOnlyList<CameraWant> _cameraWants = [];
    private int _cameraGen;

    private ILiveCamera CameraMedia => _options.Camera ?? NoLiveCamera.Instance;

    public CameraSupport CameraSupport => Core.CameraEnabled
        ? CameraMedia.Support
        : CameraSupport.None with { Reason = "This build does not announce camera video" };

    public LocalCameraState LocalCamera { get; private set; } = LocalCameraState.Off;

    /// <summary>The wanted set last given (re-sent after every CONNECTED).</summary>
    public IReadOnlyList<CameraWant> CameraWants => _cameraWants;

    public async Task<CommandResult> StartCameraAsync(CameraStartRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (Status is not ConnectionStatus.Connected) return CommandResult.Fail(NotConnected);
        var support = CameraSupport;
        if (!support.Encode)
            return CommandResult.Fail(new CommandError(ResultCode.Unimplemented, support.Reason ?? "This computer cannot send camera video."));
        if (World.Config?.Camera.Enabled != true)
            return CommandResult.Fail(new CommandError(ResultCode.Unimplemented, "Cameras are turned off on this server."));
        if (LocalCamera is not LocalCameraState.Idle) return CommandResult.Ok();
        var gen = ++_cameraGen;
        _cameraRequest = request;
        SetLocalCamera(new LocalCameraState.Starting());
        CameraCapture capture;
        try
        {
            capture = await CameraMedia.OpenAsync(request.Device, request.Quality);
        }
        catch (Exception e)
        {
            if (gen != _cameraGen) return Cancelled();
            var message = e is CameraException ? e.Message : $"The camera could not be opened ({e.Message}).";
            SetLocalCamera(new LocalCameraState.Idle(message));
            return CommandResult.Fail(new CommandError(ResultCode.Internal, message));
        }
        if (gen != _cameraGen)
        {
            // Stopped (or disconnected) while the device was opening.
            CameraMedia.Close();
            return Cancelled();
        }
        _capture = capture;
        try
        {
            Core.CameraStart(StartOptions(capture, request.Quality));
        }
        catch (LibNeoException e)
        {
            CameraMedia.Close();
            _capture = null;
            var message = e.Code == LibNeo.EState ? "Not connected with camera video." : $"The camera could not start ({e.Message}).";
            SetLocalCamera(new LocalCameraState.Idle(message));
            return CommandResult.Fail(new CommandError(e.Code == LibNeo.EState ? ResultCode.Disconnected : ResultCode.InvalidArgument, message));
        }
        var tcs = new TaskCompletionSource<CommandResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _cameraStart = tcs;
        _cameraStartTimer = _scheduler.After(_options.RequestTimeoutMs, () =>
        {
            if (_cameraStart != tcs) return;
            StopCameraLocal(null);
            SetLocalCamera(new LocalCameraState.Idle("The server did not answer."));
            tcs.TrySetResult(CommandResult.Fail(new CommandError(ResultCode.Timeout, "The server did not answer.")));
        });
        return await tcs.Task;
    }

    private static CommandResult Cancelled() =>
        CommandResult.Fail(new CommandError(ResultCode.Disconnected, "The camera was turned off."));

    /// <summary>libneo's CameraStartOptions for an opened capture.</summary>
    public Ln.CameraStartOptions StartOptions(CameraCapture capture, CameraQuality quality) => new()
    {
        CaptureWidth = (uint)Math.Max(1, capture.Width),
        CaptureHeight = (uint)Math.Max(1, capture.Height),
        CaptureFps = (uint)Math.Max(1, capture.Fps),
        Quality = (Ln.CameraQuality)quality,
        TemporalLayers = (uint)Math.Clamp(CameraMedia.TemporalLayers, 1, 3),
    };

    public void StopCamera()
    {
        if (LocalCamera is LocalCameraState.Idle && _capture is null && _cameraStart is null) return;
        Core.CameraStop();
        StopCameraLocal(Cancelled());
        SetLocalCamera(LocalCameraState.Off);
    }

    /// <summary>Release the device and settle a start in flight (the camera is off as far as we are concerned).</summary>
    private void StopCameraLocal(CommandResult? settle)
    {
        _cameraGen++;
        CameraMedia.Close();
        _capture = null;
        SettleCameraStart(settle);
    }

    private void SettleCameraStart(CommandResult? result)
    {
        var tcs = _cameraStart;
        _cameraStart = null;
        if (_cameraStartTimer >= 0) _scheduler.Cancel(_cameraStartTimer);
        _cameraStartTimer = -1;
        if (tcs is not null && result is not null) tcs.TrySetResult(result);
    }

    public Task<CommandResult> SetCameraQualityAsync(CameraQuality quality)
    {
        _cameraRequest = _cameraRequest with { Quality = quality };
        if (LocalCamera is not LocalCameraState.Live) return Task.FromResult(CommandResult.Ok());
        try
        {
            Core.CameraSetQuality((Ln.CameraQuality)quality);
        }
        catch (LibNeoException e)
        {
            return Task.FromResult(CommandResult.Fail(new CommandError(ResultCode.InvalidArgument, e.Message)));
        }
        SetLocalCamera(((LocalCameraState.Live)LocalCamera) with { Quality = quality });
        return Task.FromResult(CommandResult.Ok());
    }

    public async Task<CommandResult> SetCameraDeviceAsync(string device)
    {
        _cameraRequest = _cameraRequest with { Device = device };
        if (LocalCamera is not LocalCameraState.Live || _capture is null) return CommandResult.Ok();
        var gen = _cameraGen;
        CameraCapture capture;
        try
        {
            capture = await CameraMedia.OpenAsync(device, _cameraRequest.Quality);
        }
        catch (Exception e)
        {
            return CommandResult.Fail(new CommandError(ResultCode.Internal, e.Message));
        }
        if (gen != _cameraGen) return Cancelled();
        _capture = capture;
        try
        {
            Core.CameraReplace(StartOptions(capture, _cameraRequest.Quality));
        }
        catch (LibNeoException e)
        {
            return CommandResult.Fail(new CommandError(ResultCode.InvalidArgument, e.Message));
        }
        return CommandResult.Ok();
    }

    public void SetCameraWatch(IReadOnlyList<CameraWant> wants)
    {
        ArgumentNullException.ThrowIfNull(wants);
        _cameraWants = [.. wants.Take(LibNeo.CameraMaxWatched)];
        SendCameraWatch();
    }

    public void SetCameraSink(ICameraFrameSink? sink) => CameraMedia.SetSink(sink);

    /// <summary>libneo's CameraWatchSet for the wanted set.</summary>
    public static Ln.CameraWatchSet WatchSet(IEnumerable<CameraWant> wants)
    {
        var set = new Ln.CameraWatchSet();
        foreach (var w in wants)
        {
            set.Wants.Add(new Ln.CameraWant
            {
                Session = w.Session,
                Quality = (Ln.CameraQuality)w.Quality,
                TileWidth = w.TileWidth,
                TileHeight = w.TileHeight,
            });
        }
        return set;
    }

    private void SendCameraWatch()
    {
        if (Status is not ConnectionStatus.Connected || !Core.CameraEnabled) return;
        try
        {
            Core.CameraWatch(WatchSet(_cameraWants));
        }
        catch (LibNeoException)
        {
            // Not connected with camera-v1 (yet): sent again after CONNECTED.
        }
    }

    private void ResendCameraWatch()
    {
        if (_cameraWants.Count > 0) SendCameraWatch();
    }

    /// <summary>The device stopped by itself (any thread): the camera turns off with its message.</summary>
    private void CameraLost(string message)
    {
        void Run()
        {
            if (_disposed || (LocalCamera is LocalCameraState.Idle && _capture is null)) return;
            Core.CameraStop();
            StopCameraLocal(CommandResult.Fail(new CommandError(ResultCode.Internal, message)));
            SetLocalCamera(new LocalCameraState.Idle(message));
        }
        if (_context is { } c && c != SynchronizationContext.Current) c.Post(_ => Run(), null);
        else Run();
    }

    private void CameraReconnecting()
    {
        // libneo keeps the camera and starts it again after CONNECTED.
        if (LocalCamera is LocalCameraState.Live) SetLocalCamera(new LocalCameraState.Starting());
    }

    /// <summary>The connection is gone for good (Disconnect, FAILED): no camera, no viewers, no wanted set.</summary>
    private void CameraDisconnected()
    {
        CameraMedia.ResetViewers();
        _cameraWants = [];
        if (LocalCamera is LocalCameraState.Idle && _capture is null && _cameraStart is null) return;
        StopCameraLocal(CommandResult.Fail(NotConnected));
        SetLocalCamera(LocalCameraState.Off);
    }

    private void SetLocalCamera(LocalCameraState s)
    {
        if (s == LocalCamera) return;
        LocalCamera = s;
        _hub.Emit(new EngineEvent.LocalCamera(s));
    }

    private void HandleCamera(Ln.CameraEvent e)
    {
        switch (e.EventCase)
        {
            case Ln.CameraEvent.EventOneofCase.Started:
            {
                var st = e.Started;
                if (_capture is null) return; // stopped meanwhile; the core's stop follows
                SetLocalCamera(new LocalCameraState.Live(st.ShareId, st.Width, st.Height, st.Fps, _cameraRequest.Quality, _capture.Device));
                SettleCameraStart(CommandResult.Ok());
                break;
            }
            case Ln.CameraEvent.EventOneofCase.Stopped:
            {
                var st = e.Stopped;
                // Our own stop was handled when it was asked for (a start may follow it already).
                if (st.Reason == Ln.CameraStopReason.Local) return;
                if (LocalCamera is LocalCameraState.Idle && _capture is null && _cameraStart is null) return;
                var message = StopMessage(st);
                var code = ResultCodes.FromWire((int)st.Code) ?? ResultCode.Internal;
                StopCameraLocal(CommandResult.Fail(new CommandError(code, message)));
                SetLocalCamera(new LocalCameraState.Idle(message));
                break;
            }
            case Ln.CameraEvent.EventOneofCase.Viewer:
                CameraMedia.Viewer(e.Viewer.Session, e.Viewer.Ended || e.Viewer.Unsupported.Length > 0);
                break;
            case Ln.CameraEvent.EventOneofCase.WatchRefused:
                _hub.Emit(new EngineEvent.CameraWatchRefused(e.WatchRefused.Session,
                    e.WatchRefused.Message.Length > 0 ? e.WatchRefused.Message : "The server refused to send that camera."));
                break;
        }
    }

    /// <summary>Why the camera stopped, as the UI says it.</summary>
    public static string StopMessage(Ln.CameraStoppedEvent st)
    {
        switch (st.Reason)
        {
            case Ln.CameraStopReason.ServerEnded:
                return "The server turned your camera off.";
            case Ln.CameraStopReason.InvalidGops:
                return "The server rejected your camera's video.";
            case Ln.CameraStopReason.Disconnected:
                return "Disconnected.";
            case Ln.CameraStopReason.Permission:
                return "You do not have permission to share your camera in this channel.";
            case Ln.CameraStopReason.Refused:
                switch (ResultCodes.FromWire((int)st.Code))
                {
                    case ResultCode.Conflict:
                        return "Too many cameras are on in this channel.";
                    case ResultCode.PermissionDenied:
                        return "You do not have permission to share your camera in this channel.";
                    case ResultCode.Unimplemented:
                        return "Cameras are turned off on this server.";
                }
                break;
        }
        return st.Message.Length > 0 ? st.Message : "Your camera turned off.";
    }

    private void HandleCameraStats(Ln.Stats s)
    {
        if (s.CameraSend is null && s.CameraView.Count == 0) return;
        CameraSendStats? outgoing = null;
        if (s.CameraSend is { } cs)
        {
            outgoing = new CameraSendStats(cs.ShareId, cs.Step, cs.Steps, cs.Fps, cs.TargetFps, cs.Bitrate,
                cs.Layers.Select(l => new CameraLayerStats(l.Width, l.Height, l.Fps, l.Bitrate, l.Paused, l.Keyframes, l.FramesEncoded, l.EncodeMs))
                    .ToValueList());
        }
        var incoming = s.CameraView.ToValueMap(
            v => v.Session,
            v => new CameraViewStats(v.Session, v.ShareId, v.Layer, v.Width, v.Height, v.Fps, v.Bitrate, v.Frames, v.Dropped, v.Resets));
        _hub.Emit(new EngineEvent.CameraStats(new CameraStats(outgoing, incoming)));
    }
}
