// Port of macos/Tests/NeoAudioTests/PlayoutTests.swift (the mono cases of
// web/src/audio/playout.test.ts).
namespace Neo.Audio.Tests;

internal sealed record SimOptions
{
    public double Seconds { get; init; }
    public double CtxRate { get; init; } = 48000;
    public double DriftPpm { get; init; }
    public Func<int, double, double>? Delay { get; init; }
    public Func<int, bool>? Lose { get; init; }
    public Func<int, float[]>? Pcm { get; init; }
    public int? Frames { get; init; }
    public Action<PlayoutBuffer, double, float[]>? OnQuantum { get; init; }
}

internal sealed record SimResult(PlayoutBuffer Buf, double MinBuffered, double MaxBuffered, double FirstSoundMs, float[]? Out);

internal static class PlayoutSim
{
    /// <summary>
    /// Drive a PlayoutBuffer in 128-sample render quanta at the output rate, with
    /// frames that arrived since the last quantum delivered just before it.
    /// </summary>
    public static SimResult Simulate(SimOptions o, bool keepOutput = false)
    {
        var buf = new PlayoutBuffer(o.CtxRate);
        var framePeriod = 20 / (1 + o.DriftPpm * 1e-6);
        var totalFrames = o.Frames ?? (int)Math.Floor(o.Seconds * 1000 / framePeriod);
        const double baseDelay = 5.0;
        var arrivals = new double[totalFrames];
        var prev = 0.0;
        for (var i = 0; i < totalFrames; i++)
        {
            var sent = i * framePeriod;
            var at = Math.Max(prev, sent + baseDelay + (o.Delay?.Invoke(i, sent) ?? 0));
            arrivals[i] = at;
            prev = at;
        }
        var quanta = (int)Math.Floor(o.Seconds * o.CtxRate / 128);
        var output = new float[128];
        var all = keepOutput ? new float[quanta * 128] : null;
        var next = 0;
        var minBuffered = double.PositiveInfinity;
        var maxBuffered = 0.0;
        var firstSoundMs = -1.0;
        var ended = false;
        for (var q = 0; q < quanta; q++)
        {
            var t = q * 128 * 1000.0 / o.CtxRate;
            while (next < totalFrames && arrivals[next] <= t)
            {
                var seq = (ushort)((1000 + 2 * next) & 0xffff);
                if (!(o.Lose?.Invoke(next) ?? false)) buf.PushPcm(seq, o.Pcm?.Invoke(next) ?? Signals.Tone, t);
                next++;
            }
            if (next >= totalFrames && !ended && o.Frames is not null)
            {
                buf.End();
                ended = true;
            }
            buf.Render(output, t);
            if (all is not null) output.CopyTo(all, q * 128);
            if (firstSoundMs < 0 && output.Any(v => v != 0)) firstSoundMs = t;
            o.OnQuantum?.Invoke(buf, t, output);
            if (buf.State == PlayoutState.Playing && t > 2000)
            {
                var b = buf.BufferedMs;
                minBuffered = Math.Min(minBuffered, b);
                maxBuffered = Math.Max(maxBuffered, b);
            }
        }
        return new SimResult(buf, minBuffered, maxBuffered, firstSoundMs, all);
    }
}

public class PlayoutTests
{
    private const double MinMs = PlayoutTuning.DefaultMinMs;
    private const double Boost = PlayoutTuning.UnderrunBoostMs;

    [Fact]
    public void PrebuffersToTheMinimumTargetBeforePlaying()
    {
        var states = new List<PlayoutState>();
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 1,
            OnQuantum = (b, _, _) =>
            {
                if (states.Count == 0 || states[^1] != b.State) states.Add(b.State);
            },
        });
        Assert.Equal([PlayoutState.Idle, PlayoutState.Buffering, PlayoutState.Playing], states);
        Assert.True(r.FirstSoundMs >= 25);
        Assert.True(r.FirstSoundMs < 35);
        var s = r.Buf.Stats();
        Assert.Equal(MinMs, s.TargetMs);
        Assert.Equal(0, s.Underruns);
        Assert.Equal(0, s.ConcealedMs);
        Assert.True(s.FramesPlayed > 45);
    }

    [Fact]
    public void PlaysACleanStreamAtTheMinimumDelay()
    {
        var r = PlayoutSim.Simulate(new SimOptions { Seconds = 20 });
        var s = r.Buf.Stats();
        Assert.Equal(0, s.Underruns);
        Assert.Equal(0, s.Dropped);
        Assert.Equal(0, s.ConcealedMs);
        Assert.True(r.MaxBuffered <= 2 * s.TargetMs);
    }

    [Fact]
    public void AdaptsTheTargetToJitterAndBack()
    {
        var rand = new Mulberry32(1);
        var targets = new List<double>();
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 120,
            Delay = (_, sent) => sent < 30_000 ? rand.Next() * 60 : 0,
            OnQuantum = (b, t, _) =>
            {
                if (Math.Abs(t % 1000) < 2.7) targets.Add(b.TargetMs);
            },
        });
        var during = targets[25];
        Assert.True(during >= 60);
        Assert.True(during <= 160);
        Assert.True(r.Buf.Stats().TargetMs <= MinMs + 2 * Boost);
        Assert.True(r.Buf.Stats().JitterMs < 2);
    }

    [Fact]
    public void ConcealsAnUnderrunThenRaisesTheTarget()
    {
        var concealStart = -1.0;
        var concealOut = new List<double>();
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 5,
            Delay = (_, sent) => sent >= 2000 && sent < 2150 ? 2150 - sent : 0,
            OnQuantum = (b, t, output) =>
            {
                var st = b.Stats();
                if (concealStart < 0 && st.ConcealedMs > 0) concealStart = t;
                if (concealStart >= 0 && t - concealStart < 100) concealOut.Add(Signals.Rms(output, 0, 128));
            },
        }, keepOutput: true);
        var s = r.Buf.Stats();
        Assert.Equal(1, s.Underruns);
        Assert.Equal(MinMs + Boost, s.TargetMs);
        Assert.True(s.ConcealedMs > 0);
        Assert.True(concealOut[0] > 0.05);
        const int at70 = 70 * 48 / 128;
        Assert.Equal(0, concealOut[at70]);
        Assert.True(Signals.Rms(r.Out!, 3 * 48000, 4 * 48000) > 0.2);
    }

    [Fact]
    public void TakesTheUnderrunBoostBackAfterCleanPlayback()
    {
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 60,
            Delay = (_, sent) => sent >= 2000 && sent < 2150 ? 2150 - sent : 0,
        });
        var s = r.Buf.Stats();
        Assert.Equal(1, s.Underruns);
        Assert.Equal(MinMs, s.TargetMs);
    }

    [Fact]
    public void ConcealsLostFramesInsideTheStream()
    {
        var r = PlayoutSim.Simulate(new SimOptions { Seconds = 5, Lose = i => i % 10 == 5 }, keepOutput: true);
        var s = r.Buf.Stats();
        Assert.Equal(0, s.Underruns);
        Assert.True(s.ConcealedMs >= 20 * 20);
        Assert.True(s.ConcealedMs <= 26 * 20);
        var o = r.Out!;
        for (var ms = 500; ms < 4500; ms += 10) Assert.True(Signals.Rms(o, ms * 48, (ms + 10) * 48) > 0.1, $"at {ms} ms");
    }

    [Theory]
    [InlineData(200.0, 48000.0)]
    [InlineData(200.0, 44100.0)]
    [InlineData(-200.0, 48000.0)]
    [InlineData(-200.0, 44100.0)]
    public void FollowsDriftForTenMinutesWithoutUnderruns(double ppm, double ctxRate)
    {
        var rand = new Mulberry32((int)(ppm + ctxRate));
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 600,
            CtxRate = ctxRate,
            DriftPpm = ppm,
            Delay = (_, _) => rand.Next() * 8,
        });
        var s = r.Buf.Stats();
        Assert.Equal(0, s.Underruns);
        Assert.Equal(0, s.ConcealedMs);
        Assert.True(r.MinBuffered > 0);
        Assert.True(r.MaxBuffered < 80);
        Assert.Equal(0, s.Dropped);
    }

    [Fact]
    public void DropsFramesAfterABurstToGetBackUnderTwiceTarget()
    {
        var afterBurstMax = 0.0;
        var r = PlayoutSim.Simulate(new SimOptions
        {
            Seconds = 6,
            Delay = (_, sent) => sent >= 2000 && sent < 2400 ? 2400 - sent : 0,
            OnQuantum = (b, t, _) =>
            {
                if (t > 2450 && t < 3000) afterBurstMax = Math.Max(afterBurstMax, b.BufferedMs / b.TargetMs);
            },
        });
        Assert.True(r.Buf.Stats().Dropped > 5);
        Assert.True(afterBurstMax <= 2);
    }

    [Fact]
    public void DropsTheQuietestFramesFirst()
    {
        var b = new PlayoutBuffer(48000);
        float[] values = [0.5f, 0.6f, 0.01f, 0.7f, 0.8f, 0.02f, 0.9f];
        for (var i = 0; i < values.Length; i++) b.PushPcm((ushort)(2 * i), Signals.Dc(values[i]), 0);
        Assert.Equal(3, b.Stats().Dropped);
        var plateau = new Dictionary<float, int>();
        var o = new float[128];
        for (var q = 0; q < 60; q++)
        {
            b.Render(o, q * 2.67);
            foreach (var x in o) plateau[x] = plateau.GetValueOrDefault(x) + 1;
        }
        bool Played(float v) => plateau.GetValueOrDefault(v) > 500;
        Assert.False(Played(0.01f));
        Assert.False(Played(0.02f));
        Assert.Equal(4, new[] { 0.5f, 0.6f, 0.7f, 0.8f, 0.9f }.Count(Played));
    }

    [Fact]
    public void DrainsAfterTheTerminatorAndGoesIdle()
    {
        var states = new HashSet<PlayoutState>();
        var r = PlayoutSim.Simulate(new SimOptions { Seconds = 2, Frames = 25, OnQuantum = (b, _, _) => states.Add(b.State) });
        Assert.Contains(PlayoutState.Draining, states);
        Assert.Equal(PlayoutState.Idle, r.Buf.State);
        var s = r.Buf.Stats();
        Assert.Equal(25, s.FramesPlayed);
        Assert.Equal(0, s.Underruns);
        Assert.Equal(0, s.ConcealedMs);
    }

    [Fact]
    public void AShortSpurtPlaysEvenBelowTheTarget()
    {
        var b = new PlayoutBuffer(48000);
        b.PushPcm(0, Signals.Tone, 0);
        b.End();
        var o = new float[128];
        var sound = 0.0;
        for (var q = 0; q < 20; q++)
        {
            b.Render(o, q * 2.67);
            sound += Signals.Rms(o, 0, 128);
        }
        Assert.True(sound > 0);
        Assert.Equal(PlayoutState.Idle, b.State);
        Assert.Equal(1, b.Stats().FramesPlayed);
    }

    [Fact]
    public void DropsLateAndDuplicateFramesAndFillsSmallGaps()
    {
        var b = new PlayoutBuffer(48000);
        b.PushPcm(10, Signals.Tone, 0);
        b.PushPcm(10, Signals.Tone, 0);
        b.PushPcm(8, Signals.Tone, 0);
        Assert.Equal(2, b.Stats().Late);
        b.PushPcm(16, Signals.Tone, 0); // 12 and 14 missing: two lost marks
        Assert.Equal(80, b.BufferedMs);
    }

    [Fact]
    public void FollowsASequenceRestartWithoutATerminator()
    {
        var b = new PlayoutBuffer(48000);
        b.PushPcm(40000, Signals.Tone, 0);
        for (var i = 0; i < 3; i++) b.PushPcm((ushort)(100 + 2 * i), Signals.Tone, 0);
        Assert.Equal(0, b.Stats().Late);
        Assert.Equal(80, b.BufferedMs);
    }

    [Fact]
    public void ResetDropsEverything()
    {
        var b = new PlayoutBuffer(48000);
        for (var i = 0; i < 3; i++) b.PushPcm((ushort)(2 * i), Signals.Tone, 0);
        b.Reset();
        Assert.Equal(PlayoutState.Idle, b.State);
        Assert.Equal(0, b.BufferedMs);
        var o = Signals.Dc(1, 128);
        b.Render(o, 0);
        Assert.Equal(0, Signals.Rms(o, 0, 128));
    }

    [Fact]
    public void HonoursConfiguredBounds()
    {
        var b = new PlayoutBuffer(48000, 100, 120);
        Assert.Equal(100, b.TargetMs);
        b.Configure(30, 50);
        Assert.Equal(40, b.TargetMs);
    }
}
