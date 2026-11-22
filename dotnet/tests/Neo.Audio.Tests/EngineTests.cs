// Port of macos/Tests/NeoAudioTests/EngineTests.swift, the no-device part:
// the controller over a VirtualAudioDevice on a manual clock (the Mac's
// offline manual rendering), the TX and decode steps pumped by the test.
// The Mac's "Audio engine (devices)" suite (VPIO, chosen and aggregate
// output devices, NEO_DEVICE_TESTS=1 in the Tart VM) needs real devices: its
// Windows counterpart belongs to Neo.Platform.Tests (WASAPI, in the VM).
namespace Neo.Audio.Tests;

public class EngineManualTests
{
    /// <summary>
    /// Tone in -> capture sink -> TX (gate, Opus) -> local loopback -> decode
    /// -> playout -> mixer -> virtual device render.
    /// </summary>
    [Fact]
    public void AssemblesAndPumpsALoopbackTone()
    {
        var o = new AudioController.Options { ManualRendering = true, Threads = false, TestToneHz = null };
        var port = new LoopbackVoicePort(5);
        using var c = new AudioController(port, null, o);
        c.SetAutoAudio(false);
        c.SetMode(GateMode.Ptt);
        c.PttDown();
        c.SetLocalLoopback(true);
        c.Start();
        // The capture side: feed the sink like the device would, at 48 kHz.
        var sine = new SineSource(660, 0.3f);
        var output = new List<float>();
        var now = 0.0;
        for (var i = 0; i < 150; i++)
        {
            // 10 ms: capture, pump, render.
            var cap = sine.Next(480);
            c.CaptureSinkForTests.WriteInterleaved(cap, 480, 1);
            c.Pump(now);
            output.AddRange(c.RenderManual(480));
            now += 10;
        }
        Assert.Equal(150 * 480, output.Count);
        var tail = output.Skip(50 * 480).ToArray();
        var purity = Goertzel.Purity(tail, 660, 48_000);
        Assert.True(purity > 0.85, $"purity {purity}");
        Assert.True(Signals.Rms(tail, 0, tail.Length) > 0.1);
        c.Sample();
        Assert.True(c.Level.Open);
        Assert.True(c.Level.Sending);
        Assert.Equal(48_000, c.EngineReport?.OutputRate);
        c.Stop();
    }

    /// <summary>The same loop with the virtual device's own capture source (a tone) instead of writing the sink.</summary>
    [Fact]
    public void TheVirtualDeviceCapturesItsSource()
    {
        var o = new AudioController.Options
        {
            ManualRendering = true,
            Threads = false,
            Virtual = new VirtualDeviceOptions { Capture = CaptureSource.Tone(660), InputChannels = 2, OutputChannels = 2 },
        };
        using var c = new AudioController(new LoopbackVoicePort(5), null, o);
        c.SetAutoAudio(false);
        c.SetMode(GateMode.Ptt);
        c.PttDown();
        c.SetLocalLoopback(true);
        c.Start();
        var output = new List<float>();
        var now = 0.0;
        for (var i = 0; i < 150; i++)
        {
            c.CaptureManual(480);
            c.Pump(now);
            output.AddRange(c.RenderManual(480));
            now += 10;
        }
        var tail = output.Skip(50 * 480).ToArray();
        Assert.True(Goertzel.Purity(tail, 660, 48_000) > 0.85);
        Assert.Equal(2, c.EngineReport?.InputChannels);
        c.Stop();
    }

    [Fact]
    public void RecordsTheMixToAWavFile()
    {
        var path = Path.Combine(Path.GetTempPath(), $"neo-record-{Guid.NewGuid()}.wav");
        try
        {
            var o = new AudioController.Options
            {
                ManualRendering = true,
                Threads = false,
                CaptureEnabled = false,
                RecordPath = path,
                TestToneHz = 440,
            };
            var c = new AudioController(new LoopbackVoicePort(), null, o);
            c.SetAutoAudio(false);
            c.SetMode(GateMode.Ptt);
            c.PttDown();
            c.SetLocalLoopback(true);
            c.Start();
            var now = 0.0;
            c.Pump(now); // starts the tone clock
            for (var i = 0; i < 100; i++)
            {
                now += 10;
                c.Pump(now);
                c.RenderManual(480);
            }
            c.Pump(now);
            c.Dispose();
            var (rate, samples) = WavWriter.Read(path);
            Assert.Equal(48_000, rate);
            Assert.Equal(100 * 480, samples.Length);
            var tail = samples[(40 * 480)..];
            Assert.True(Goertzel.Purity(tail, 440, 48_000) > 0.85);
        }
        finally
        {
            File.Delete(path);
        }
    }

    /// <summary>
    /// The real TX and decode threads against a virtual device pulled at
    /// about real-time pace (exercises the cross-thread paths).
    /// </summary>
    [Fact]
    public void WorkerThreadsLoopATone()
    {
        var o = new AudioController.Options { ManualRendering = true, CaptureEnabled = false, TestToneHz = 440 };
        using var c = new AudioController(new LoopbackVoicePort(), null, o);
        c.SetAutoAudio(false);
        c.SetMode(GateMode.Ptt);
        c.PttDown();
        c.SetLocalLoopback(true);
        var edges = new List<TalkingEdge>();
        c.OnTalkingEdge = edges.Add;
        c.Start();
        var output = new List<float>();
        var start = System.Diagnostics.Stopwatch.StartNew();
        // 1.5 s of audio, pulled no faster than real time (a loaded machine takes longer).
        while (output.Count < 150 * 480 && start.Elapsed < TimeSpan.FromSeconds(20))
        {
            Thread.Sleep(10);
            // Pull what 10 ms of real time is worth.
            output.AddRange(c.RenderManual(480));
            c.Sample();
        }
        c.SetDeafened(true);
        Thread.Sleep(50);
        var deaf = c.RenderManual(480);
        var stats = c.GetStats();
        c.Stop();
        var tail = output.Skip(output.Count / 2).ToArray();
        var purity = Goertzel.WindowedPurity(tail, 440, 48_000);
        Assert.True(purity > 0.8, $"purity {purity} rms {Signals.Rms(tail, 0, tail.Length)}");
        Assert.All(deaf, v => Assert.Equal(0f, v));
        Assert.True(edges.Count > 0 && edges[0].On); // the loopback session lit up
        Assert.True(stats.FramesSent > 40);
    }

    [Fact]
    public void OptionsFromTheEnvironment()
    {
        var o = AudioController.Options.FromEnvironment(new Dictionary<string, string>
        {
            ["NEO_TEST_TONE_HZ"] = "440",
            ["NEO_TEST_RECORD"] = "/tmp/x.wav",
        });
        Assert.Equal(440, o.TestToneHz);
        Assert.Equal("/tmp/x.wav", o.RecordPath);
        Assert.Null(AudioController.Options.FromEnvironment(new Dictionary<string, string>()).TestToneHz);
    }

    /// <summary>The Mac lists HAL devices here; the portable layer lists through IAudioBackend (the virtual one on the host).</summary>
    [Fact]
    public void ListsDevicesWithoutOpeningThem()
    {
        var backend = new VirtualAudioBackend();
        using var c = new AudioController(new LoopbackVoicePort(), backend, new AudioController.Options { Threads = false });
        foreach (var d in backend.Devices())
        {
            Assert.NotEmpty(d.Id);
            Assert.True(d.HasInput || d.HasOutput);
        }
        Assert.Single(c.InputDevices);
        Assert.Single(c.OutputDevices);
        Assert.Null(backend.Last); // listing opened nothing
    }
}

public class VirtualDeviceTests
{
    private sealed class Loop : IAudioCallbacks
    {
        public readonly List<float> Captured = [];
        public int Renders;

        public void Capture(ReadOnlySpan<float> interleaved, int frames, int channels)
        {
            for (var i = 0; i < frames; i++) Captured.Add(interleaved[i * channels]);
        }

        public void Render(Span<float> interleaved, int frames, int channels)
        {
            Renders++;
            interleaved[..(frames * channels)].Fill(0.25f);
        }
    }

    [Fact]
    public void ManualClockFeedsTheSourceAndRecordsTheRender()
    {
        var path = Path.Combine(Path.GetTempPath(), $"neo-virtual-{Guid.NewGuid()}.wav");
        try
        {
            var dev = new VirtualAudioDevice(new VirtualDeviceOptions
            {
                Capture = CaptureSource.Samples([0.1f, 0.2f, 0.3f], loop: true),
                RecordPath = path,
                BlockFrames = 4,
            });
            var cb = new Loop();
            dev.Start(cb);
            var o = new float[10];
            dev.Advance(o);
            Assert.Equal([0.1f, 0.2f, 0.3f, 0.1f, 0.2f, 0.3f, 0.1f, 0.2f, 0.3f, 0.1f], cb.Captured);
            Assert.All(o, v => Assert.Equal(0.25f, v));
            Assert.Equal(3, cb.Renders); // blocks of at most 4 frames
            dev.Dispose();
            var (rate, samples) = WavWriter.Read(path);
            Assert.Equal(48_000, rate);
            Assert.Equal(10, samples.Length);
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void ReadsA16BitWavAsCapture()
    {
        var path = Path.Combine(Path.GetTempPath(), $"neo-pcm16-{Guid.NewGuid()}.wav");
        try
        {
            // A stereo 16-bit PCM file: L = 0.5, R = 0 -> mono 0.25.
            using (var f = new BinaryWriter(File.Create(path)))
            {
                const int frames = 8;
                f.Write("RIFF"u8);
                f.Write(36 + frames * 4);
                f.Write("WAVEfmt "u8);
                f.Write(16);
                f.Write((short)1);
                f.Write((short)2);
                f.Write(48_000);
                f.Write(48_000 * 4);
                f.Write((short)4);
                f.Write((short)16);
                f.Write("data"u8);
                f.Write(frames * 4);
                for (var i = 0; i < frames; i++)
                {
                    f.Write((short)16384);
                    f.Write((short)0);
                }
            }
            var src = CaptureSource.Wav(path);
            var o = new float[10];
            src.Fill(o);
            Assert.All(o[..8], v => Assert.Equal(0.25f, v));
            Assert.Equal(0f, o[9]); // past the end: silence
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void RealTimeClockAdvancesOnItsOwn()
    {
        var dev = new VirtualAudioDevice(new VirtualDeviceOptions { Clock = VirtualClock.RealTime });
        var cb = new Loop();
        var watch = System.Diagnostics.Stopwatch.StartNew();
        dev.Start(cb);
        // Waits for at least 50 ms of 48 kHz rather than sleeping a fixed
        // time: under gate load the clock thread may get little CPU at first.
        while (dev.FramesRendered < 480 * 5 && watch.ElapsedMilliseconds < 10_000) Thread.Sleep(20);
        dev.Stop();
        var elapsed = watch.Elapsed.TotalSeconds;
        var rendered = dev.FramesRendered;
        Assert.InRange(rendered, 480 * 5, (long)(48_000 * elapsed) + 4_800); // never ahead of real time
        Thread.Sleep(50);
        Assert.Equal(rendered, dev.FramesRendered); // stopped means stopped
        dev.Dispose();
    }

    [Fact]
    public void AConfigurationChangeRebuildsTheEngine()
    {
        var backend = new VirtualAudioBackend();
        using var c = new AudioController(new LoopbackVoicePort(), backend, new AudioController.Options { Threads = false });
        c.Start();
        var first = backend.Last!;
        first.SimulateConfigurationChange();
        Assert.NotSame(first, backend.Last);
        var second = backend.Last;
        c.SetEchoCancellation(false); // a processing change rebuilds too
        Assert.NotSame(second, backend.Last);
        Assert.False(c.EngineConfig.EchoCancellation);
        c.SetEchoCancellation(false); // no change: no rebuild
        Assert.NotNull(backend.Last);
        c.Stop();
    }
}
