// Which camera backend this launch uses (PlatformServices.CameraDevices):
//
//   - in a Flatpak: the camera portal + PipeWire, through GStreamer
//     (GstCameraDevices with portal: true); the sandbox sees no /dev/video;
//   - on the host: GStreamer's devices (PipeWire nodes when PipeWire's
//     GStreamer plugin is there, else V4L2 devices through v4l2src);
//   - no GStreamer at all: V4L2 directly (V4l2CameraDevices: NV12, I420, YUYV).
//
// NEO_CAMERA_BACKEND=portal|gstreamer|v4l2 forces one (portal on the host
// tries the portal's flow outside a sandbox).

using System.Runtime.Versioning;
using Neo.Core;
using Neo.Shell;
using Neo.Video;

namespace Neo.Platform.Linux.Camera;

[SupportedOSPlatform("linux")]
public static class LinuxCameras
{
    /// <summary>The cameras for this launch; null (logged) when there is no way to reach one.</summary>
    public static ICameraDevices? Create()
    {
        var forced = Environment.GetEnvironmentVariable("NEO_CAMERA_BACKEND")?.Trim().ToLowerInvariant() ?? "";
        if (forced == "v4l2") return new V4l2CameraDevices();
        var portal = forced == "portal" || (forced != "gstreamer" && CameraLogic.Sandboxed);
        if (Gst.Ready(out var why))
        {
            var d = new GstCameraDevices(portal);
            Log.Info($"camera: {d.Describe()}");
            return d;
        }
        if (portal)
        {
            Log.Info($"camera: no GStreamer in the sandbox ({why}); cameras are receive-only");
            return null;
        }
        Log.Info($"camera: {why}; using V4L2 directly");
        return new V4l2CameraDevices();
    }
}
