// The Linux cameras against a real device: in the VM, the vivid test driver
// (sudo modprobe vivid n_devs=1 node_types=0x1, from kernel-modules-extra)
// gives /dev/video0 with a moving test pattern; PipeWire (WirePlumber) sees
// it as a camera node too. Skipped where there is no /dev/video*.

using Neo.Core;
using Neo.Platform.Linux.Camera;
using Neo.Video;

namespace Neo.Platform.Linux.Tests.Camera;

/// <summary>Linux with a V4L2 capture device.</summary>
public sealed class VideoDeviceFactAttribute : FactAttribute
{
    public VideoDeviceFactAttribute()
    {
        if (!OperatingSystem.IsLinux()) Skip = "Linux only";
        else if (!Directory.Exists("/dev") || Directory.GetFiles("/dev", "video*").Length == 0) Skip = "no /dev/video* (in the VM: sudo modprobe vivid)";
    }
}

public sealed class CameraVmTests
{
    private sealed class Counter : ICameraFrameHandler
    {
        public int Frames;
        public int Width;
        public int Height;
        public int LumaSpread;
        public string? Lost;

        public void OnCameraFrame(in RawCameraFrame f)
        {
            Width = f.Width;
            Height = f.Height;
            int lo = 255, hi = 0;
            for (var i = 0; i < f.Y.Length; i += 97)
            {
                lo = Math.Min(lo, f.Y[i]);
                hi = Math.Max(hi, f.Y[i]);
            }
            LumaSpread = Math.Max(LumaSpread, hi - lo);
            Interlocked.Increment(ref Frames);
        }

        public void OnCameraLost(string message) => Lost = message;
    }

    private static Counter Capture(ICameraSource source, int frames = 10)
    {
        var c = new Counter();
        source.Start(c);
        var end = DateTime.UtcNow.AddSeconds(10);
        while (c.Frames < frames && DateTime.UtcNow < end) Thread.Sleep(50);
        source.Stop();
        var after = c.Frames;
        Thread.Sleep(300);
        Assert.Equal(after, c.Frames);
        return c;
    }

    [VideoDeviceFact]
    public void V4l2DirectListsAndCaptures()
    {
        var devices = new V4l2CameraDevices();
        var list = devices.List();
        Assert.NotEmpty(list);
        Assert.StartsWith("v4l2:/dev/video", list[0].Id);
        using var source = devices.Open("", 640, 360, 30);
        Assert.True(source.Width > 0 && source.Height > 0, $"{source.Width}x{source.Height}");
        var c = Capture(source);
        Assert.True(c.Frames >= 10, $"{c.Frames} frames");
        Assert.Equal((source.Width, source.Height), (c.Width, c.Height));
        Assert.True(c.LumaSpread > 30, $"a flat picture (luma spread {c.LumaSpread})");
        Assert.Null(c.Lost);
    }

    [VideoDeviceFact]
    public void GstreamerListsAndCaptures()
    {
        var devices = new GstCameraDevices(portal: false);
        var list = devices.List();
        Assert.NotEmpty(list);
        Assert.All(list, d => Assert.NotNull(CameraTarget.Parse(d.Id)));
        foreach (var d in list) Console.WriteLine($"camera: {d.Id} {d.Name}");
        using var source = devices.Open(list[0].Id, 1280, 720, 30);
        Assert.True(source.Width > 0 && source.Height > 0, $"{source.Width}x{source.Height}");
        var c = Capture(source);
        Assert.True(c.Frames >= 10, $"{c.Frames} frames");
        Assert.True(c.LumaSpread > 30, $"a flat picture (luma spread {c.LumaSpread})");
        Assert.Null(c.Lost);
    }

    [VideoDeviceFact]
    public void GstreamerV4l2srcCaptures()
    {
        var devices = new GstCameraDevices(portal: false);
        using var source = devices.Open("v4l2:/dev/video0", 640, 480, 30);
        var c = Capture(source);
        Assert.True(c.Frames >= 10, $"{c.Frames} frames");
    }

    /// <summary>The Flatpak's way, outside the sandbox: AccessCamera, OpenPipeWireRemote, pipewiresrc fd=, the provider's list on that fd.</summary>
    [VideoDeviceFact]
    public void ThePortalsPipeWireRemoteCaptures()
    {
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WAYLAND_DISPLAY"))) return; // in the session only (run-session.sh)
        Allow(true);
        var devices = new GstCameraDevices(portal: true) { PermissionTimeout = TimeSpan.FromSeconds(20) };
        using (var source = devices.Open("", 640, 360, 30))
        {
            var c = Capture(source);
            Assert.True(c.Frames >= 10, $"{c.Frames} frames");
        }
        var list = devices.List();
        foreach (var d in list) Console.WriteLine($"portal camera: {d.Id} {d.Name}");
        Assert.All(list, d => Assert.StartsWith("portal:", d.Id));
        if (list.Count > 0)
        {
            using var picked = devices.Open(list[0].Id, 640, 360, 30);
            Assert.True(Capture(picked).Frames >= 10);
        }
    }

    /// <summary>
    /// What "Allow" in the portal's dialog stores for a host app (app id ""), or
    /// forget it. Not a test of the unanswered dialog: GNOME's dialog is
    /// gnome-shell's and stays up after the request is closed, over every
    /// other lane's screenshots.
    /// </summary>
    private static void Allow(bool allow)
    {
        string[] args = allow
            ? ["SetPermission", "devices", "true", "camera", "", "['yes']"]
            : ["DeletePermission", "devices", "camera", ""];
        Gdbus(["call", "--session", "--dest", "org.freedesktop.impl.portal.PermissionStore", "--object-path",
            "/org/freedesktop/impl/portal/PermissionStore", "--method", "org.freedesktop.impl.portal.PermissionStore." + args[0], .. args[1..]]);
    }

    private static string Gdbus(string[] args)
    {
        var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("gdbus", args) { RedirectStandardOutput = true, RedirectStandardError = true })!;
        var output = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        return output;
    }

    [VideoDeviceFact]
    public void AMissingDeviceSaysSo()
    {
        var e = Assert.Throws<CameraException>(() => new V4l2CameraDevices().Open("v4l2:/dev/video99", 640, 360, 30));
        Assert.Equal("The camera is not connected.", e.Message);
        var g = Assert.Throws<CameraException>(() => new GstCameraDevices(portal: false).Open("v4l2:/dev/video99", 640, 360, 30));
        Assert.Contains("not connected", g.Message);
    }
}
