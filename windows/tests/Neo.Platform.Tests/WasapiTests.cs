// The WASAPI backend against the machine's real endpoints (the VM's Intel
// HDA "Speakers" and "Line In"). WasapiDeviceTests open streams and count
// callbacks (silence out); EngineDeviceTests are the port of the Mac's
// "Audio engine (devices)" suite (macos/Tests/NeoAudioTests/EngineTests.swift):
// a 440 Hz tone through TX, local loopback and the real device engine,
// recorded from the mixer and checked with Goertzel. They are audible:
// NEO_DEVICE_TESTS=1.

using System.Diagnostics;
using Neo.Audio;
using Neo.Platform.Audio;
using Xunit.Abstractions;

namespace Neo.Platform.Tests;

public class WasapiEnumerationTests(ITestOutputHelper output)
{
    [WindowsFact]
    public void ListsDevicesWithoutOpeningThem()
    {
        var backend = new WasapiBackend();
        var all = backend.Devices();
        foreach (var d in all)
        {
            output.WriteLine($"{(d.HasInput ? "in " : "out")} {d.Name} ch={Math.Max(d.InputChannels, d.OutputChannels)} @{d.SampleRate} bt={d.IsBluetooth} id={d.Id}");
            Assert.False(string.IsNullOrEmpty(d.Id));
            Assert.True(d.HasInput ^ d.HasOutput, "an endpoint is one direction");
            Assert.True(d.SampleRate >= 8000);
        }
        Assert.Equal(all.Count, all.Select(d => d.Id).Distinct().Count());
        if (backend.DefaultDeviceId(input: false) is { } outId) Assert.Contains(all, d => d.Id == outId && d.HasOutput);
        if (backend.DefaultDeviceId(input: true) is { } inId) Assert.Contains(all, d => d.Id == inId && d.HasInput);
    }

    [WindowsFact]
    public void ObservesAndStopsObserving()
    {
        var backend = new WasapiBackend();
        using var o = backend.Observe(() => { });
        // Registration worked (it throws otherwise); nothing changes devices here.
    }

    [Fact]
    public void ProcessingPathFromTheEnvironment()
    {
        Assert.Equal(VoiceProcessingPath.VoiceCaptureDsp, WasapiOptions.FromEnvironment(new Dictionary<string, string> { ["NEO_AUDIO_PROCESSING"] = "dsp" }).Path);
        Assert.Equal(VoiceProcessingPath.SystemApo, WasapiOptions.FromEnvironment(new Dictionary<string, string> { ["NEO_AUDIO_PROCESSING"] = "APO" }).Path);
        Assert.Equal(VoiceProcessingPath.Auto, WasapiOptions.FromEnvironment(new Dictionary<string, string>()).Path);
    }
}

/// <summary>
/// Counts callbacks and checks their shape; renders silence. It also reads
/// each audio thread's allocation counter at every callback: what the thread
/// allocated between its first and last callback is what the device loop
/// (and this class, which allocates nothing) allocated while running.
/// </summary>
internal sealed class CountingCallbacks : IAudioCallbacks
{
    public long CaptureCalls, CaptureFrames, RenderCalls, RenderFrames;
    public int MaxCapture, MaxRender, BadShape;
    public double CapturePeak;
    public int ExpectedInChannels, ExpectedOutChannels;
    private long _capFirst = -1, _capLast, _renFirst = -1, _renLast;

    public long CaptureThreadAllocated => _capFirst < 0 ? 0 : _capLast - _capFirst;
    public long RenderThreadAllocated => _renFirst < 0 ? 0 : _renLast - _renFirst;

    public void Capture(ReadOnlySpan<float> interleaved, int frames, int channels)
    {
        var now = GC.GetAllocatedBytesForCurrentThread();
        if (_capFirst < 0) _capFirst = now;
        if (interleaved.Length != frames * channels || channels != ExpectedInChannels) BadShape++;
        CaptureCalls++;
        CaptureFrames += frames;
        MaxCapture = Math.Max(MaxCapture, frames);
        foreach (var s in interleaved) CapturePeak = Math.Max(CapturePeak, Math.Abs(s));
        _capLast = GC.GetAllocatedBytesForCurrentThread();
    }

    public void Render(Span<float> interleaved, int frames, int channels)
    {
        var now = GC.GetAllocatedBytesForCurrentThread();
        if (_renFirst < 0) _renFirst = now;
        if (interleaved.Length != frames * channels || channels != ExpectedOutChannels) BadShape++;
        RenderCalls++;
        RenderFrames += frames;
        MaxRender = Math.Max(MaxRender, frames);
        interleaved.Clear();
        _renLast = GC.GetAllocatedBytesForCurrentThread();
    }
}

public class WasapiDeviceTests(ITestOutputHelper output)
{
    private CountingCallbacks Run(AudioEngineConfig config, WasapiOptions? options = null, double seconds = 2)
    {
        using var dev = new WasapiBackend(options ?? new WasapiOptions()).Open(config);
        var r = dev.Report;
        output.WriteLine($"report: {r}");
        output.WriteLine($"max frames per callback: {dev.MaxFramesPerCallback}");
        var cb = new CountingCallbacks { ExpectedInChannels = r.InputChannels, ExpectedOutChannels = r.OutputChannels };
        var allocBefore = GC.GetTotalAllocatedBytes(precise: true);
        dev.Start(cb);
        Thread.Sleep(TimeSpan.FromSeconds(seconds));
        dev.Stop();
        var stopped = (cb.CaptureCalls, cb.RenderCalls);
        Thread.Sleep(100);
        Assert.Equal(stopped, (cb.CaptureCalls, cb.RenderCalls)); // nothing runs after Stop
        output.WriteLine($"capture {cb.CaptureCalls} calls {cb.CaptureFrames} frames (max {cb.MaxCapture}, peak {cb.CapturePeak:F4}); " +
                         $"render {cb.RenderCalls} calls {cb.RenderFrames} frames (max {cb.MaxRender}); bad shape {cb.BadShape}; " +
                         $"allocated on the capture thread {cb.CaptureThreadAllocated} B, render thread {cb.RenderThreadAllocated} B; " +
                         $"process allocated {GC.GetTotalAllocatedBytes(true) - allocBefore} bytes meanwhile");

        Assert.Equal(0, cb.BadShape);
        Assert.True(cb.MaxRender <= dev.MaxFramesPerCallback);
        // About the real-time rate on the render side (a VM's clock is loose: within 40 %).
        var expectedOut = r.OutputRate * seconds;
        Assert.InRange(cb.RenderFrames, expectedOut * 0.6, expectedOut * 1.4 + r.OutputRate * 0.1);
        if (config.CaptureEnabled)
        {
            Assert.True(cb.MaxCapture <= dev.MaxFramesPerCallback);
            var expectedIn = r.InputRate * seconds;
            Assert.InRange(cb.CaptureFrames, expectedIn * 0.6, expectedIn * 1.4 + r.InputRate * 0.1);
        }
        else
        {
            Assert.Equal(0, cb.CaptureCalls);
            Assert.Null(r.InputDeviceId);
        }
        return cb;
    }

    [AudioFact]
    public void OpensRenderOnlyAndGetsCallbacks()
    {
        Run(new AudioEngineConfig { CaptureEnabled = false });
    }

    [AudioFact]
    public void OpensCaptureWithoutProcessingInRawOrDefaultMode()
    {
        var cb = Run(new AudioEngineConfig { EchoCancellation = false, NoiseSuppression = false });
        Assert.True(cb.CaptureCalls > 0);
    }

    [AudioFact]
    public void OpensCommunicationsCaptureAndReportsThePath()
    {
        using var dev = new WasapiBackend().Open(new AudioEngineConfig());
        var r = dev.Report;
        output.WriteLine($"report: {r}");
        Assert.NotNull(r.Processing);
        Assert.Matches("^(apo|dsp|communications)", r.Processing);
        if (r.Processing!.StartsWith("apo") || r.Processing.StartsWith("dsp")) Assert.True(r.VoiceProcessing);
        Assert.Equal(new WasapiBackend().DefaultDeviceId(false), r.OutputDeviceId);
    }

    [AudioFact]
    public void TheVoiceCaptureDspPathCaptures()
    {
        var cb = Run(new AudioEngineConfig(), new WasapiOptions { Path = VoiceProcessingPath.VoiceCaptureDsp }, seconds: 3);
        Assert.True(cb.CaptureCalls > 0);
    }

    [AudioFact]
    public void TheApoPathCaptures()
    {
        var cb = Run(new AudioEngineConfig(), new WasapiOptions { Path = VoiceProcessingPath.SystemApo });
        Assert.True(cb.CaptureCalls > 0);
    }

    [AudioFact]
    public void TheAudioThreadsAllocateNothingWhileRunning()
    {
        var raw = Run(new AudioEngineConfig { EchoCancellation = false, NoiseSuppression = false });
        Assert.Equal(0, raw.CaptureThreadAllocated);
        Assert.Equal(0, raw.RenderThreadAllocated);
        var dsp = Run(new AudioEngineConfig(), new WasapiOptions { Path = VoiceProcessingPath.VoiceCaptureDsp });
        Assert.Equal(0, dsp.CaptureThreadAllocated);
        Assert.Equal(0, dsp.RenderThreadAllocated);
    }

    [AudioFact]
    public void AnUnavailableChosenDeviceFallsBackToTheDefaultWithANote()
    {
        using var dev = new WasapiBackend().Open(new AudioEngineConfig { OutputId = "{0.0.0.00000000}.{no-such-endpoint}", CaptureEnabled = false });
        output.WriteLine($"report: {dev.Report}");
        Assert.Equal(new WasapiBackend().DefaultDeviceId(false), dev.Report.OutputDeviceId);
        Assert.Contains(dev.Report.Notes, n => n.Contains("not available"));
    }
}

[Collection("devices")]
public class EngineDeviceTests(ITestOutputHelper output)
{
    /// <summary>The tone through TX, local loopback and the real engine, recorded from the mixer.</summary>
    private (AudioEngineReport? Report, double Purity, double Rms) LoopTone(bool echoCancellation, string? outputId = null, double seconds = 3,
        WasapiOptions? options = null)
    {
        var path = Path.Combine(Path.GetTempPath(), $"neo-device-{Guid.NewGuid():N}.wav");
        try
        {
            var o = new AudioController.Options { TestToneHz = 440, RecordPath = path };
            using var c = new AudioController(new LoopbackVoicePort(), new WasapiBackend(options ?? new WasapiOptions()), o);
            c.SetAutoAudio(false);
            c.SetMode(GateMode.Ptt);
            c.PttDown();
            c.SetLocalLoopback(true);
            c.SetEchoCancellation(echoCancellation);
            c.SetNoiseSuppression(echoCancellation);
            c.SetOutputDevice(outputId);
            c.Start();
            var sw = Stopwatch.StartNew();
            while (sw.Elapsed.TotalSeconds < seconds)
            {
                Thread.Sleep(50);
                c.Sample();
            }
            var report = c.EngineReport;
            var stats = c.GetStats();
            Assert.Null(c.LastError);
            c.Stop();
            var (rate, samples) = WavWriter.Read(path);
            var tail = samples.AsSpan(Math.Max(0, samples.Length - rate));
            var purity = Goertzel.WindowedPurity(tail, 440, rate);
            var rms = Rms(tail);
            output.WriteLine($"SPIKE ec={echoCancellation} out={outputId ?? "default"} report: {report} recorded {samples.Length} @{rate} " +
                             $"purity {purity:F3} rms {rms:F3} sent {stats.FramesSent} overruns {stats.CaptureOverruns}");
            return (report, purity, rms);
        }
        finally
        {
            File.Delete(path);
        }
    }

    private static double Rms(ReadOnlySpan<float> x)
    {
        double s = 0;
        foreach (var v in x) s += v * v;
        return x.Length == 0 ? 0 : Math.Sqrt(s / x.Length);
    }

    [DeviceFact]
    public void VoiceProcessingEngineRunsAndLoopsATone()
    {
        var r = LoopTone(echoCancellation: true);
        Assert.True(r.Report?.VoiceProcessing, $"{r.Report}");
        Assert.True(r.Purity > 0.8, $"purity {r.Purity}");
        Assert.True(r.Rms > 0.1, $"rms {r.Rms}");
    }

    [DeviceFact]
    public void PlainEngineLoopsATone()
    {
        var r = LoopTone(echoCancellation: false);
        Assert.False(r.Report?.VoiceProcessing);
        Assert.Matches("^(raw|default)$", r.Report?.Processing ?? "");
        Assert.True(r.Purity > 0.8, $"purity {r.Purity}");
    }

    /// <summary>Choosing the output device by endpoint ID with voice processing on: AEC's reference follows it.</summary>
    [DeviceFact]
    public void VoiceProcessingWithAChosenOutputDevice()
    {
        var def = new WasapiBackend().DefaultDeviceId(input: false)!;
        var r = LoopTone(echoCancellation: true, outputId: def);
        Assert.Equal(def, r.Report?.OutputDeviceId);
        Assert.True(r.Report?.Notes.Count == 0, string.Join("; ", r.Report?.Notes ?? []));
        Assert.True(r.Purity > 0.8, $"purity {r.Purity}");
    }

    /// <summary>
    /// The Mac's aggregate-device case (VPIO refuses an aggregate output and
    /// runs on the default, with a note) has no Windows counterpart; the
    /// equivalent fallback here is a chosen output that is not available:
    /// the engine notes it and runs on the default, with either processing.
    /// </summary>
    [DeviceFact]
    public void AnUnavailableOutputFallsBackToTheDefaultWithEitherProcessing()
    {
        var def = new WasapiBackend().DefaultDeviceId(input: false)!;
        const string gone = "{0.0.0.00000000}.{00000000-0000-0000-0000-000000000000}";
        var vp = LoopTone(echoCancellation: true, outputId: gone);
        Assert.True(vp.Report?.VoiceProcessing);
        Assert.Equal(def, vp.Report?.OutputDeviceId);
        Assert.NotEmpty(vp.Report!.Notes);
        Assert.True(vp.Purity > 0.8, $"purity {vp.Purity}");
        var plain = LoopTone(echoCancellation: false, outputId: gone);
        Assert.Equal(def, plain.Report?.OutputDeviceId);
        Assert.True(plain.Purity > 0.8, $"purity {plain.Purity}");
    }

    /// <summary>The DSP fallback forced, end to end (the VM's HDA driver may or may not have an AEC APO).</summary>
    [DeviceFact]
    public void TheVoiceCaptureDspLoopsATone()
    {
        var r = LoopTone(echoCancellation: true, options: new WasapiOptions { Path = VoiceProcessingPath.VoiceCaptureDsp });
        Assert.StartsWith("dsp", r.Report?.Processing);
        Assert.Equal(16_000, r.Report?.InputRate);
        Assert.True(r.Purity > 0.8, $"purity {r.Purity}");
    }
}
