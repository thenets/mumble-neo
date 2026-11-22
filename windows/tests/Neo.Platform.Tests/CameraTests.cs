// The Windows cameras (Neo.Platform/Camera): CameraLogic's pure parts on any
// host, and on Windows the device list and Open against whatever cameras
// the machine has (the VM has none: the list is empty and Open says so in a
// sentence). A real capture runs only with a camera (CameraFact).

using Neo.Core;
using Neo.Platform.Camera;
using Neo.Video;

namespace Neo.Platform.Tests;

public class CameraLogicTests
{
    private static CameraFormat F(string subtype, int w, int h, double fps) => new(subtype, w, h, fps);

    [Fact]
    public void PicksThePresetsSizeAtItsRateOverACheaperSlowerOne()
    {
        // A typical USB camera: 720p30 only as MJPEG, YUY2 at 720p reaches 10 fps.
        var formats = new[] { F("YUY2", 1280, 720, 10), F("MJPG", 1280, 720, 30), F("YUY2", 640, 360, 30), F("MJPG", 1920, 1080, 30) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void AtTheSameSizeAndRateTheCheaperSubtypeWins()
    {
        var formats = new[] { F("MJPG", 1280, 720, 30), F("NV12", 1280, 720, 30), F("YUY2", 1280, 720, 30) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void WithoutThePresetsSizeTakesTheBiggestThatFitsAndKeepsTheRate()
    {
        var formats = new[] { F("NV12", 640, 480, 30), F("NV12", 960, 540, 15), F("NV12", 848, 480, 30), F("NV12", 1920, 1080, 30) };
        Assert.Equal(2, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void ThePresetsSizeAtALowerRateBeatsASmallerSize()
    {
        var formats = new[] { F("NV12", 640, 360, 30), F("YUY2", 1280, 720, 10) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void OnlyBiggerFormatsTakesTheSmallestOfThem()
    {
        var formats = new[] { F("MJPG", 3840, 2160, 30), F("MJPG", 1920, 1080, 30), F("MJPG", 2560, 1440, 30) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void SkipsCompressedVideoDepthAndEmptyFormats()
    {
        var formats = new[] { F("H264", 1280, 720, 30), F("D16", 1280, 720, 30), F("NV12", 0, 0, 30), F("NV12", 640, 360, 30) };
        Assert.Equal(3, CameraLogic.PickFormat(formats, 1280, 720, 30));
        Assert.Equal(-1, CameraLogic.PickFormat([F("H264", 1280, 720, 30)], 1280, 720, 30));
        Assert.Equal(-1, CameraLogic.PickFormat([], 1280, 720, 30));
    }

    [Fact]
    public void AFrameRateJustUnderTheOneAskedCounts()
    {
        // 29.97 fps (30000/1001) reaches 30.
        var formats = new[] { F("NV12", 1280, 720, 15), F("MJPG", 1280, 720, CameraLogic.Fps(30000, 1001, 0)) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 1280, 720, 30));
    }

    [Fact]
    public void VeryLowsCaptureTakesThe360pFormatAt15OrMore()
    {
        var formats = new[] { F("NV12", 1280, 720, 30), F("NV12", 640, 360, 30), F("NV12", 320, 180, 15) };
        Assert.Equal(1, CameraLogic.PickFormat(formats, 640, 360, 15));
    }

    [Theory]
    [InlineData(30u, 1u, 30.0)]
    [InlineData(0u, 1u, 7.0)]
    [InlineData(30u, 0u, 7.0)]
    public void FrameRateFractions(uint num, uint den, double want) => Assert.Equal(want, CameraLogic.Fps(num, den, 7), 3);

    [Theory]
    [InlineData(unchecked((int)0x80070005), CameraLogic.DeniedMessage)]
    [InlineData(unchecked((int)0xC00D3704), CameraLogic.InUseMessage)]
    [InlineData(unchecked((int)0x80070020), CameraLogic.InUseMessage)]
    [InlineData(unchecked((int)0xC00D3EA3), CameraLogic.InUseMessage)]
    [InlineData(unchecked((int)0x8007048F), CameraLogic.NotConnectedMessage)]
    [InlineData(unchecked((int)0xC00D3EA2), CameraLogic.NotConnectedMessage)]
    [InlineData(unchecked((int)0xC00D36B4), CameraLogic.NoFormatMessage)]
    public void KnownHresultsBecomeSentences(int hr, string want) => Assert.Equal(want, CameraLogic.UserMessage(hr, "whatever"));

    [Fact]
    public void UnknownHresultsAreReadFromTheMessageElseNamed()
    {
        Assert.Equal(CameraLogic.DeniedMessage, CameraLogic.UserMessage(unchecked((int)0x80004005), "Access is denied."));
        Assert.Equal(CameraLogic.InUseMessage, CameraLogic.UserMessage(unchecked((int)0x80004005), "The device is being used by another app"));
        Assert.Equal(CameraLogic.NotConnectedMessage, CameraLogic.UserMessage(unchecked((int)0x80004005), "Element not found."));
        Assert.Equal("The camera could not be started (Catastrophic failure, 0x8000FFFF).", CameraLogic.UserMessage(unchecked((int)0x8000FFFF), "Catastrophic failure."));
        Assert.Equal("The camera could not be started (0x80004005).", CameraLogic.UserMessage(unchecked((int)0x80004005), null));
    }

    [Theory]
    [InlineData("Success", null)]
    [InlineData("ExclusiveControlNotAvailable", CameraLogic.InUseMessage)]
    [InlineData("DeviceNotAvailable", CameraLogic.NotConnectedMessage)]
    [InlineData("OutputFormatNotSupported", CameraLogic.NoFormatMessage)]
    [InlineData("UnknownFailure", "The camera could not be started (UnknownFailure).")]
    public void StartStatuses(string status, string? want) => Assert.Equal(want, CameraLogic.StartStatusMessage(status));

    [Fact]
    public void CaptureTimesConvertFrom100NsQpcAndOnlyWhenPlausible()
    {
        const ulong now = 5_000_000_000_000UL; // 5000 s of uptime
        Assert.Equal(now - 20_000_000UL, CameraLogic.CaptureNs((long)((now - 20_000_000UL) / 100), now)); // 20 ms ago
        Assert.Equal(0UL, CameraLogic.CaptureNs(null, now));
        Assert.Equal(0UL, CameraLogic.CaptureNs(0, now));
        Assert.Equal(0UL, CameraLogic.CaptureNs((long)((now - 3_000_000_000UL) / 100), now)); // 3 s off: another clock
        Assert.Equal(0UL, CameraLogic.CaptureNs(long.MaxValue, now));
    }

    [Fact]
    public void PlaneLengthsStayInsideTheBuffer()
    {
        // NV12 720p with a 1280 stride: Y at 0, UV at 1280*720.
        const uint cap = 1280 * 720 * 3 / 2;
        Assert.Equal(1280 * 720, CameraLogic.PlaneLength(0, 1280, 720, cap));
        Assert.Equal(1280 * 360, CameraLogic.PlaneLength(1280 * 720, 1280, 360, cap));
        // A padded stride whose last row stops at its width.
        Assert.Equal(100, CameraLogic.PlaneLength(0, 64, 2, 100));
        Assert.True(CameraLogic.PlaneHolds(100, 64, 2, 36));
        Assert.False(CameraLogic.PlaneHolds(100, 64, 2, 40));
        Assert.Equal(0, CameraLogic.PlaneLength(200, 64, 2, 100));
        Assert.Equal(0, CameraLogic.PlaneLength(0, 0, 2, 100));
        Assert.False(CameraLogic.PlaneHolds(0, 64, 0, 10));
    }

    [Fact]
    public void SameNamesAreNumberedAndBlankOnesNamed()
    {
        Assert.Equal(new List<string> { "Integrated Camera", "USB Camera", "USB Camera (2)", "Camera" },
            CameraLogic.UniqueNames(new[] { "Integrated Camera", "USB Camera", " USB Camera ", "" }));
    }

    [Fact]
    public void TheDefaultIsTheFrontCameraElseTheFirst()
    {
        Assert.Equal(1, CameraLogic.DefaultIndex([false, true, true]));
        Assert.Equal(0, CameraLogic.DefaultIndex([false, false]));
        Assert.Equal(-1, CameraLogic.DefaultIndex([]));
    }
}

public class WindowsCameraDevicesTests
{
    [WindowsFact]
    public void ListsWithoutThrowingAndNamesAreUnique()
    {
        var cams = new WindowsCameraDevices();
        var list = cams.List();
        Assert.Equal(list.Count, list.Select(d => d.Name).Distinct().Count());
        Assert.All(list, d => Assert.False(string.IsNullOrEmpty(d.Id)));
    }

    [WindowsFact]
    public void AnUnknownCameraIsASentence()
    {
        var cams = new WindowsCameraDevices();
        var e = Assert.Throws<CameraException>(() => cams.Open(@"\\?\no-such-camera", 1280, 720, 30));
        Assert.Contains(e.Message, new[] { CameraLogic.NoCameraMessage, CameraLogic.NotConnectedMessage });
    }

    [CameraFact]
    public void TheDefaultCameraDeliversNv12Frames()
    {
        var cams = new WindowsCameraDevices();
        using var source = cams.Open("", 1280, 720, 30);
        Assert.True(source.Width > 0 && source.Height > 0 && source.Fps > 0);
        var handler = new Counter();
        source.Start(handler);
        Assert.True(handler.Got.Wait(TimeSpan.FromSeconds(10)), "no frame in 10 s");
        source.Stop();
        var after = handler.Frames;
        Thread.Sleep(300);
        Assert.Equal(after, handler.Frames);
        Assert.Equal(RawPixelFormat.Nv12, handler.Format);
        Assert.Equal(source.Width, handler.Width);
    }

    private sealed class Counter : ICameraFrameHandler
    {
        public readonly ManualResetEventSlim Got = new(false);
        public int Frames;
        public RawPixelFormat Format;
        public int Width;

        public void OnCameraFrame(in RawCameraFrame frame)
        {
            Format = frame.Format;
            Width = frame.Width;
            if (Interlocked.Increment(ref Frames) >= 3) Got.Set();
        }

        public void OnCameraLost(string message) { }
    }
}

/// <summary>A Windows machine with a camera, and NEO_CAMERA_TESTS=1 (it turns the camera on).</summary>
public sealed class CameraFactAttribute : FactAttribute
{
    public CameraFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "Windows only";
        else if (!Conditions.Env("NEO_CAMERA_TESTS")) Skip = "NEO_CAMERA_TESTS=1 (turns a real camera on)";
    }
}
