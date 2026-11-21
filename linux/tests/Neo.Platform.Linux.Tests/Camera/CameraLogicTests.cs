// The pure parts of the Linux cameras: device ids, pipelines, error
// sentences, V4L2 layouts and ioctl numbers, YUYV conversion. Any host.

using Neo.Platform.Linux.Camera;

namespace Neo.Platform.Linux.Tests.Camera;

public sealed class CameraLogicTests
{
    [Fact]
    public void PipeWireDevicesAreNamedByTheirSerial()
    {
        var t = CameraLogic.DeviceTarget("GstPipeWireDevice", new Dictionary<string, string>
        {
            ["object.serial"] = "57", ["node.name"] = "v4l2_input.platform-vivid.0", ["api.v4l2.path"] = "/dev/video0",
        });
        Assert.Equal(new CameraTarget(CameraRoute.PipeWire, "57"), t);
        Assert.Equal("pw:57", t!.Value.ToString());
        Assert.Equal("portal:57", CameraLogic.DeviceTarget("GstPipeWireDevice", new Dictionary<string, string> { ["object.serial"] = "57" }, portal: true)!.Value.ToString());
        Assert.Equal("pw:cam", CameraLogic.DeviceTarget("GstPipeWireDevice", new Dictionary<string, string> { ["node.name"] = "cam" })!.Value.ToString());
        Assert.Null(CameraLogic.DeviceTarget("GstPipeWireDevice", new Dictionary<string, string>()));
    }

    [Fact]
    public void V4l2DevicesAreNamedByTheirPath()
    {
        Assert.Equal("v4l2:/dev/video2", CameraLogic.DeviceTarget("GstV4l2Device", new Dictionary<string, string> { ["device.path"] = "/dev/video2" })!.Value.ToString());
        Assert.Equal("v4l2:/dev/video0", CameraLogic.DeviceTarget("GstV4l2Device", new Dictionary<string, string> { ["object.path"] = "v4l2:/dev/video0" })!.Value.ToString());
        Assert.Null(CameraLogic.DeviceTarget("GstV4l2Device", new Dictionary<string, string> { ["device.path"] = "nope" }));
        Assert.Null(CameraLogic.DeviceTarget("GstLibcameraDevice", new Dictionary<string, string> { ["device.path"] = "/dev/video0" }));
    }

    [Theory]
    [InlineData("pw:57", CameraRoute.PipeWire, "57")]
    [InlineData("v4l2:/dev/video0", CameraRoute.V4l2, "/dev/video0")]
    [InlineData("portal:", CameraRoute.Portal, "")]
    public void IdsRoundTrip(string id, CameraRoute route, string value)
    {
        var t = CameraTarget.Parse(id);
        Assert.Equal(new CameraTarget(route, value), t);
        Assert.Equal(id, t!.Value.ToString());
    }

    [Theory]
    [InlineData("")]
    [InlineData("synthetic")]
    [InlineData("\\\\?\\usb#vid_046d")]
    public void ForeignIdsAreTheDefault(string id) => Assert.Null(CameraTarget.Parse(id));

    [Fact]
    public void AV4l2DeviceThatPipeWireSharesIsListedOnce()
    {
        var pw = new CameraTarget(CameraRoute.PipeWire, "1127");
        var v0 = new CameraTarget(CameraRoute.V4l2, "/dev/video0");
        var v2 = new CameraTarget(CameraRoute.V4l2, "/dev/video2");
        Assert.Equal([(pw, "vivid (V4L2)"), (v2, "Other")],
            CameraLogic.Dedupe([(pw, "vivid (V4L2)", "/dev/video0"), (v0, "vivid", "/dev/video0"), (v2, "Other", "/dev/video2"), (v2, "Other", "/dev/video2")]));
        Assert.Equal("/dev/video0", CameraLogic.V4l2Path(new Dictionary<string, string> { ["object.path"] = "v4l2:/dev/video0" }));
        Assert.Null(CameraLogic.V4l2Path(new Dictionary<string, string> { ["node.name"] = "x" }));
    }

    [Fact]
    public void DuplicateNamesAreNumbered() =>
        Assert.Equal(["Integrated Camera", "USB Camera", "USB Camera (2)", "Camera"],
            CameraLogic.UniqueNames(["Integrated Camera", "USB Camera", "USB Camera", " "]));

    [Fact]
    public void SourceElements()
    {
        Assert.Equal("pipewiresrc", CameraLogic.SourceElement(null));
        Assert.Equal("pipewiresrc target-object=\"57\"", CameraLogic.SourceElement(new CameraTarget(CameraRoute.PipeWire, "57")));
        Assert.Equal("v4l2src device=\"/dev/video0\"", CameraLogic.SourceElement(new CameraTarget(CameraRoute.V4l2, "/dev/video0")));
        Assert.Equal("pipewiresrc fd=12", CameraLogic.SourceElement(null, 12));
        Assert.Equal("pipewiresrc fd=12 target-object=\"57\"", CameraLogic.SourceElement(new CameraTarget(CameraRoute.Portal, "57"), 12));
        Assert.Equal("\"a \\\"b\\\" \\\\c\"", CameraLogic.Quote("a \"b\" \\c"));
    }

    [Fact]
    public void ThePipelinePrefersThePresetThenMjpegThenAnything()
    {
        var caps = CameraLogic.PreferredCaps(1280, 720, 30);
        var parts = caps.Split(';');
        Assert.Equal("video/x-raw,width=1280,height=720,framerate=30/1", parts[0]);
        Assert.Equal("image/jpeg,width=1280,height=720,framerate=30/1", parts[1]);
        Assert.Equal("image/jpeg", parts[^1]);
        var p = CameraLogic.Pipeline("v4l2src device=\"/dev/video0\"", 1280, 720, 30);
        Assert.StartsWith("v4l2src device=\"/dev/video0\" ! capsfilter caps=\"video/x-raw,width=1280", p);
        Assert.Contains("! decodebin ! videoconvert ! video/x-raw,format=I420 ! appsink name=neosink", p);
    }

    [Theory]
    [InlineData("Device '/dev/video0' is busy", "The camera is in use by another app.")]
    [InlineData("Could not open device: Permission denied", "Camera access was denied. Allow it in your system's privacy settings.")]
    [InlineData("no element \"pipewiresrc\"", "Camera support is incomplete on this system (a GStreamer plugin is missing: pipewire, v4l2 or jpeg).")]
    [InlineData("Internal data stream error. streaming stopped, reason not-negotiated (-4)", "The camera offers no picture format this app can use.")]
    [InlineData("Cannot identify device '/dev/video9'.", "The camera is not connected.")]
    [InlineData("target not found", "The camera is not connected.")]
    public void ErrorsBecomeSentences(string detail, string sentence) => Assert.Equal(sentence, CameraLogic.UserMessage(detail));

    [Fact]
    public void OtherErrorsKeepTheirDetail() => Assert.Equal("The camera could not be started (odd thing).", CameraLogic.UserMessage(" odd thing "));

    [Fact]
    public void GstreamerDefaultI420Layout()
    {
        Assert.Equal((1280, 640, 921600, 1152000, 1382400), CameraLogic.GstI420Layout(1280, 720));
        // 321x241: Y rows of 324, chroma rows of 164 (161 rounded up), planes after 242 rows.
        Assert.Equal((324, 164, 324 * 242, 324 * 242 + 164 * 121, 324 * 242 + 2 * 164 * 121), CameraLogic.GstI420Layout(321, 241));
    }

    [Fact]
    public void FrameRates()
    {
        Assert.Equal(30, CameraLogic.Fps(30, 1, 15));
        Assert.Equal(30, CameraLogic.Fps(30000, 1001, 15));
        Assert.Equal(15, CameraLogic.Fps(0, 1, 15));
    }

    [Fact]
    public void V4l2FormatChoice()
    {
        Assert.Equal(CameraLogic.Nv12, CameraLogic.PickV4l2Format([CameraLogic.Yuyv, CameraLogic.Nv12]));
        Assert.Equal(CameraLogic.Yu12, CameraLogic.PickV4l2Format([CameraLogic.Yuyv, CameraLogic.Yu12]));
        Assert.Equal(CameraLogic.Yuyv, CameraLogic.PickV4l2Format([CameraLogic.FourCc("MJPG"), CameraLogic.Yuyv]));
        Assert.Null(CameraLogic.PickV4l2Format([CameraLogic.FourCc("MJPG")]));
        Assert.Equal("YUYV", CameraLogic.FourCc(CameraLogic.Yuyv));
        Assert.Equal(0x56595559u, CameraLogic.Yuyv);
    }

    [Fact]
    public void VideoNodesSortNumerically() =>
        Assert.Equal(["/dev/video2", "/dev/video10"], CameraLogic.SortVideoNodes(["/dev/video10", "/dev/videox", "/dev/video2", "/dev/vbi0"]));

    [Fact]
    public void V4l2IoctlNumbers()
    {
        Assert.Equal(0x80685600u, V4l2.QueryCap);
        Assert.Equal(0xC0405602u, V4l2.EnumFmt);
        Assert.Equal(0xC0D05605u, V4l2.SFmt);
        Assert.Equal(0xC0145608u, V4l2.ReqBufs);
        Assert.Equal(0xC0585609u, V4l2.QueryBuf);
        Assert.Equal(0xC058560Fu, V4l2.QBuf);
        Assert.Equal(0xC0585611u, V4l2.DqBuf);
        Assert.Equal(0x40045612u, V4l2.StreamOn);
        Assert.Equal(0x40045613u, V4l2.StreamOff);
        Assert.Equal(0xC0CC5616u, V4l2.SParm);
    }

    [Fact]
    public void V4l2Structs()
    {
        var cap = new byte[V4l2.CapabilitySize];
        "vivid"u8.CopyTo(cap);
        "vivid Webcam"u8.CopyTo(cap.AsSpan(16));
        BitConverter.TryWriteBytes(cap.AsSpan(84), V4l2.CapDeviceCaps | V4l2.CapVideoCapture);
        BitConverter.TryWriteBytes(cap.AsSpan(88), V4l2.CapVideoCapture | V4l2.CapStreaming);
        Assert.Equal(("vivid Webcam", true), V4l2.ParseCapability(cap));
        BitConverter.TryWriteBytes(cap.AsSpan(88), V4l2.CapVideoCapture);
        Assert.False(V4l2.ParseCapability(cap).Capture);

        var fmt = new byte[V4l2.FormatSize];
        V4l2.WritePixFormat(fmt, 1280, 720, CameraLogic.Yuyv);
        BitConverter.TryWriteBytes(fmt.AsSpan(24), 2560);
        Assert.Equal((1280, 720, CameraLogic.Yuyv, 2560, 0), V4l2.ParsePixFormat(fmt));
        Assert.Equal(1u, BitConverter.ToUInt32(fmt, 0));

        var buf = new byte[V4l2.BufferSize];
        V4l2.WriteBuffer(buf, 3);
        Assert.Equal(1u, BitConverter.ToUInt32(buf, 60));
        BitConverter.TryWriteBytes(buf.AsSpan(8), 1843200);
        BitConverter.TryWriteBytes(buf.AsSpan(12), V4l2.BufFlagTimestampMonotonic);
        BitConverter.TryWriteBytes(buf.AsSpan(24), 12L);
        BitConverter.TryWriteBytes(buf.AsSpan(32), 500L);
        Assert.Equal((3, 1843200, 12_000_500_000UL), V4l2.ParseBuffer(buf));
        BitConverter.TryWriteBytes(buf.AsSpan(12), 0u);
        Assert.Equal(0UL, V4l2.ParseBuffer(buf).MonoNs);
    }

    [Fact]
    public void YuyvBecomesI420()
    {
        // 4x2: row 0 Y 10 20 30 40, U 100 120, V 200 220; row 1 Y 50.. U 110 130, V 210 230.
        byte[] src =
        [
            10, 100, 20, 200, 30, 120, 40, 220, 0, 0,
            50, 110, 60, 210, 70, 130, 80, 230, 0, 0,
        ];
        var y = new byte[8];
        var u = new byte[2];
        var v = new byte[2];
        CameraLogic.YuyvToI420(src, 10, 4, 2, y, 4, u, v, 2);
        Assert.Equal([10, 20, 30, 40, 50, 60, 70, 80], y);
        Assert.Equal([105, 125], u);
        Assert.Equal([205, 225], v);
    }
}
