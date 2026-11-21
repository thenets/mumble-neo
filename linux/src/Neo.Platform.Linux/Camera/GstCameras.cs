// Cameras through GStreamer: the PipeWire camera nodes (pipewiresrc), which
// is how a desktop shares one camera between apps and the only way into a
// Flatpak (through the camera portal's PipeWire remote), else V4L2 devices
// (v4l2src). The pipeline is CameraLogic.Pipeline: the preset's size and rate
// preferred (raw, then MJPEG), decodebin (jpegdec for MJPEG), videoconvert to
// I420, and an app sink that this class pulls on its own thread, so no GLib
// main loop is involved. Each picture goes to the handler as a RawCameraFrame
// over the mapped buffer, with GstVideoMeta's strides when the buffer has
// them (GStreamer's default layout otherwise).
//
// Why GStreamer and not libpipewire by P/Invoke: a pw_stream needs SPA pods
// built by hand for the format negotiation, MJPEG would need a decoder of its
// own, and V4L2 a second code path; GStreamer does all three with elements
// that ship with the GNOME runtime and every desktop distribution, and its
// device monitor lists PipeWire nodes and V4L2 devices alike (the PipeWire
// provider hides the V4L2 one when both see the same camera).
//
// Listing: on the host, gst_device_monitor ("Video/Source"); in the portal
// mode (a Flatpak, or NEO_CAMERA_BACKEND=portal), the PipeWire device
// provider on a portal remote, once the user allowed the camera this launch
// (the dialog comes when a camera is turned on, never to fill a menu).

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;
using Neo.Core;
using Neo.Shell;
using Neo.Video;

namespace Neo.Platform.Linux.Camera;

[SupportedOSPlatform("linux")]
public sealed class GstCameraDevices : ICameraDevices
{
    private static readonly TimeSpan ListCache = TimeSpan.FromSeconds(3);

    private readonly Lock _lock = new();
    private IReadOnlyList<CameraDeviceInfo> _cached = [];
    private DateTime _cachedAt = DateTime.MinValue;
    private bool _allowed;

    /// <param name="portal">Reach cameras through the camera portal (needed in a sandbox).</param>
    public GstCameraDevices(bool portal)
    {
        if (!Gst.Ready(out var why)) throw new CameraException(why);
        Portal = portal;
    }

    public bool Portal { get; }

    /// <summary>How long the portal's permission dialog may wait for the user.</summary>
    public TimeSpan PermissionTimeout { get; init; } = TimeSpan.FromMinutes(2);

    /// <summary>How the cameras are reached, for the log.</summary>
    public string Describe() => Portal
        ? "GStreamer over the camera portal's PipeWire remote"
        : $"GStreamer ({(Gst.HasElement("pipewiresrc") ? "PipeWire" : "no pipewiresrc")}, {(Gst.HasElement("v4l2src") ? "V4L2" : "no v4l2src")})";

    public IReadOnlyList<CameraDeviceInfo> List()
    {
        lock (_lock)
        {
            if (DateTime.UtcNow - _cachedAt < ListCache) return _cached;
        }
        IReadOnlyList<CameraDeviceInfo> list;
        try
        {
            list = Portal ? ListPortal() : ListMonitor();
        }
        catch (Exception e)
        {
            Log.Error("camera: listing the devices", e);
            list = [];
        }
        lock (_lock)
        {
            _cached = list;
            _cachedAt = DateTime.UtcNow;
        }
        return list;
    }

    private static List<CameraDeviceInfo> ListMonitor()
    {
        var monitor = Gst.gst_device_monitor_new();
        try
        {
            Gst.gst_device_monitor_add_filter(monitor, "Video/Source", 0);
            return Collect(Gst.gst_device_monitor_get_devices(monitor), portal: false);
        }
        finally
        {
            Gst.gst_object_unref(monitor);
        }
    }

    private List<CameraDeviceInfo> ListPortal()
    {
        bool allowed;
        lock (_lock) allowed = _allowed;
        if (!allowed) return [];
        var provider = Gst.gst_device_provider_factory_get_by_name("pipewiredeviceprovider");
        if (provider == 0) return [];
        try
        {
            // Older PipeWire plugins have no fd property: only the default camera then.
            if (!Gst.HasProperty(provider, "fd")) return [];
            var (portal, fd) = Sync(OpenRemoteAsync);
            using (portal)
            using (fd)
            {
                Gst.gst_util_set_object_arg(provider, "fd", fd.DangerousGetHandle().ToString(System.Globalization.CultureInfo.InvariantCulture));
                return Collect(Gst.gst_device_provider_get_devices(provider), portal: true);
            }
        }
        finally
        {
            Gst.gst_object_unref(provider);
        }
    }

    private static List<CameraDeviceInfo> Collect(nint list, bool portal)
    {
        var found = new List<(CameraTarget Target, string Name, string? V4l2Path)>();
        Gst.EachDevice(list, dev =>
        {
            var name = Gst.TakeString(Gst.gst_device_get_display_name(dev)) ?? "Camera";
            var st = Gst.gst_device_get_properties(dev);
            Dictionary<string, string> props;
            try
            {
                props = Gst.StringFields(st);
            }
            finally
            {
                if (st != 0) Gst.gst_structure_free(st);
            }
            if (CameraLogic.DeviceTarget(Gst.TypeName(dev), props, portal) is { } t) found.Add((t, name, CameraLogic.V4l2Path(props)));
        });
        var unique = CameraLogic.Dedupe(found);
        var names = CameraLogic.UniqueNames(unique.Select(f => f.Name).ToList());
        return unique.Select((f, i) => new CameraDeviceInfo(f.Target.ToString(), names[i])).ToList();
    }

    public ICameraSource Open(string deviceId, int width, int height, int fps)
    {
        var target = CameraTarget.Parse(deviceId);
        if (Portal) return OpenPortal(deviceId, target, width, height, fps);
        if (target is null)
        {
            var first = List().FirstOrDefault() ?? throw new CameraException("No camera was found.");
            target = CameraTarget.Parse(first.Id);
            deviceId = first.Id;
        }
        if (target is { Route: CameraRoute.PipeWire or CameraRoute.Portal } && !Gst.HasElement("pipewiresrc"))
            throw new CameraException(CameraLogic.UserMessage("no element pipewiresrc"));
        if (target is { Route: CameraRoute.V4l2 } && !Gst.HasElement("v4l2src"))
            throw new CameraException(CameraLogic.UserMessage("no element v4l2src"));
        var source = new GstCameraSource(deviceId, CameraLogic.Pipeline(CameraLogic.SourceElement(target), width, height, fps), null);
        return source.Prepare(fps);
    }

    private GstCameraSource OpenPortal(string deviceId, CameraTarget? target, int width, int height, int fps)
    {
        if (!Gst.HasElement("pipewiresrc")) throw new CameraException(CameraLogic.UserMessage("no element pipewiresrc"));
        var (portal, fd) = Sync(async () =>
        {
            var p = await CameraPortal.ConnectAsync().ConfigureAwait(false);
            try
            {
                await p.AccessAsync(PermissionTimeout).ConfigureAwait(false);
                return (p, await p.OpenPipeWireRemoteAsync().ConfigureAwait(false));
            }
            catch
            {
                p.Dispose();
                throw;
            }
        }, PermissionTimeout + TimeSpan.FromSeconds(10));
        lock (_lock)
        {
            if (!_allowed) _cachedAt = DateTime.MinValue;
            _allowed = true;
        }
        var owned = new Owned(portal, fd);
        try
        {
            var source = new GstCameraSource(deviceId,
                CameraLogic.Pipeline(CameraLogic.SourceElement(target, (int)fd.DangerousGetHandle()), width, height, fps), owned);
            return source.Prepare(fps);
        }
        catch
        {
            owned.Dispose();
            throw;
        }
    }

    private static async Task<(CameraPortal, SafeFileHandle)> OpenRemoteAsync()
    {
        var p = await CameraPortal.ConnectAsync().ConfigureAwait(false);
        try
        {
            await p.AccessAsync(TimeSpan.FromSeconds(10)).ConfigureAwait(false);
            return (p, await p.OpenPipeWireRemoteAsync().ConfigureAwait(false));
        }
        catch
        {
            p.Dispose();
            throw;
        }
    }

    /// <summary>Run a D-Bus exchange from a synchronous caller (List and Open are synchronous; Open runs off the UI thread).</summary>
    private static T Sync<T>(Func<Task<T>> run, TimeSpan? timeout = null)
    {
        var t = Task.Run(run);
        try
        {
            if (!t.Wait(timeout ?? TimeSpan.FromSeconds(15))) throw new CameraException("The camera portal did not answer.");
        }
        catch (AggregateException)
        {
            // Rethrown unwrapped below: the CameraException is the user's sentence.
        }
        return t.GetAwaiter().GetResult();
    }

    private sealed class Owned(CameraPortal portal, SafeFileHandle fd) : IDisposable
    {
        public void Dispose()
        {
            fd.Dispose();
            portal.Dispose();
        }
    }
}

/// <summary>One running capture pipeline, pulled on its own thread.</summary>
[SupportedOSPlatform("linux")]
internal sealed unsafe class GstCameraSource : ICameraSource
{
    private static readonly TimeSpan FirstFrameTimeout = TimeSpan.FromSeconds(10);

    private readonly Lock _lock = new();
    private readonly string _description;
    private IDisposable? _owned;
    private nint _pipeline;
    private nint _sink;
    private nint _bus;
    private Thread? _thread;
    private volatile bool _running;
    private bool _disposed;

    public GstCameraSource(string deviceId, string description, IDisposable? owned)
    {
        DeviceId = deviceId;
        _description = description;
        _owned = owned;
    }

    public string DeviceId { get; }
    public int Width { get; private set; }
    public int Height { get; private set; }
    public int Fps { get; private set; }

    /// <summary>Build the pipeline, start it and wait for the first picture (its size and rate are the capture's). Throws CameraException.</summary>
    public GstCameraSource Prepare(int fpsAsked)
    {
        try
        {
            PrepareCore(fpsAsked);
            Log.Info($"camera: {DeviceId} {Width}x{Height} at {Fps} fps ({_description.Split(" ! ")[0]})");
            return this;
        }
        catch (Exception e)
        {
            Dispose();
            if (e is CameraException) throw;
            throw new CameraException(CameraLogic.UserMessage(e.Message), e);
        }
    }

    private void PrepareCore(int fpsAsked)
    {
        nint err = 0;
        _pipeline = Gst.gst_parse_launch(_description, &err);
        var parseError = Gst.TakeError(err);
        if (_pipeline == 0)
            throw new CameraException(CameraLogic.UserMessage(parseError ?? "the pipeline could not be built"));
        if (parseError is not null) Log.Info($"camera: pipeline warning: {parseError}");
        _sink = Gst.gst_bin_get_by_name(_pipeline, CameraLogic.SinkName);
        _bus = Gst.gst_element_get_bus(_pipeline);
        if (_sink == 0 || _bus == 0) throw new CameraException("The camera pipeline has no sink.");
        if (Gst.gst_element_set_state(_pipeline, Gst.StatePlaying) == Gst.StateChangeFailure)
            throw new CameraException(CameraLogic.UserMessage(Gst.PopError(_bus) ?? "the camera would not start"));
        var end = DateTime.UtcNow + FirstFrameTimeout;
        while (DateTime.UtcNow < end)
        {
            if (Gst.PopError(_bus) is { } why)
            {
                Log.Info($"camera: {DeviceId}: {why}");
                throw new CameraException(CameraLogic.UserMessage(why));
            }
            var sample = Gst.gst_app_sink_try_pull_sample(_sink, 200_000_000);
            if (sample == 0) continue;
            try
            {
                var (w, h, f) = Shape(sample, fpsAsked);
                Width = w;
                Height = h;
                Fps = f;
            }
            finally
            {
                Gst.gst_mini_object_unref(sample);
            }
            if (Width > 0 && Height > 0) return;
        }
        throw new CameraException("The camera sent no picture.");
    }

    private static (int W, int H, int Fps) Shape(nint sample, int fallbackFps)
    {
        var caps = Gst.gst_sample_get_caps(sample);
        if (caps == 0) return (0, 0, fallbackFps);
        var st = Gst.gst_caps_get_structure(caps, 0);
        if (st == 0) return (0, 0, fallbackFps);
        Gst.gst_structure_get_int(st, "width", out var w);
        Gst.gst_structure_get_int(st, "height", out var h);
        var fps = Gst.gst_structure_get_fraction(st, "framerate", out var num, out var den) != 0 ? CameraLogic.Fps(num, den, fallbackFps) : fallbackFps;
        return (w, h, fps);
    }

    public void Start(ICameraFrameHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        lock (_lock)
        {
            if (_disposed || _thread is not null || _pipeline == 0) return;
            _running = true;
            _thread = new Thread(() => Run(handler)) { IsBackground = true, Name = "neo-camera-gst" };
            _thread.Start();
        }
    }

    private void Run(ICameraFrameHandler handler)
    {
        while (_running)
        {
            var sample = Gst.gst_app_sink_try_pull_sample(_sink, 100_000_000);
            if (sample == 0)
            {
                if (!_running) break;
                if (Gst.PopError(_bus) is { } why)
                {
                    Log.Info($"camera: {DeviceId} stopped: {why}");
                    _running = false;
                    try
                    {
                        handler.OnCameraLost(CameraLogic.UserMessage(why));
                    }
                    catch (Exception e)
                    {
                        Log.Error("camera: OnCameraLost", e);
                    }
                    break;
                }
                continue;
            }
            try
            {
                Deliver(sample, handler);
            }
            catch (Exception e)
            {
                // A handler's or a buffer's problem never stops the capture.
                Log.Error("camera: frame", e);
            }
            finally
            {
                Gst.gst_mini_object_unref(sample);
            }
        }
    }

    private void Deliver(nint sample, ICameraFrameHandler handler)
    {
        var (w, h, _) = Shape(sample, Fps);
        if (w <= 0 || h <= 0) return;
        var buffer = Gst.gst_sample_get_buffer(sample);
        if (buffer == 0) return;
        Gst.MapInfo map;
        if (Gst.gst_buffer_map(buffer, &map, Gst.MapRead) == 0) return;
        try
        {
            int sy, su, sv;
            long oy, ou, ov;
            var meta = Gst.gst_buffer_get_video_meta(buffer);
            if (meta != 0 && Gst.VideoMeta(meta) is { Planes: >= 3 } m)
            {
                (sy, su, sv) = (m.Stride[0], m.Stride[1], m.Stride[2]);
                (oy, ou, ov) = ((long)m.Offset[0], (long)m.Offset[1], (long)m.Offset[2]);
            }
            else
            {
                var l = CameraLogic.GstI420Layout(w, h);
                (sy, su, sv) = (l.StrideY, l.StrideUV, l.StrideUV);
                (oy, ou, ov) = (0, l.OffsetU, l.OffsetV);
            }
            var ch = (h + 1) / 2;
            long ly = (long)sy * h, lu = (long)su * ch, lv = (long)sv * ch;
            var size = (long)map.Size;
            if (sy < w || oy < 0 || ou < 0 || ov < 0 || oy + ly > size || ou + lu > size || ov + lv > size) return;
            var data = (byte*)map.Data;
            var frame = new RawCameraFrame(RawPixelFormat.I420, w, h,
                new ReadOnlySpan<byte>(data + oy, (int)ly), sy,
                new ReadOnlySpan<byte>(data + ou, (int)lu), su,
                new ReadOnlySpan<byte>(data + ov, (int)lv), sv, 0);
            Width = w;
            Height = h;
            handler.OnCameraFrame(in frame);
        }
        finally
        {
            Gst.gst_buffer_unmap(buffer, &map);
        }
    }

    public void Stop()
    {
        Thread? t;
        lock (_lock)
        {
            t = _thread;
            _thread = null;
            _running = false;
        }
        if (t is not null && t != Thread.CurrentThread) t.Join();
    }

    public void Dispose()
    {
        Stop();
        lock (_lock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        if (_pipeline != 0) Gst.gst_element_set_state(_pipeline, Gst.StateNull);
        if (_sink != 0) Gst.gst_object_unref(_sink);
        if (_bus != 0) Gst.gst_object_unref(_bus);
        if (_pipeline != 0) Gst.gst_object_unref(_pipeline);
        _sink = _bus = _pipeline = 0;
        _owned?.Dispose();
        _owned = null;
    }
}
