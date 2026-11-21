// Camera video as the app sees it (docs/protocol.md section 12), the native
// port of web/src/state/camera.ts and the camera parts of
// web/src/contracts/engine.ts:
//
//   - CameraQuality: the presets, as the sender's cap ("Camera quality") and
//     the viewer's ("Incoming video quality");
//   - LocalCameraState: your own camera, as the engine runs it;
//   - CameraWant: one camera the UI wants received, with its viewer preset
//     and the size of the tile it is drawn in (libneo works out the Auto cap
//     from the tile and the camera's shape, docs/libneo.md "Watching");
//   - CameraSelectors: the pure selectors (who has a camera in your channel,
//     what the grid shows, the wanted set, why you cannot turn yours on).
//
// Who has a camera on is roster state (User.Camera). Your own camera is live
// in the UI only when the engine and the server agree (LocalCameraState.Live
// and your User.Camera), as on the web.

namespace Neo.Core;

/// <summary>A camera quality preset (libneo.v1.CameraQuality; declaration order = wire number).</summary>
public enum CameraQuality { Auto, High, Mid, Low, VeryLow }

public static class CameraQualities
{
    /// <summary>Every preset in the menus' order.</summary>
    public static readonly IReadOnlyList<CameraQuality> Order =
        [CameraQuality.Auto, CameraQuality.High, CameraQuality.Mid, CameraQuality.Low, CameraQuality.VeryLow];

    /// <summary>The web's name ("verylow").</summary>
    public static string RawValue(this CameraQuality q) => q switch
    {
        CameraQuality.Auto => "auto",
        CameraQuality.High => "high",
        CameraQuality.Mid => "mid",
        CameraQuality.Low => "low",
        _ => "verylow",
    };

    public static CameraQuality? FromRaw(string? raw) => raw switch
    {
        "auto" => CameraQuality.Auto,
        "high" => CameraQuality.High,
        "mid" => CameraQuality.Mid,
        "low" => CameraQuality.Low,
        "verylow" => CameraQuality.VeryLow,
        _ => null,
    };

    /// <summary>The menu label (web cameraLabels.ts).</summary>
    public static string Label(this CameraQuality q) => q switch
    {
        CameraQuality.Auto => "Auto",
        CameraQuality.High => "High",
        CameraQuality.Mid => "Mid",
        CameraQuality.Low => "Low",
        _ => "Very low",
    };

    /// <summary>What the preset sends, for the camera menu and Settings.</summary>
    public static string SendDescription(this CameraQuality q) => q switch
    {
        CameraQuality.Auto => "Up to 720p at 30 fps, adapting to your connection",
        CameraQuality.High => "Up to 720p at 30 fps",
        CameraQuality.Mid => "Up to 540p at 30 fps, 1 Mbit/s",
        CameraQuality.Low => "Up to 360p at 30 fps, 500 kbit/s",
        _ => "180p at 15 fps, 150 kbit/s",
    };

    /// <summary>What the preset receives of each camera.</summary>
    public static string ViewDescription(this CameraQuality q) => q switch
    {
        CameraQuality.Auto => "Sized to each tile, adapting to your connection",
        CameraQuality.High => "The best each camera sends",
        CameraQuality.Mid => "Up to 540p at 30 fps",
        CameraQuality.Low => "Up to 360p at 15 fps",
        _ => "Up to 180p at 8 fps",
    };

    /// <summary>
    /// The capture to ask the device for (docs/protocol.md section 12, Send
    /// quality presets): 1280x720 at 30 fps for Auto and High down to 640x360
    /// at 15 fps for Very low (libneo scales down from there).
    /// </summary>
    public static (int Width, int Height, int Fps) Capture(this CameraQuality q) => q switch
    {
        CameraQuality.Mid => (960, 540, 30),
        CameraQuality.Low => (640, 360, 30),
        CameraQuality.VeryLow => (640, 360, 15),
        _ => (1280, 720, 30),
    };
}

/// <summary>What this client can do with cameras.</summary>
public sealed record CameraSupport(
    /// <summary>Has a camera device and a VP9 encoder: may turn the camera on.</summary>
    bool Encode,
    /// <summary>Has a VP9 decoder: sees other people's cameras.</summary>
    bool Decode,
    /// <summary>Why Encode or Decode is false, for a tooltip.</summary>
    string? Reason = null)
{
    public static readonly CameraSupport None = new(false, false, "Camera video is not available in this build");
}

public enum LocalCameraPhase { Idle, Starting, Live }

/// <summary>Your own camera as the engine runs it (web LocalCameraState).</summary>
public abstract record LocalCameraState
{
    private LocalCameraState() { }

    /// <summary>Off; Error says why it ended or could not start (null: by choice).</summary>
    public sealed record Idle(string? Error = null) : LocalCameraState;

    /// <summary>Opening the device, or waiting for CameraStarted (also while restarting after a reconnect).</summary>
    public sealed record Starting : LocalCameraState;

    /// <summary>Sending: the declared size and frame rate of the step being sent.</summary>
    public sealed record Live(uint ShareId, uint Width, uint Height, uint Framerate, CameraQuality Quality, string Device) : LocalCameraState;

    public static readonly LocalCameraState Off = new Idle();

    public LocalCameraPhase Phase => this switch
    {
        Idle => LocalCameraPhase.Idle,
        Starting => LocalCameraPhase.Starting,
        _ => LocalCameraPhase.Live,
    };
}

/// <summary>Turning your camera on: the device ("" = the default) and the send preset.</summary>
public sealed record CameraStartRequest(string Device = "", CameraQuality Quality = CameraQuality.Auto);

/// <summary>
/// One camera the UI wants received (libneo.v1.CameraWant): the viewer preset
/// and the tile it is drawn in, in device pixels (0 x 0: not measured yet).
/// </summary>
public sealed record CameraWant(uint Session, CameraQuality Quality, uint TileWidth = 0, uint TileHeight = 0);

/// <summary>A camera tile's report: in view or not, and its size in device-independent pixels at a scale.</summary>
public sealed record CameraTile(bool Visible, double Width, double Height, double Scale = 1)
{
    /// <summary>The tile in device pixels.</summary>
    public (uint Width, uint Height) DevicePixels =>
        Width <= 0 || Height <= 0 ? (0, 0) : ((uint)Math.Round(Width * Math.Max(Scale, 0.1)), (uint)Math.Round(Height * Math.Max(Scale, 0.1)));
}

/// <summary>Your camera as the voice bar shows it (web OwnCamera).</summary>
public abstract record OwnCamera
{
    private OwnCamera() { }

    public sealed record Idle : OwnCamera;
    public sealed record Starting : OwnCamera;
    public sealed record Live(uint Width, uint Height, uint Framerate) : OwnCamera;
}

/// <summary>Our camera's send side, from libneo's stats (camera_send).</summary>
public sealed record CameraSendStats(
    uint ShareId, uint Step, uint Steps, double Fps, uint TargetFps, uint Bitrate, ValueList<CameraLayerStats> Layers);

/// <summary>One layer we send.</summary>
public sealed record CameraLayerStats(uint Width, uint Height, double Fps, uint Bitrate, bool Paused, uint Keyframes, uint FramesEncoded, double EncodeMs);

/// <summary>One camera we watch, from libneo's stats (camera_view).</summary>
public sealed record CameraViewStats(
    uint Session, uint ShareId, int Layer, uint Width, uint Height, double Fps, uint Bitrate, uint Frames, uint Dropped, uint Resets);

/// <summary>The camera pipeline's stats, about once a second while connected.</summary>
public sealed record CameraStats(CameraSendStats? Outgoing = null, ValueMap<uint, CameraViewStats> Incoming = default);

/// <summary>The selectors of web state/camera.ts.</summary>
public static class CameraSelectors
{
    /// <summary>Changes to the wanted set reach the engine after this long without another.</summary>
    public const double WatchDebounceMs = 250;

    /// <summary>The window hidden this long stops receiving cameras (they come back when it shows again).</summary>
    public const double HiddenStopMs = 10_000;

    /// <summary>Live only when the engine and the server agree.</summary>
    public static OwnCamera Own(LocalCameraState local, User? self) => local switch
    {
        LocalCameraState.Idle => new OwnCamera.Idle(),
        LocalCameraState.Live l when self?.Camera is not null => new OwnCamera.Live(l.Width, l.Height, l.Framerate),
        _ => new OwnCamera.Starting(),
    };

    /// <summary>Why you cannot turn your camera on right now, or null when you can.</summary>
    public static string? Blocker(AppState s, CameraSupport? support)
    {
        var me = s.SelfUser;
        if (me is null || s.Status is not ConnectionStatus.Connected) return "Not connected";
        if (s.Config?.Camera.Enabled != true) return "Cameras are turned off on this server";
        if (support is null) return "Checking whether this computer can send video…";
        if (!support.Encode) return support.Reason ?? "This computer cannot send camera video";
        if (!Reducer.Can(s, me.Channel, Perm.Camera)) return "You do not have permission to share your camera in this channel";
        return null;
    }

    /// <summary>The other users of your channel with their camera on, by name.</summary>
    public static List<User> ChannelCameras(AppState s)
    {
        if (s.SelfUser is not { } me) return [];
        return s.Users.Values
            .Where(u => u.Session != me.Session && u.Channel == me.Channel && u.Camera is not null)
            .OrderBy(u => u.Name, StringComparer.CurrentCulture).ThenBy(u => u.Session)
            .ToList();
    }

    /// <summary>The cameras the grid shows: all of your channel's, or only the ones you chose when they do not show by themselves.</summary>
    public static List<User> GridCameras(AppState s, bool autoShow, IReadOnlySet<uint> shown)
    {
        var all = ChannelCameras(s);
        return autoShow ? all : all.Where(u => shown.Contains(u.Session)).ToList();
    }

    /// <summary>
    /// The cameras to receive and their wants: the grid's cameras whose tile
    /// is in view (an unreported tile counts as in view, unmeasured), none
    /// while the window has been hidden for a while or this client cannot
    /// decode, at most NEO_CAMERA_MAX_WATCHED.
    /// </summary>
    public static List<CameraWant> Wanted(AppState s, CameraWantedInputs o)
    {
        if (o.Hidden || !o.Decode || s.Status is not ConnectionStatus.Connected) return [];
        var output = new List<CameraWant>();
        foreach (var u in GridCameras(s, o.AutoShow, o.Shown))
        {
            var tile = o.Tiles.GetValueOrDefault(u.Session);
            if (tile is { Visible: false }) continue;
            var (w, h) = tile?.DevicePixels ?? (0u, 0u);
            output.Add(new CameraWant(u.Session, o.ViewQuality, w, h));
            if (output.Count == Neo.Native.LibNeo.CameraMaxWatched) break;
        }
        return output;
    }
}

/// <summary>What the wanted set depends on besides the roster.</summary>
public sealed record CameraWantedInputs(
    bool AutoShow,
    IReadOnlySet<uint> Shown,
    IReadOnlyDictionary<uint, CameraTile> Tiles,
    CameraQuality ViewQuality,
    bool Hidden,
    bool Decode);
