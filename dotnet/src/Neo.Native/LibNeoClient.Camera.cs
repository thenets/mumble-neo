using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Google.Protobuf;
using Libneo.V1;

namespace Neo.Native;

// Camera video on the libneo client (docs/libneo.md, "Camera video"). The
// camera callbacks are registered at creation when ClientConfig.camera is
// set (they must be before neo_connect); on_camera_frame reaches the
// receiver through the same GCHandle ctx as the other callbacks.
public sealed unsafe partial class LibNeoClient
{
    /// <summary>ClientConfig.camera was set and the camera callbacks are registered: camera-v1 goes in Hello.</summary>
    public bool CameraEnabled { get; }

    public void CameraStart(CameraStartOptions options) => StartOrReplace(options, replace: false);

    public void CameraReplace(CameraStartOptions options) => StartOrReplace(options, replace: true);

    private void StartOrReplace(CameraStartOptions options, bool replace)
    {
        ArgumentNullException.ThrowIfNull(options);
        var pb = options.ToByteArray();
        var h = Handle();
        fixed (byte* p = pb)
        {
            LibNeoException.Check(replace
                ? LibNeo.neo_camera_replace(h, p, (nuint)pb.Length)
                : LibNeo.neo_camera_start(h, p, (nuint)pb.Length));
        }
    }

    public void CameraSetQuality(CameraQuality quality) =>
        LibNeoException.Check(LibNeo.neo_camera_set_quality(Handle(), (int)quality));

    public void CameraStop()
    {
        var h = LiveHandle();
        if (h > 0) LibNeo.neo_camera_stop(h);
    }

    public long CameraFrame(ulong captureMonoNs, out CameraOrder order)
    {
        order = default;
        var h = LiveHandle();
        if (h <= 0) return LibNeo.EClosed;
        NeoCameraOrder o;
        var rc = LibNeo.neo_camera_frame(h, captureMonoNs, &o);
        order = CameraOrder.From(o);
        return rc;
    }

    public int CameraSubmit(uint token, int layer, byte flags, byte temporal, ReadOnlySpan<byte> data)
    {
        var h = LiveHandle();
        if (h <= 0) return LibNeo.EClosed;
        if ((uint)layer >= LibNeo.CameraMaxLayers) return LibNeo.EInval;
        fixed (byte* d = data)
        {
            return LibNeo.neo_camera_submit(h, token, (byte)layer, flags, temporal, d, (nuint)data.Length);
        }
    }

    public void CameraWatch(CameraWatchSet set)
    {
        ArgumentNullException.ThrowIfNull(set);
        var pb = set.ToByteArray();
        var h = Handle();
        fixed (byte* p = pb)
        {
            LibNeoException.Check(LibNeo.neo_camera_watch(h, p, (nuint)pb.Length));
        }
    }

    public int CameraDecoderReset(uint session)
    {
        var h = LiveHandle();
        return h <= 0 ? LibNeo.EClosed : LibNeo.neo_camera_decoder_reset(h, session);
    }

    public void SetCameraReceiver(ICoreCameraReceiver? receiver)
    {
        lock (_lock)
        {
            if (_handle > 0)
            {
                _box.Camera = receiver;
            }
        }
    }

    /// <summary>The handle, or 0 once freed (for the calls that never throw).</summary>
    private long LiveHandle()
    {
        lock (_lock)
        {
            return _handle;
        }
    }

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvCdecl)])]
    private static void OnCameraFrame(nint ctx, NeoVideoFrame* f)
    {
        try
        {
            if (f == null || Box(ctx)?.Camera is not { } receiver)
            {
                return;
            }
            var data = f->Data == null ? ReadOnlySpan<byte>.Empty : new ReadOnlySpan<byte>(f->Data, checked((int)f->Len));
            receiver.CoreCameraFrame(new CoreVideoFrame(f->Sender, f->ShareId, f->Layer, f->Keyframe != 0, f->Temporal,
                f->Reset != 0, f->Width, f->Height, f->TimestampUs, f->PresentMonoNs, data));
        }
        catch
        {
            // Never into native code; the frame is lost.
        }
    }
}
