// Echo cancellation: the WebRTC module (libneo_apm.so) offline, and the whole
// backend in a loopback where the far end leaks into the near end entirely:
// the playback goes to a null sink and the capture is that sink's monitor
// (a microphone next to a loud speaker with no air in between). The
// attenuation is the near end's level with processing off over its level
// with echo cancellation on, in dB.

using Neo.Audio;
using Neo.Platform.Linux.Audio;
using Xunit.Abstractions;

namespace Neo.Platform.Linux.Tests.Audio;

[Collection("pulse")]
public class EchoCancellationTests(ITestOutputHelper output)
{
    [ApmFact]
    public void The_module_loads_and_takes_10_ms_blocks()
    {
        Assert.True(WebRtcApm.Available, WebRtcApm.Why);
        using var apm = new WebRtcApm(48_000, true, true, false);
        Assert.Equal(480, apm.Frames);
        Assert.Equal("AEC on, NS on, AGC off", apm.Describe());
        Assert.Equal(0, apm.ProcessReverse(new float[480]));
        Assert.Equal(0, apm.ProcessCapture(new float[480], 20));
        Assert.Equal(-1000, apm.ProcessCapture(new float[479], 20));
        output.WriteLine(WebRtcApm.Why);
    }

    [ApmFact]
    public void Offline_the_module_removes_a_delayed_echo()
    {
        // Near end = the far end 30 ms later at half level, nothing else.
        var far = Signal.SpeechLikeNoise(0.1f);
        const int delay = 1440;
        using var apm = new WebRtcApm(48_000, echoCancellation: true, noiseSuppression: false, agc: false);
        var rev = new float[480];
        var near = new float[480];
        double inSum = 0, outSum = 0;
        for (var block = 0; block < 800; block++) // 8 s
        {
            long t0 = block * 480L;
            for (var i = 0; i < 480; i++)
            {
                rev[i] = far(t0 + i);
                near[i] = t0 + i >= delay ? 0.5f * far(t0 + i - delay) : 0;
            }
            apm.ProcessReverse(rev);
            double e = 0;
            foreach (var v in near) e += v * (double)v;
            apm.ProcessCapture(near, 30);
            if (block >= 500)
            {
                inSum += e;
                foreach (var v in near) outSum += v * (double)v;
            }
        }
        var db = 10 * Math.Log10(inSum / Math.Max(outSum, 1e-20));
        var stats = apm.Stats();
        output.WriteLine($"offline attenuation {db:F1} dB; stats {stats}");
        Assert.True(db > 20, $"offline attenuation only {db:F1} dB");
    }

    [ApmFact]
    public void In_a_loopback_echo_cancellation_attenuates_the_far_end()
    {
        Assert.True(Pulse.Available, Pulse.Why);
        var off = Run(echoCancellation: false, out _);
        var on = Run(echoCancellation: true, out var stats);
        var db = 20 * Math.Log10(off / Math.Max(on, 1e-10));
        var line = $"loopback near-end rms: processing off {off:F5}, AEC on {on:F6} -> attenuation {db:F1} dB; AEC3 stats {stats}";
        output.WriteLine(line);
        if (Environment.GetEnvironmentVariable("NEO_AEC_REPORT") is { Length: > 0 } path) File.AppendAllText(path, line + "\n");
        Assert.InRange(off, 0.05, 0.2); // the far end really leaks (0.1 rms)
        Assert.True(db > 20, $"echo cancellation attenuated the far end by only {db:F1} dB");
    }

    /// <summary>Play speech-like noise for 8 s with the monitor as microphone; the near end's rms over the last 3 s.</summary>
    private double Run(bool echoCancellation, out WebRtcApm.Statistics stats)
    {
        using var sink = new NullSink(echoCancellation ? "aec_on" : "aec_off", channels: 2);
        using var backend = new PulseBackend();
        using var dev = (PulseDevice)backend.Open(new AudioEngineConfig
        {
            OutputId = sink.Name,
            InputId = sink.Monitor,
            EchoCancellation = echoCancellation,
            NoiseSuppression = false,
            Agc = false,
        });
        output.WriteLine(dev.Report.ToString());
        if (echoCancellation)
        {
            Assert.True(dev.Report.VoiceProcessing, dev.Report.Processing);
            Assert.Equal("webrtc: AEC on, NS off, AGC off", dev.Report.Processing);
        }
        var rec = new Recorder(Signal.SpeechLikeNoise(0.1f));
        dev.Start(rec);
        Pulse.Until(() => rec.CapturedFrames >= 48_000 * 8, ms: 15_000, what: "eight seconds of capture");
        dev.Stop();
        stats = dev.Apm?.Stats() ?? default;
        output.WriteLine($"  underflows {dev.Underflows}, overflows {dev.Overflows}");
        var all = rec.Captured();
        return Signal.Rms(all.AsSpan(48_000 * 5, 48_000 * 3));
    }
}
