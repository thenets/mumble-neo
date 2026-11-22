// The cameras on Windows (PlatformServices.CameraDevices): Media Foundation
// through its WinRT face, Windows.Media.Capture.
//
//   - List: the video capture devices (DeviceClass.VideoCapture), kept
//     current by a DeviceWatcher (cameras plugged in or out while the app
//     runs); the id is the device interface path, what MediaCapture's
//     VideoDeviceId takes. "" (System default) is the first camera on the
//     front panel, else the first listed (CameraLogic.DefaultIndex).
//   - Open: a MediaCapture on the device (video only, frames in CPU memory,
//     exclusive control so the format can be set), its colour source set to
//     the format nearest the preset's capture (CameraLogic.PickFormat), and a
//     MediaFrameReader asking for NV12: Media Foundation converts MJPEG and
//     YUY2 cameras on the way. The reader is started here, so a camera that is
//     denied, busy or gone fails in Open with a sentence (CameraLogic.UserMessage),
//     on the bridge's worker thread, not later.
//   - Frames: FrameArrived (a Media Foundation worker thread) takes the
//     latest frame, locks its SoftwareBitmap and hands the NV12 planes to the
//     handler in place (IMemoryBufferByteAccess), under a lock that Stop takes,
//     so no frame is delivered after Stop returns. The capture time is the
//     frame's SystemRelativeTime (QPC, as MonoClock).
//   - Lost: MediaCapture.Failed (unplugged, another app took it) and the
//     camera stream blocked for privacy become OnCameraLost.
//
// The async WinRT calls are waited on synchronously off any UI thread (Open
// runs on the bridge's worker; Stop moves to the thread pool), as WicImageCodec
// does. Camera access for a desktop app is Windows Settings > Privacy &
// security > Camera > "Let desktop apps access your camera": when it is off,
// MediaCapture.InitializeAsync throws UnauthorizedAccessException.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Core;
using Neo.Native;
using Neo.Shell;
using Neo.Video;
using Windows.Devices.Enumeration;
using Windows.Graphics.Imaging;
using Windows.Media.Capture;
using Windows.Media.Capture.Frames;
using Windows.Media.MediaProperties;

namespace Neo.Platform.Camera;

[SupportedOSPlatform("windows10.0.19041.0")]
public static class WindowsCameras
{
    /// <summary>The cameras for this launch (never null: a camera can be plugged in later).</summary>
    public static ICameraDevices? Create()
    {
        var d = new WindowsCameraDevices();
        Log.Info("camera: Media Foundation (MediaCapture, MediaFrameReader as NV12)");
        return d;
    }
}

/// <summary>The video capture devices, kept current by a DeviceWatcher.</summary>
[SupportedOSPlatform("windows10.0.19041.0")]
public sealed class WindowsCameraDevices : ICameraDevices
{
    private readonly Lock _lock = new();
    private readonly Dictionary<string, DeviceInformation> _devices = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<string> _order = [];
    private readonly ManualResetEventSlim _enumerated = new(false);
    private DeviceWatcher? _watcher;

    /// <summary>A camera came or went (on a watcher thread).</summary>
    public event Action? Changed;

    public WindowsCameraDevices()
    {
        try
        {
            var w = DeviceInformation.CreateWatcher(DeviceClass.VideoCapture);
            w.Added += (_, info) => Put(info);
            w.Updated += (_, update) =>
            {
                lock (_lock)
                {
                    if (_devices.TryGetValue(update.Id, out var info)) info.Update(update);
                }
                Changed?.Invoke();
            };
            w.Removed += (_, update) =>
            {
                lock (_lock)
                {
                    _devices.Remove(update.Id);
                    _order.RemoveAll(id => string.Equals(id, update.Id, StringComparison.OrdinalIgnoreCase));
                }
                Changed?.Invoke();
            };
            w.EnumerationCompleted += (_, _) => _enumerated.Set();
            w.Stopped += (_, _) => _enumerated.Set();
            w.Start();
            _watcher = w;
        }
        catch (Exception e)
        {
            // No watcher: List enumerates each time.
            Log.Error("camera: device watcher", e);
            _watcher = null;
            _enumerated.Set();
        }
    }

    private void Put(DeviceInformation info)
    {
        lock (_lock)
        {
            if (!_devices.ContainsKey(info.Id)) _order.Add(info.Id);
            _devices[info.Id] = info;
        }
        Changed?.Invoke();
    }

    /// <summary>The cameras present, in the order Windows listed them (enabled ones only).</summary>
    private List<DeviceInformation> Present()
    {
        // The watcher's first pass takes a moment after launch: wait for it, briefly.
        if (_watcher is not null) _enumerated.Wait(TimeSpan.FromSeconds(2));
        List<DeviceInformation> found;
        lock (_lock)
        {
            found = _order.Select(id => _devices[id]).Where(d => d.IsEnabled).ToList();
        }
        if (found.Count > 0 || _watcher is not null && _enumerated.IsSet) return found;
        try
        {
            var all = DeviceInformation.FindAllAsync(DeviceClass.VideoCapture).AsTask().GetAwaiter().GetResult();
            return all.Where(d => d.IsEnabled).ToList();
        }
        catch (Exception e)
        {
            Log.Error("camera: list", e);
            return [];
        }
    }

    public IReadOnlyList<CameraDeviceInfo> List()
    {
        var present = Present();
        var names = CameraLogic.UniqueNames(present.Select(d => d.Name).ToList());
        return present.Select((d, i) => new CameraDeviceInfo(d.Id, names[i])).ToList();
    }

    public ICameraSource Open(string deviceId, int width, int height, int fps)
    {
        var present = Present();
        DeviceInformation device;
        if (deviceId.Length == 0)
        {
            var i = CameraLogic.DefaultIndex(present.Select(d => d.EnclosureLocation?.Panel == Panel.Front).ToList());
            if (i < 0) throw new CameraException(CameraLogic.NoCameraMessage);
            device = present[i];
        }
        else
        {
            device = present.FirstOrDefault(d => string.Equals(d.Id, deviceId, StringComparison.OrdinalIgnoreCase))
                ?? throw new CameraException(present.Count == 0 ? CameraLogic.NoCameraMessage : CameraLogic.NotConnectedMessage);
        }
        return WindowsCameraSource.Open(device.Id, device.Name, width, height, fps);
    }
}

/// <summary>One open camera: a MediaCapture and its NV12 frame reader, started.</summary>
[SupportedOSPlatform("windows10.0.19041.0")]
public sealed class WindowsCameraSource : ICameraSource
{
    // IMemoryBufferByteAccess (MemoryBuffer.h): IUnknown, then GetBuffer(BYTE**, UINT32*).
    private static readonly Guid IidMemoryBufferByteAccess = new("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D");

    private readonly MediaCapture _capture;
    private readonly MediaFrameReader _reader;
    private readonly object _deliver = new();
    private ICameraFrameHandler? _handler;
    private volatile bool _running = true;
    private bool _lostSaid;
    private bool _formatLogged;
    private bool _disposed;

    private WindowsCameraSource(MediaCapture capture, MediaFrameReader reader, string deviceId, int width, int height, int fps)
    {
        _capture = capture;
        _reader = reader;
        DeviceId = deviceId;
        Width = width;
        Height = height;
        Fps = fps;
    }

    public string DeviceId { get; }
    public int Width { get; }
    public int Height { get; }
    public int Fps { get; }

    /// <summary>Open, configure and start a camera; throws CameraException with a sentence.</summary>
    internal static WindowsCameraSource Open(string deviceId, string name, int width, int height, int fps)
    {
        var capture = new MediaCapture();
        MediaFrameReader? reader = null;
        try
        {
            var settings = new MediaCaptureInitializationSettings
            {
                VideoDeviceId = deviceId,
                StreamingCaptureMode = StreamingCaptureMode.Video,
                MemoryPreference = MediaCaptureMemoryPreference.Cpu,
                SharingMode = MediaCaptureSharingMode.ExclusiveControl,
            };
            Wait(capture.InitializeAsync(settings).AsTask());

            var source = PickSource(capture) ?? throw new CameraException(CameraLogic.NoFormatMessage);
            var formats = source.SupportedFormats.ToList();
            var described = formats.Select(Describe).ToList();
            var pick = CameraLogic.PickFormat(described, width, height, fps);
            if (pick >= 0)
            {
                try
                {
                    Wait(source.SetFormatAsync(formats[pick]).AsTask());
                }
                catch (Exception e) when (e is not CameraException)
                {
                    // The camera keeps its current format; the reader still converts it.
                    Log.Error($"camera: set format {described[pick]}", e);
                }
            }
            var current = Describe(source.CurrentFormat);
            reader = Wait(capture.CreateFrameReaderAsync(source, MediaEncodingSubtypes.Nv12).AsTask());
            reader.AcquisitionMode = MediaFrameReaderAcquisitionMode.Realtime;
            var cam = new WindowsCameraSource(capture, reader, deviceId,
                current.Width > 0 ? current.Width : width, current.Height > 0 ? current.Height : height,
                current.Fps > 0 ? Math.Max(1, (int)Math.Round(current.Fps)) : fps);
            reader.FrameArrived += cam.OnFrameArrived;
            capture.Failed += cam.OnFailed;
            capture.CameraStreamStateChanged += cam.OnStreamState;
            var status = Wait(reader.StartAsync().AsTask());
            // A failed start: the catch below releases the reader and the device.
            if (CameraLogic.StartStatusMessage(status.ToString()) is { } why) throw new CameraException(why);
            Log.Info($"camera: {name}: {current.Subtype} {current.Width}x{current.Height} at {current.Fps:0.#} fps, read as NV12");
            return cam;
        }
        catch (CameraException)
        {
            reader?.Dispose();
            capture.Dispose();
            throw;
        }
        catch (Exception e)
        {
            reader?.Dispose();
            capture.Dispose();
            Log.Error($"camera: open {name}", e);
            throw new CameraException(e is UnauthorizedAccessException ? CameraLogic.DeniedMessage : CameraLogic.UserMessage(e.HResult, e.Message), e);
        }
    }

    /// <summary>The colour source: a record stream, else a preview one, else any colour source.</summary>
    private static MediaFrameSource? PickSource(MediaCapture capture)
    {
        var colour = capture.FrameSources.Values.Where(s => s.Info.SourceKind == MediaFrameSourceKind.Color).ToList();
        return colour.FirstOrDefault(s => s.Info.MediaStreamType == MediaStreamType.VideoRecord)
            ?? colour.FirstOrDefault(s => s.Info.MediaStreamType == MediaStreamType.VideoPreview)
            ?? colour.FirstOrDefault();
    }

    private static CameraFormat Describe(MediaFrameFormat? f)
    {
        if (f is null) return new CameraFormat("", 0, 0, 0);
        var v = f.VideoFormat;
        var rate = f.FrameRate is { } r ? CameraLogic.Fps(r.Numerator, r.Denominator, 0) : 0;
        return new CameraFormat(f.Subtype ?? "", (int)(v?.Width ?? 0), (int)(v?.Height ?? 0), rate);
    }

    private static T Wait<T>(Task<T> task) => task.GetAwaiter().GetResult();

    private static void Wait(Task task) => task.GetAwaiter().GetResult();

    public void Start(ICameraFrameHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        lock (_deliver)
        {
            if (_running) _handler = handler;
        }
    }

    private void OnFrameArrived(MediaFrameReader sender, MediaFrameArrivedEventArgs args)
    {
        lock (_deliver)
        {
            if (!_running || _handler is not { } handler) return;
            try
            {
                using var frame = sender.TryAcquireLatestFrame();
                if (frame?.VideoMediaFrame?.SoftwareBitmap is not { } bitmap) return;
                var captureNs = CameraLogic.CaptureNs(frame.SystemRelativeTime?.Ticks, MonoClock.NowNs);
                if (bitmap.BitmapPixelFormat == BitmapPixelFormat.Nv12)
                {
                    Deliver(handler, bitmap, captureNs);
                }
                else
                {
                    // The reader was asked for NV12; a driver that hands out something else is converted here.
                    if (!_formatLogged)
                    {
                        _formatLogged = true;
                        Log.Info($"camera: frames arrive as {bitmap.BitmapPixelFormat}, converting to NV12");
                    }
                    using var nv12 = SoftwareBitmap.Convert(bitmap, BitmapPixelFormat.Nv12);
                    Deliver(handler, nv12, captureNs);
                }
            }
            catch (Exception e)
            {
                if (!_formatLogged)
                {
                    _formatLogged = true;
                    Log.Error("camera: frame", e);
                }
            }
        }
    }

    /// <summary>Hand an NV12 bitmap's planes, in place, to the handler (under _deliver).</summary>
    private static unsafe void Deliver(ICameraFrameHandler handler, SoftwareBitmap bitmap, ulong captureNs)
    {
        int w = bitmap.PixelWidth, h = bitmap.PixelHeight;
        if (w <= 0 || h <= 0) return;
        using var buffer = bitmap.LockBuffer(BitmapBufferAccessMode.Read);
        if (buffer.GetPlaneCount() < 2) return;
        var yd = buffer.GetPlaneDescription(0);
        var uvd = buffer.GetPlaneDescription(1);
        using var reference = buffer.CreateReference();
        if (!Bytes(reference, out var data, out var capacity)) return;
        var yLen = CameraLogic.PlaneLength(yd.StartIndex, yd.Stride, h, capacity);
        var ch = (h + 1) / 2;
        var uvLen = CameraLogic.PlaneLength(uvd.StartIndex, uvd.Stride, ch, capacity);
        if (!CameraLogic.PlaneHolds(yLen, yd.Stride, h, w) || !CameraLogic.PlaneHolds(uvLen, uvd.Stride, ch, (w + 1) / 2 * 2)) return;
        var frame = new RawCameraFrame(RawPixelFormat.Nv12, w, h,
            new ReadOnlySpan<byte>(data + yd.StartIndex, yLen), yd.Stride,
            new ReadOnlySpan<byte>(data + uvd.StartIndex, uvLen), uvd.Stride,
            ReadOnlySpan<byte>.Empty, 0, captureNs);
        handler.OnCameraFrame(in frame);
    }

    /// <summary>The bytes behind a locked buffer's reference (IMemoryBufferByteAccess::GetBuffer); valid while the reference lives.</summary>
    private static unsafe bool Bytes(Windows.Foundation.IMemoryBufferReference reference, out byte* data, out uint capacity)
    {
        data = null;
        capacity = 0;
        if (reference is not WinRT.IWinRTObject winrt) return false;
        var unknown = winrt.NativeObject.ThisPtr;
        if (Marshal.QueryInterface(unknown, in IidMemoryBufferByteAccess, out var access) < 0 || access == 0) return false;
        try
        {
            byte* d;
            uint c;
            var getBuffer = (delegate* unmanaged[Stdcall]<nint, byte**, uint*, int>)(*(void***)access)[3];
            if (getBuffer(access, &d, &c) < 0 || d == null) return false;
            data = d;
            capacity = c;
            return true;
        }
        finally
        {
            Marshal.Release(access);
        }
    }

    private void OnFailed(MediaCapture sender, MediaCaptureFailedEventArgs e) =>
        Lost(CameraLogic.UserMessage(unchecked((int)e.Code), e.Message));

    private void OnStreamState(MediaCapture sender, object args)
    {
        try
        {
            switch (sender.CameraStreamState)
            {
                case Windows.Media.Devices.CameraStreamState.BlockedForPrivacy:
                    Lost(CameraLogic.DeniedMessage);
                    break;
                case Windows.Media.Devices.CameraStreamState.Shutdown:
                    Lost("The camera stopped (it was unplugged, or another app took it).");
                    break;
            }
        }
        catch (Exception e)
        {
            Log.Error("camera: stream state", e);
        }
    }

    private void Lost(string message)
    {
        ICameraFrameHandler? handler;
        lock (_deliver)
        {
            if (!_running || _lostSaid) return;
            _lostSaid = true;
            handler = _handler;
        }
        Log.Info($"camera: lost: {message}");
        // Outside the lock: the engine may close the camera from here.
        handler?.OnCameraLost(message);
    }

    public void Stop()
    {
        lock (_deliver)
        {
            if (!_running) return;
            _running = false;
            _handler = null;
        }
        // No frame is being delivered now, and none will be. Stop the reader off this thread (it may be the UI's).
        var reader = _reader;
        var stop = Task.Run(() =>
        {
            try
            {
                reader.FrameArrived -= OnFrameArrived;
                reader.StopAsync().AsTask().GetAwaiter().GetResult();
            }
            catch (Exception e)
            {
                Log.Error("camera: stop", e);
            }
        });
        if (!stop.Wait(TimeSpan.FromSeconds(3))) Log.Info("camera: the frame reader is slow to stop; going on");
    }

    public void Dispose()
    {
        Stop();
        lock (_deliver)
        {
            if (_disposed) return;
            _disposed = true;
        }
        // Released before returning (bounded), so the same camera can be opened again at once.
        var capture = _capture;
        var reader = _reader;
        var release = Task.Run(() =>
        {
            try
            {
                capture.Failed -= OnFailed;
                capture.CameraStreamStateChanged -= OnStreamState;
                reader.Dispose();
                capture.Dispose();
            }
            catch (Exception e)
            {
                Log.Error("camera: dispose", e);
            }
        });
        if (!release.Wait(TimeSpan.FromSeconds(3))) Log.Info("camera: the camera is slow to close; going on");
    }
}
